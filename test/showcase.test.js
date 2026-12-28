import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { withServer } from '../src/client.js';
import { loadContext, loadRecords } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';
import { sheetReader } from '../src/google-sheets.js';
import { showcase } from '../src/showcase.js';

// The whole path of "npm run demo:showcase". Every answer from Google is made up, so nothing here needs the internet.
globalThis.fetch = async () => { throw Error('A test tried to use the network.'); };

const file = name => fileURLToPath(new URL('../' + name, import.meta.url));
const text = name => readFileSync(file(name), 'utf8').replaceAll('\r\n', '\n'); // Git can check files out with either.
const HEADER = 'customer_id,expected_usd,received_usd,received_date\n';
const CSV = { headers: { 'content-type': 'text/csv', 'content-disposition': "attachment; filename*=UTF-8''Demo%20-%20Collections.csv" } };
const readSheet = (body, init = CSV, businessDate = '2026-12-29') => sheetReader(
  { spreadsheetId: 'made-up-spreadsheet-id', worksheet: 'Collections', businessDate }, loadRecords().rules, { fetcher: async () => new Response(body, init) })();

// Answers like the MCP server, but without starting one for every test.
const answerFrom = context => (mode, use) => use({}, async (name, input) =>
  name === 'evaluate_claim' ? evaluate(context, input) : { rules: context.rules, finance: context.finance });
const answerFromSheet = async (...sheet) => answerFrom({ ...loadRecords(), finance: await readSheet(...sheet) });

async function run(args = [], { terminal, connect = answerFrom(loadContext('collections')), ...options } = {}) {
  let shown = '';
  const output = Object.assign(new Writable({ write(chunk, encoding, done) { shown += chunk; done(); } }), terminal);
  const code = await showcase(args, { output, connect, ...options });
  return { code, shown, parts: shown.split(/\n\n(?=\d\. )/) };
}
const noServer = () => assert.fail('The server should not be started.');

// --- The offline default ---

test('The default uses the real MCP server with local records, and needs no network and no settings', async () => {
  const stopIfOnline = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = () => process.exit(9);');
  const { code, shown } = await run([], { configFile: 'no-such-file.json',
    connect: (mode, use) => withServer(mode, use, ['--import', stopIfOnline]) });
  assert.equal(code, 0);
  assert.match(shown, /^Source    LOCAL FIXTURE, fixtures\/collections\.csv$/m);
  assert.equal(shown, (await run()).shown);
  // The README shows exactly this, so the sample cannot become outdated.
  assert.ok(text('README.md').includes('```text\n' + shown + '```\n'), 'Copy the new output into README.md.');
});
test('Everything fits in one window of 120 x 30 characters, next to what npm and PowerShell print', async () => {
  const lines = (await run()).shown.trimEnd().split('\n');
  assert.ok(lines.length <= 24, `${lines.length} lines`); // The command, four lines from npm and the next prompt take six.
  for (const line of lines) assert.match(line, /^[ -~]{0,104}$/); // Plain characters look right in every code page.
  const narrow = (await run([], { terminal: { columns: 80 } })).shown;
  for (const line of narrow.split('\n').filter(l => /^(?: |Decision|Message|Evidence|Next step)/.test(l))) assert.ok(line.length < 80, line);
});
test('The decision, the simulated date and the totals come from the records', async () => {
  const [header] = (await run()).parts;
  assert.ok(header.replace(/\s+/g, ' ').includes(`Founder, meeting line 14: "${loadRecords().source.text}"`));
  assert.match(header, /^Date      Simulated business date 2026-12-29\. Condition: 100% of payments by 2027-01-01, pending$/m);
  assert.match(header, /^Payments  \$60,000 of \$100,000 received by 2026-12-29 = 60%\. Outstanding: \$40,000$/m);
});
test('The local records are counted exactly like a sheet with the same rows', async () => {
  const { source, ...local } = loadContext('collections').finance;
  const { source: online, ...sheet } = await readSheet(text('fixtures/collections.csv'));
  assert.deepEqual(local, sheet);
  assert.deepEqual(source, { mode: 'fixture', scenario: 'collections', file: 'fixtures/collections.csv' });
  // They describe the same day as the scenario "pending", so the eight examples give the same results.
  for (const { message, interpretation, expected } of parse(text('examples/eight-cases.yaml'))) {
    const { claim, action, communication } = evaluate(loadContext('collections'), { message, ...interpretation, sourceLine: 14 });
    assert.deepEqual([claim.assessment, action.assessment, communication.recommendation], [expected.claim, expected.action, expected.recommendation]);
  }
});

// --- The three readings ---

