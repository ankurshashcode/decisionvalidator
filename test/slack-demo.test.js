import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withServer } from '../src/client.js';
import { loadRecords } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';
import { sheetReader } from '../src/google-sheets.js';
import { slackDemo } from '../src/slack-demo.js';

// The whole path of "npm run demo:slack", with a made-up sheet, a made-up Slack and a simulated terminal.
globalThis.fetch = async () => { throw Error('A test tried to use the network.'); };

const SECRETS = ['T0MADEUP', 'B0MADEUP', 'madeUpToken000000000000'];
const WEBHOOK = 'https://hooks.slack.com/services/' + SECRETS.join('/');
const configured = { DECISION_VALIDATOR_SLACK_WEBHOOK: WEBHOOK };
const CSV = 'customer_id,expected_usd,received_usd,received_date\nA,60000,60000,2026-12-28\nB,40000,0,';
const FILE = { headers: { 'content-type': 'text/csv', 'content-disposition': "attachment; filename*=UTF-8''Demo%20-%20Collections.csv" } };
const config = { spreadsheetId: 'made-up-spreadsheet-id', worksheet: 'Collections', businessDate: '2026-12-29' };

// Answers like the MCP server, but without starting one for every test.
const connectTo = (csv, init = FILE) => async run => {
  const records = loadRecords();
  const finance = await sheetReader(config, records.rules, { fetcher: async () => new Response(csv, init) })();
  const call = async (name, input) => name === 'evaluate_claim' ? evaluate({ ...records, finance }, input) : { rules: records.rules, finance };
  return run({ getServerVersion: () => ({ version: 'test' }) }, call);
};

// Runs the command. `typed` is entered when the question appears. `early` is entered before anything is shown.
async function run(args, { env = {}, typed, early, inputTTY = true, outputTTY = true, slack = async () => new Response('ok'), connect = connectTo(CSV) } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: inputTTY });
  let shown = '', asked = false;
  const output = Object.assign(new Writable({ write(chunk, encoding, done) {
    shown += chunk;
    if (!asked && shown.includes('Anything else cancels:')) {
      asked = true;
      if (typed === undefined) input.end(); else setImmediate(() => input.write(typed));
    }
    done();
  } }), { isTTY: outputTTY });
  if (early) input.write(early);
  const requests = [];
  const code = await slackDemo(args, { env, input, output, connect, fetcher: async (url, init) => { requests.push({ url, ...init }); return slack(); } });
  for (const part of SECRETS) assert.ok(!shown.includes(part), 'The webhook was shown.');
  return { code, shown, asked, requests, preview: /including the layout -----\n([^]*?)\n\n-----/.exec(shown)?.[1] };
}

