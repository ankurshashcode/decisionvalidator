import { readFileSync } from 'node:fs';
import { styleText } from 'node:util';
import { parse } from 'yaml';
import { withServer } from './client.js';
import { readConfig } from './google-sheets.js';

// Shows one decision and three scripted readings on one screen. The readings were written by hand.
// Every figure and every result comes from the MCP server. Nothing here can send a message.

const cases = parse(readFileSync(new URL('../examples/eight-cases.yaml', import.meta.url), 'utf8'));
const example = number => cases.find(c => c.name.startsWith(number + '.'));
const advance = example(3);
// The same message, but the $2,000 is read as 20,000.
const misread = structuredClone(advance);
misread.interpretation.facts.find(fact => fact.field === 'spend_amount').value = 20000;
const READINGS = [
  { title: 'WAITING FOR FINANCE', ...example(8) },
  { title: 'AN ADVANCE, MISREAD ON PURPOSE', ...misread },
  { title: 'THE SAME ADVANCE, READ CORRECTLY', ...advance }
];

// The server chooses the recommendation. This only says what it means for the people involved.
const NEXT_STEPS = {
  remain_silent: ['green', 'NO MESSAGE, there is nothing to raise.'],
  recheck_interpretation: ['yellow', 'INTERNAL REVIEW, Marketing is not contacted. Correct the reading before any reply.'],
  warn: ['red', "WARNING, needs a person's confirmation. Check with Finance before any money is spent."]
};
// Any other recommendation is a message to the speaker as well, so a person has to confirm it too.
const otherStep = recommendation => ['cyan', recommendation.replaceAll('_', ' ').toUpperCase() + ", needs a person's confirmation."];

// With these sizes, everything fits in a Windows Terminal window of the usual 120 x 30 characters.
const WIDTH = 104;
const LABEL = 10;

const day = instant => instant.slice(0, 10);
// Works on text such as "60000.00", so nothing is rounded.
const usd = text => '$' + text.replace('.00', '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// Returns the exit code. The options replace the terminal, the settings file and the server in tests.
export async function showcase(args, { env = process.env, output = process.stdout, configFile, connect = withServer } = {}) {
  const print = (...lines) => output.write(lines.join('\n') + '\n');
  const paint = (style, text) => output.isTTY && !env.NO_COLOR ? styleText(style, text, { validateStream: false }) : text;
  const room = Math.min((output.columns || WIDTH + 1) - 1, WIDTH) - LABEL;
  // Prints texts next to a label. They share a line if they fit, and long ones are broken at spaces.
  // A colour applies only to the capitals at the start, so the rest is easy to read on any background.
  const show = (label, texts, colour) => {
    const all = texts.join(' ');
    const lines = all.length <= room ? [all] : texts.flatMap(text => text.match(new RegExp(`\\S.{0,${room - 1}}(?!\\S)|\\S+`, 'g')));
    if (colour) lines[0] = lines[0].replace(/^[A-Z ]+/, capitals => paint(['bold', colour], capitals));
    print(...lines.map((line, i) => (i === 0 ? label : '').padEnd(LABEL) + line));
  };
  const failed = reason => {
    print('LIVE READ FAILED. ' + reason, 'No local figures are used instead. Leave out --live to see the local fixture.');
    return 1;
  };

  const live = args[0] === '--live';
  if (args.length > (live ? 1 : 0)) {
    print('The only option is --live. Leave it out to use the local fixture.');
    return 1;
  }
  if (live) {
    // Checked here first, so that a mistake gives one clear line and the settings are never repeated.
    try {
      readConfig(undefined, configFile);
    } catch {
      return failed('google-sheets.local.json is missing or not valid. Compare it with google-sheets.example.json.');
    }
  }

  return connect(live ? 'sheets' : 'collections', async (client, call) => {
    const { rules, finance } = await call('get_business_context');
    const { source, totals } = finance;
    if (source.error) return failed(source.error.message);
    const results = [];
    for (const { message, interpretation } of READINGS) {
      results.push(await call('evaluate_claim', { message, ...interpretation, sourceLine: rules.sourceLine }));
    }

    const { condition, evidence: { source: decision } } = results[0];
    print(paint('bold', 'DECISION VALIDATOR SHOWCASE') + ' | synthetic case | scripted readings, no AI model | nothing is sent');
    show('Source', [source.mode === 'google_sheets'
      ? `LIVE GOOGLE SHEET, worksheet "${source.worksheet}", read at ${source.retrievedAt}`
      : `LOCAL FIXTURE, ${source.file}`], 'cyan');
    show('Decision', [`${decision.speaker_name}, meeting line ${decision.index}: "${decision.text}"`]);
    show('Date', [`Simulated business date ${day(finance.now)}. Condition: ${rules.requiredPercent}% of payments by ${day(rules.deadline)}, ${condition.status}`]);
    show('Payments', [`${usd(totals.receivedByDeadlineUSD)} of ${usd(totals.expectedUSD)} received by ${totals.countedThrough} = ` +
      `${finance.receivedByCutoffPercent}%. Outstanding: ${usd(totals.outstandingUSD)}`]);

    READINGS.forEach(({ title, message }, i) => {
      const { claim, action, evidence, communication: { recommendation, reasons } } = results[i];
      const amount = evidence.numbers.find(n => n.field === 'spend_amount') ?? evidence.numbers[0];
      print('', paint('bold', `${i + 1}. ${title}`) +
        ` | scripted reading: "${amount.excerpt}" read as ${amount.value.toLocaleString('en-US')}: ${amount.result}`);
      const repeated = i > 0 && message === READINGS[i - 1].message;
      if (!repeated) show('Message', [`"${message}"`]);
      // Only what was found. The advice that comes with a recheck is what the next step says.
      const found = [...claim.findings, ...action.findings].map(f => f.reason);
      show('Evidence', reasons.filter(reason => found.includes(reason)));
      const [colour, step] = NEXT_STEPS[recommendation] ?? otherStep(recommendation);
      show('Next step', [step], colour);
    });
    return 0;
  });
}