test('A misread amount stays internal, and the same message read correctly needs a person', async () => {
  const [, wait, misread, right] = (await run()).parts;
  assert.match(wait, /^1\. WAITING FOR FINANCE \| scripted reading: "additional \$10,000" read as 10,000: agrees\n[^]*\nNext step NO MESSAGE/);
  assert.match(misread, /^2\. [^]*\| scripted reading: "\$2,000 advance" read as 20,000: mismatch\nMessage /);
  assert.match(misread, /\nEvidence  The interpretation gives the spend amount as 20000 USD\. The message says \$2,000\.\nNext step INTERNAL REVIEW, Marketing is not contacted\./);
  assert.match(right, /^3\. [^]*\| scripted reading: "\$2,000 advance" read as 2,000: agrees\nEvidence /);
  assert.match(right, /before the increase starts[^]*Collection status: pending\.[^]*non-refundable[^]*\nNext step WARNING, needs a person's confirmation\./);
});
test('The results are not fixed in the showcase. Other payments and preferences change them', async () => {
  // All payments arrived in time, and the increase has started. Only the date of the advance is still a problem.
  const full = HEADER + 'A,30000,30000,2026-12-28\nB,15000,15000,2027-01-01';
  const later = await run([], { connect: await answerFromSheet(full, CSV, '2027-01-04') });
  assert.match(later.parts[0], /business date 2027-01-04\. Condition: 100% of payments by 2027-01-01, met\nPayments  \$45,000 of \$45,000 received by 2027-01-01 = 100%\. Outstanding: \$0$/);
  assert.match(later.parts[3], /before the increase starts/);
  assert.doesNotMatch(later.parts[3], /Collection status/);
  const context = loadContext('collections');
  context.communication.responseTo.risk = 'clarify';
  const other = await run([], { connect: answerFrom(context) });
  assert.match(other.parts[2], /Next step INTERNAL REVIEW/);
  assert.match(other.parts[3], /Next step CLARIFY, needs a person's confirmation\.\n$/);
});

// --- The live option ---

const settings = t => {
  const folder = mkdtempSync(join(tmpdir(), 'decisionvalidator-'));
  t.after(() => rmSync(folder, { recursive: true }));
  return content => {
    const path = join(folder, 'settings.json');
    writeFileSync(path, content);
    return path;
  };
};
const VALID = JSON.stringify({ spreadsheetId: 'made-up-spreadsheet-id', worksheet: 'Collections', businessDate: '2026-12-29' });

test('With --live, the figures come from the sheet and are labelled as live', async t => {
  const answer = await answerFromSheet(HEADER + 'A,60000,45000.50,2026-12-28\nB,40000,0,');
  const modes = [];
  const { code, shown } = await run(['--live'], { configFile: settings(t)(VALID), connect: (mode, use) => { modes.push(mode); return answer(mode, use); } });
  assert.deepEqual([code, modes], [0, ['sheets']]);
  assert.match(shown, /^Source    LIVE GOOGLE SHEET, worksheet "Collections", read at \d{4}-\d\d-\d\dT[\d:.]+Z$/m);
  assert.match(shown, /^Payments  \$45,000\.50 of \$100,000 received by 2026-12-29 = 45%\. Outstanding: \$54,999\.50$/m);
  assert.doesNotMatch(shown, /LOCAL FIXTURE|made-up-spreadsheet-id/);
});
test('A failed live read ends with the reason, and never shows local figures instead', async t => {
  const configFile = settings(t)(VALID);
  for (const [sheet, reason] of [
    [['', { status: 503 }], /HTTP 503/],
    [['<!DOCTYPE html>', { headers: { 'content-type': 'text/html' } }], /sign-in page/],
    [[HEADER + 'A,1,sixty,'], /not a clear amount/]
  ]) {
    const { code, shown } = await run(['--live'], { configFile, connect: await answerFromSheet(...sheet) });
    assert.equal(code, 1);
    assert.match(shown, /^LIVE READ FAILED\. [^\n]+\nNo local figures are used instead\. [^\n]+\n$/);
    assert.match(shown, reason);
    assert.doesNotMatch(shown, /LOCAL FIXTURE|\$\d|Next step/);
  }
});
test('Missing or broken settings stop a live read before it starts, and are not repeated', async t => {
  const write = settings(t);
  for (const content of [null, '{ "spreadsheetId": "made-up-spreadsheet-id" oops', VALID.replace('made-up-spreadsheet-id', 'made-up'), text('google-sheets.example.json')]) {
    const configFile = content === null ? join(tmpdir(), 'no-such-folder', 'settings.json') : write(content);
    const { code, shown } = await run(['--live'], { configFile, connect: noServer });
    assert.equal(code, 1);
    assert.match(shown, /^LIVE READ FAILED\. google-sheets\.local\.json is missing or not valid\./);
    assert.doesNotMatch(shown, /made-up|no-such-folder|LOCAL FIXTURE/);
  }
});

// --- The command itself ---

test('An unknown option stops the command before it does anything', async () => {
  for (const args of [['live'], ['--send'], ['--live', '2026-12-29'], ['']]) {
    const { code, shown } = await run(args, { connect: noServer });
    assert.deepEqual([code, shown], [1, 'The only option is --live. Leave it out to use the local fixture.\n']);
  }
});
test('Colours are only used in a terminal, and the words stay the same', async () => {
  const terminal = { isTTY: true, columns: 120 };
  const plain = (await run()).shown;
  const coloured = (await run([], { terminal, env: {} })).shown;
  assert.doesNotMatch(plain, /\x1b/);
  assert.match(coloured, /\x1b\[/);
  assert.equal(coloured.replace(/\x1b\[\d+m/g, ''), plain);
  assert.equal((await run([], { terminal, env: { NO_COLOR: '1' } })).shown, plain);
});
test('The command loads nothing that can reach Slack', () => {
  const seen = new Set();
  const visit = name => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const [, path] of text(name).matchAll(/from '(\.[^']+\.js)'/g)) visit(join(name, '..', path).replaceAll('\\', '/'));
  };
  visit('demo-showcase.js');
  visit('src/server.js');
  assert.ok(seen.has('src/showcase.js') && seen.has('src/evaluate.js'));
  for (const name of seen) assert.doesNotMatch(text(name), /hooks\.slack|SLACK_WEBHOOK|slack[\w-]*\.js'/, name);
});