test('The preview needs no credential and sends nothing, even if a webhook is configured', async () => {
  for (const env of [{}, configured, { DECISION_VALIDATOR_SLACK_WEBHOOK: 'nonsense' }]) {
    const { code, shown, asked, requests, preview } = await run([], { env });
    assert.deepEqual([code, asked, requests.length], [0, false, 0]);
    assert.match(shown, /PREVIEW ONLY\. NOTHING WAS SENT\./);
    const { text, blocks } = JSON.parse(preview);
    assert.match(text, /^Please hold this spending for now\n[^]*\$60,000 of \$100,000 \(60%\)/);
    assert.equal(blocks[0].type, 'header');
    assert.ok(shown.includes(text));
  }
});
test('The preview shows that a misread amount stays internal and that silence stays silent', async () => {
  const { shown, preview } = await run([]);
  assert.match(shown, /1\. A message that needs no reply[^]*?remain_silent\n  Slack      no message, because there is nothing to raise\n\n2\./);
  assert.match(shown, /2\. A misread amount[^]*?recheck_interpretation\n  Slack      no message\. This is an internal issue:\n +- The interpretation gives the spend amount as 20000 USD\. The message says \$2,000\./);
  assert.match(shown, /3\. The same message, read correctly[^]*?Response   warn\n  Slack      one message, shown below/);
  assert.match(preview, /Spend \$2,000 from the increase/);
  assert.doesNotMatch(preview, /20,?000/);
});
test('Right above the question, a person sees the message, the original and what nothing has checked', async () => {
  const { shown } = await run(['--send'], { env: configured, typed: 'no\n' });
  const review = shown.slice(shown.indexOf('as plain text'), shown.indexOf('Type send'));
  assert.ok(review.split('\n').length < 30);
  assert.match(review, /\nPlease hold this spending for now\n[^]*“I understand that collections are still pending\./);
  assert.match(review, /- spend amount: 2000 USD, from “\$2,000 advance” \(this amount is in the message\)/);
  assert.match(review, /- spend date: 2026-12-29, from “today” \(NOT CHECKED\)/);
  assert.match(review, /- refundable: false, from “non-refundable” \(NOT CHECKED\)/);
});
test('After "send", exactly the text that was shown is posted once', async () => {
  for (const typed of ['send\n', ' SEND \r\n']) {
    const { code, shown, requests, preview } = await run(['--send'], { env: configured, typed });
    assert.equal(code, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, WEBHOOK);
    assert.equal(requests[0].body, preview);
    assert.match(shown, /SENT\. Slack confirmed the message\.\n$/);
    assert.doesNotMatch(shown, /NOTHING WAS SENT/);
  }
});
test('Any other answer cancels, and so do Ctrl+C and a closed terminal', async () => {
  await Promise.all(['\n', 'y\n', 'yes\n', 'no\n', 'sent\n', 'do not send\n', 'send it\n', 'sen\x03', undefined].map(async typed => {
    const { code, shown, asked, requests } = await run(['--send'], { env: configured, typed });
    assert.deepEqual([code, asked, requests.length], [0, true, 0], typed);
    assert.match(shown, /CANCELLED\. NOTHING WAS SENT\./);
  }));
});
test('Text that was typed or pasted before the question is not an answer to it', async () => {
  const cancelled = await run(['--send'], { env: configured, early: 'send\nsend\n', typed: 'no\n' });
  assert.deepEqual([cancelled.asked, cancelled.requests.length], [true, 0]);
  const confirmed = await run(['--send'], { env: configured, early: 'no\n', typed: 'send\n' });
  assert.equal(confirmed.requests.length, 1);
});
test('Without a usable webhook or a person at the terminal, nobody is asked and nothing is sent', async () => {
  for (const [options, reason] of [
    [{}, /DECISION_VALIDATOR_SLACK_WEBHOOK is not set/],
    [{ env: { DECISION_VALIDATOR_SLACK_WEBHOOK: WEBHOOK.replace('slack.com', 'example.com') } }, /is not the address of a Slack incoming webhook/],
    [{ env: configured, inputTTY: false, early: 'send\n' }, /Only a person at an interactive terminal/],
    [{ env: configured, outputTTY: false }, /Only a person at an interactive terminal/]
  ]) {
    const { code, shown, asked, requests, preview } = await run(['--send'], { typed: 'send\n', ...options });
    assert.deepEqual([code, asked, requests.length], [1, false, 0]);
    assert.ok(preview);
    assert.match(shown, reason);
    assert.match(shown, /NOTHING WAS SENT\./);
  }
});
test('A refused message and an uncertain delivery are told apart, and neither is repeated', async () => {
  const attempt = slack => run(['--send'], { env: configured, typed: 'send\n', slack });
  const refused = await attempt(async () => new Response('no_service', { status: 404 }));
  assert.deepEqual([refused.code, refused.requests.length], [1, 1]);
  assert.match(refused.shown, /NOTHING WAS SENT\. Slack refused the message \(no_service, HTTP 404\)\./);
  await Promise.all([async () => new Response('', { status: 503 }), async () => { throw new DOMException('Too slow', 'TimeoutError'); },
    async () => { throw new TypeError('fetch failed: ' + WEBHOOK, { cause: { code: 'ECONNRESET' } }); }].map(async slack => {
    const { code, shown, requests } = await attempt(slack);
    assert.deepEqual([code, requests.length], [1, 1]);
    assert.match(shown, /NOT CONFIRMED\.[^]*may have been posted\. Check the channel before you run this command again\./);
    assert.doesNotMatch(shown, /NOTHING WAS SENT/);
  }));
});
test('If the sheet cannot be used, there is no message to confirm', async () => {
  for (const connect of [connectTo('', { status: 503 }), connectTo(CSV.replace('A,60000,60000', 'A,60000,sixty'))]) {
    const { code, shown, asked, requests, preview } = await run(['--send'], { env: configured, typed: 'send\n', connect });
    assert.deepEqual([code, asked, requests.length, preview], [1, false, 0, undefined]);
    assert.match(shown, /UNAVAILABLE:[^]*NOTHING WAS SENT\. There is no message to send\./);
  }
});
test('An unknown option stops the command before it does anything', async () => {
  const connect = () => assert.fail('The sheet should not be read.');
  for (const args of [['--sned'], ['send'], ['--send', '--yes'], ['--send', WEBHOOK.replace(/\w+$/, 'x')], ['']]) {
    const { code, asked, requests } = await run(args, { env: configured, typed: 'send\n', connect });
    assert.deepEqual([code, asked, requests.length], [1, false, 0]);
  }
  // The real command hands over its arguments and its exit code.
  const result = await new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('../demo-slack.js', import.meta.url)), '--sned'],
    (error, stdout) => resolve([error?.code, stdout])));
  assert.deepEqual(result, [1, '\nNOTHING WAS SENT. The only option is --send. Leave it out to see a preview.\n']);
});
test('The same command works with the real MCP server, and that server never receives the webhook', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'decisionvalidator-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'config.json');
  writeFileSync(path, JSON.stringify(config));
  process.env.DECISION_VALIDATOR_SLACK_WEBHOOK = WEBHOOK;
  t.after(() => { delete process.env.DECISION_VALIDATOR_SLACK_WEBHOOK; });
  // Runs inside the server process before anything else.
  const preload = `if (Object.keys(process.env).some(name => name.startsWith('DECISION_VALIDATOR'))) process.exit(9);
    globalThis.fetch = async () => new Response(${JSON.stringify(CSV)}, ${JSON.stringify(FILE)});`;
  const connect = use => withServer(['sheets', '2026-12-29', path], use, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
  const { code, requests, preview } = await run(['--send'], { env: process.env, typed: 'send\n', connect });
  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body, preview);
  assert.match(preview, /\$60,000 of \$100,000 \(60%\)/);
});
