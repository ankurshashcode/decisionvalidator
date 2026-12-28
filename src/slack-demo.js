import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parse } from 'yaml';
import { withServer } from './client.js';
import { slackSender, WebhookError } from './slack.js';
import { composeSlackMessage } from './slack-message.js';

// Shows a Slack message made from the live Google Sheet. With --send, a person can then post exactly that message.
// The interpretations were written by hand. No AI model is involved.

const cases = parse(readFileSync(new URL('../examples/eight-cases.yaml', import.meta.url), 'utf8'));
const example = number => cases.find(c => c.name.startsWith(number + '.'));
const wait = example(8);
const advance = example(3);
// The same message, but the $2,000 is read as 20,000.
const misread = structuredClone(advance);
misread.interpretation.facts.find(fact => fact.field === 'spend_amount').value = 20000;

// Returns the exit code. The options replace the terminal, the network and the Google Sheet in tests.
export async function slackDemo(args, { env = process.env, input = process.stdin, output = process.stdout, fetcher,
  connect = run => withServer(['sheets'], run) } = {}) {
  const print = (...lines) => output.write(lines.join('\n') + '\n');
  const stop = reason => { print('', 'NOTHING WAS SENT. ' + reason); return 1; };
  const sending = args[0] === '--send';
  if (args.length > (sending ? 1 : 0)) return stop('The only option is --send. Leave it out to see a preview.');

  const { result, payload } = await connect(async (client, call) => {
    const { rules, finance } = await call('get_business_context');
    print(`Decision Validator ${client.getServerVersion().version} | Slack ${sending ? 'message' : 'preview'} | Synthetic case`);
    print(`Payments from the live Google Sheet, worksheet "${finance.source.worksheet}", ` +
      (finance.source.error ? 'UNAVAILABLE: ' + finance.source.error.message : 'read at ' + finance.source.retrievedAt));
    const show = async (title, { message, interpretation }) => {
      const result = await call('evaluate_claim', { message, ...interpretation, sourceLine: rules.sourceLine });
      const { outcome, payload, reasons } = composeSlackMessage(rules, result);
      print('', title, `  Marketing  “${message}”`, '  Response   ' + result.communication.recommendation);
      if (outcome === 'message') print('  Slack      one message, shown below');
      if (outcome === 'silent') print('  Slack      no message, because there is nothing to raise');
      if (outcome === 'internal') print('  Slack      no message. This is an internal issue:', ...reasons.map(reason => '             - ' + reason));
      return { result, payload };
    };
    await show('1. A message that needs no reply', wait);
    await show('2. A misread amount. The $2,000 is read as 20,000', misread);
    return show('3. The same message, read correctly', advance); // Only this one can be sent.
  });
  if (!payload) return stop('There is no message to send.');

  // This text is shown, and later sent as it is. It is never built a second time.
  const body = JSON.stringify(payload, null, 2);
  print('', '----- The exact request, including the layout -----', body,
    '', '----- The same message as plain text, for notifications and screen readers -----', payload.text,
    '', '----- How the original message was read. Please compare -----', ...describeReading(result));
  if (!sending) {
    print('', 'PREVIEW ONLY. NOTHING WAS SENT.', 'To review a new message and send it: npm.cmd run demo:slack -- --send');
    return 0;
  }

  let send;
  try {
    send = slackSender(env, { fetcher });
  } catch (error) {
    if (!(error instanceof WebhookError)) throw error;
    return stop(error.message);
  }
  if (!input.isTTY || !output.isTTY) return stop('Only a person at an interactive terminal can confirm a message.');
  const answer = await ask('\nType send to post exactly this message to the channel of your webhook. Anything else cancels: ', input, output);
  if (answer.trim().toLowerCase() !== 'send') {
    print('', 'CANCELLED. NOTHING WAS SENT.');
    return 0;
  }
  const { status, reason } = await send(body);
  if (status === 'delivered') {
    print('', 'SENT. Slack confirmed the message.');
    return 0;
  }
  if (status === 'not_delivered') return stop(reason);
  print('', 'NOT CONFIRMED. ' + reason, 'The message may have been posted. Check the channel before you run this command again. Nothing is repeated automatically.');
  return 1;
}

// The server only knows whether an amount is in the message. Whether anything was understood is for a person to judge.
function describeReading({ message, interpretation, evidence }) {
  return [`“${message}”`, ...interpretation.facts.map(({ field, value, currency, excerpt }) => {
    const found = evidence.numbers.some(n => n.field === field && n.excerpt === excerpt && n.result === 'agrees');
    const given = currency ? `${value} ${currency}` : value;
    return `  - ${field.replaceAll('_', ' ')}: ${given}, from “${excerpt}” (${found ? 'this amount is in the message' : 'NOT CHECKED'})`;
  })];
}

// Resolves to the text that was typed. Ctrl+C or a closed terminal gives an empty answer.
async function ask(question, input, output) {
  // Whatever was typed or pasted before the question appeared is not an answer to it, so it is thrown away.
  input.resume();
  await new Promise(resolve => setTimeout(resolve, 100));
  input.pause();
  return new Promise(resolve => {
    const lines = createInterface({ input, output });
    lines.once('close', () => resolve(''));
    lines.question(question, answer => { resolve(answer); lines.close(); });
  });
}
