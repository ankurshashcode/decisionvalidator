import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withServer } from '../src/client.js';
import { loadContext, loadRecords } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';
import { readConfig, sheetReader } from '../src/google-sheets.js';

// Every HTTP answer here is made up, so these tests need no internet access and no real spreadsheet.
const config = { spreadsheetId: 'made-up-spreadsheet-id', worksheet: 'Collections', businessDate: '2026-12-29' };
const HEADER = 'customer_id,expected_usd,received_usd,received_date';
const PAID = ['A,20000,20000,2026-12-28', 'B,15000,15000,2026-12-29', 'C,25000,25000,2026-12-29'];
const SHEET = [HEADER, ...PAID, 'D,10000,0,', 'E,30000,0,'].join('\r\n');
const PAGE = '<!DOCTYPE html><html><title>Sign in</title></html>';

const file = (worksheet = 'Collections') => ({ status: 200, headers: {
  'content-type': 'text/csv; charset=utf-8',
  'content-disposition': `attachment; filename="x.csv"; filename*=UTF-8''Finance%20Demo%20-%20${encodeURIComponent(worksheet)}.csv` } });
const page = status => ({ status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const answer = (body, init = file()) => async () => new Response(body, init);

const { rules } = loadRecords();
const read = (fetcher, businessDate = '2026-12-29', options) =>
  sheetReader({ ...config, businessDate }, rules, { fetcher, ...options })();
const readRows = (rows, businessDate) => read(answer([HEADER, ...rows].join('\n')), businessDate);

const spend = {
  message: 'The founder approved the extra $10,000. On January 4, spend all of it on ads.',
  messageType: 'assertion', approvalClaim: 'approved', action: 'financial_commitment', sourceLine: 14,
  facts: [
    { field: 'increase_amount', value: 10000, currency: 'USD', excerpt: '$10,000' },
    { field: 'spend_amount', value: 10000, currency: 'USD', excerpt: 'all of it' },
    { field: 'spend_date', value: '2027-01-04', excerpt: 'January 4' },
    { field: 'funded_from', value: 'increase', excerpt: 'all of it' }]
};
const judge = (finance, input = spend) => evaluate({ ...loadRecords(), finance }, input);

// An unusable sheet must leave everything open. It must never look like zero, or like the fixture's 60%.
function assertUnavailable(finance, code, message) {
  assert.equal(finance.source.status, 'unavailable');
  assert.equal(finance.source.error.code, code);
  assert.match(finance.source.error.message, message);
  assert.equal(finance.receivedByCutoffPercent, null);
  assert.equal(finance.totals, undefined);
  assert.equal(finance.records, undefined);
  const result = judge(finance);
  assert.equal(result.condition.status, 'unknown');
  assert.equal(result.action.assessment, 'review_required');
  assert.ok(result.condition.reasons[0].includes(finance.source.error.message));
}

// --- Retrieval ---

test('One GET request asks for the named worksheet, without credentials', async () => {
  const calls = [];
  await read(async (url, init) => { calls.push([url, init]); return new Response(SHEET, file()); });
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url.origin + url.pathname, 'https://docs.google.com/spreadsheets/d/made-up-spreadsheet-id/export');
  assert.deepEqual(Object.fromEntries(url.searchParams), { format: 'csv', range: "'Collections'!A:ZZ" });
  assert.deepEqual(Object.keys(init), ['signal']);
});
test('The source, the real retrieval time and the simulated business date are separate', async () => {
  const before = Date.now();
  const { source, now } = await read(answer(SHEET));
  assert.equal(source.mode, 'google_sheets');
  assert.equal(source.businessDate, '2026-12-29');
  assert.equal(now, '2026-12-29T23:59:59Z');
  assert.ok(Date.parse(source.retrievedAt) >= before && Date.parse(source.retrievedAt) <= Date.now());
});
test('Web pages, wrong worksheets and refused requests are not data, even with HTTP 200', async () => {
  const cases = [
    [PAGE, page(200), 'unexpected_html', /sign-in page/],
    [PAGE, file(), 'unexpected_html', /sign-in page/],
    [PAGE, page(400), 'worksheet_unavailable', /"Collections" probably does not exist/],
    [SHEET, file('Budget'), 'worksheet_unavailable', /could not be confirmed/],
    [SHEET, { headers: { 'content-type': 'text/csv' } }, 'worksheet_unavailable', /could not be confirmed/],
    ['{}', { headers: { 'content-type': 'application/json' } }, 'unexpected_format', /application\/json/],
    [PAGE, page(401), 'http_error', /HTTP 401/],
    [PAGE, page(404), 'http_error', /HTTP 404/],
    ['', { status: 503 }, 'http_error', /HTTP 503/]
  ];
  for (const [body, init, code, message] of cases) assertUnavailable(await read(answer(body, init)), code, message);
});
test('Network failures and slow answers end in a clear error', async () => {
  const offline = async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); };
  assertUnavailable(await read(offline), 'network_error', /ENOTFOUND/);
  const silent = (url, { signal }) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => {}, 5000);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); });
  });
  assertUnavailable(await read(silent, undefined, { timeoutMs: 20 }), 'timeout', /did not answer within/);
});
test('Error messages never contain the spreadsheet ID', async () => {
  for (const fetcher of [answer(PAGE, page(404)), answer(PAGE, page(400)), async url => { throw Error('failed: ' + url); }]) {
    assert.ok(!JSON.stringify(judge(await read(fetcher))).includes(config.spreadsheetId));
  }
});

// --- Calculation ---

test('The totals come from the records', async () => {
  const finance = await read(answer(SHEET));
  assert.equal(finance.records.length, 5);
  assert.deepEqual(finance.records[3], { customer_id: 'D', expected_usd: '10000.00', received_usd: '0.00', received_date: null });
  assert.equal(finance.receivedByCutoffPercent, 60);
  assert.deepEqual(finance.totals, { customers: 5, expectedUSD: '100000.00', receivedUSD: '60000.00',
    receivedByDeadlineUSD: '60000.00', receivedAfterDeadlineUSD: '0.00', outstandingUSD: '40000.00',
    datedAfterBusinessDateUSD: '0.00', countedThrough: '2026-12-29' });
  assert.equal(judge(finance).condition.status, 'pending');
});
test('A payment dated in the future is not counted before its date', async () => {
  const { totals, receivedByCutoffPercent } = await read(answer(SHEET), '2026-12-28');
  assert.equal(receivedByCutoffPercent, 20);
  assert.equal(totals.receivedUSD, '20000.00');
  assert.equal(totals.outstandingUSD, '80000.00');
  assert.equal(totals.datedAfterBusinessDateUSD, '40000.00');
});
test('A late payment is received, but never counts toward the deadline', async () => {
  const rows = [...PAID, 'D,10000,10000,2027-01-01', 'E,30000,30000,2027-01-02'];
  const finance = await readRows(rows, '2027-01-04');
  assert.equal(finance.receivedByCutoffPercent, 70);
  assert.deepEqual([finance.totals.receivedUSD, finance.totals.receivedByDeadlineUSD, finance.totals.receivedAfterDeadlineUSD, finance.totals.outstandingUSD],
    ['100000.00', '70000.00', '30000.00', '0.00']);
  assert.equal(finance.totals.countedThrough, '2027-01-01');
  const result = judge(finance);
  assert.equal(result.condition.status, 'missed');
  assert.equal(result.action.assessment, 'review_required');
});
test('Full payment by the deadline meets the condition, and the start date still applies', async () => {
  const rows = [...PAID, 'D,10000,10000,2027-01-01', 'E,30000,30000,2027-01-01'];
  assert.equal(judge(await readRows(rows, '2026-12-31')).condition.status, 'pending');
  const early = judge(await readRows(rows, '2027-01-01'));
  assert.deepEqual([early.condition.status, early.condition.effective], ['met', false]);
  const ready = judge(await readRows(rows, '2027-01-04'));
  assert.equal(ready.action.assessment, 'recorded_terms_met');
  assert.match(ready.advisory, /No spending authority granted/);
});
test('Cents are added exactly, and one missing cent is not 100%', async () => {
  const cents = await readRows(['A,0.10,0.10,2026-12-28', 'B,0.20,0.20,2026-12-28', 'C,"$1,234.5",0,']);
  assert.equal(cents.totals.receivedUSD, '0.30');
  assert.equal(cents.totals.expectedUSD, '1234.80');
  const short = await readRows(['A,90000000000000.00,89999999999999.99,2026-12-28'], '2027-01-04');
  assert.equal(short.receivedByCutoffPercent, 99.99);
  assert.equal(short.totals.outstandingUSD, '0.01');
  assert.equal(judge(short).condition.status, 'missed');
});

// --- Records that cannot be used ---

test('Missing, renamed or repeated columns are named', async () => {
  for (const [header, name] of [
    ['customer_id,expected_usd,received_usd', 'received_date'],
    ['customer_id,expected_usd,paid_usd,received_date', 'received_usd'],
    ['customer_id,expected_usd,received_usd,received_usd', 'received_usd']
  ]) assertUnavailable(await read(answer(header + '\nA' + ',1'.repeat(header.split(',').length - 1))), 'wrong_columns', new RegExp(name));
  assertUnavailable(await read(answer('')), 'wrong_columns', /It contains: nothing/);
});
test('The order of the columns, extra columns and blank rows do not matter', async () => {
  const csv = 'note,received_date,received_usd,expected_usd,customer_id\n"paid, by card",2026-12-28,5,10,A\n,,,,\n';
  const finance = await read(answer(csv));
  assert.equal(finance.receivedByCutoffPercent, 50);
  assert.equal(finance.records.length, 1);
});
test('One bad record makes the whole sheet unusable, and the message says where', async () => {
  for (const [row, message] of [
    ['a,1,0,', /Row 5 \(a\): customer_id appears more than once/],
    [',1,0,', /Row 5: customer_id is missing/],
    ['Total,60000,60000,2026-12-29', /looks like a total/],
    ['X,,0,', /expected_usd is missing/],
    ['X,1,,', /received_usd is missing\. A blank is not counted as zero/],
    ['X,-1,0,', /expected_usd is negative/],
    ['X,1,-1,2026-12-28', /received_usd is negative/],
    ['X,1,($1.00),2026-12-28', /received_usd is negative/],
    ['X,1,n/a,', /received_usd is not a clear amount: "n\/a"/],
    ['X,1,#REF!,', /not a clear amount/],
    ['X,10.000,0,', /not a clear amount/],
    ['X,1,1,', /money was received, but received_date is missing/],
    ['X,1,0,2026-12-28', /received_usd is 0/],
    ['X,1,1,2026-02-30', /not a valid YYYY-MM-DD date/],
    ['X,1,1,12\/28\/2026', /not a valid YYYY-MM-DD date/],
    ['X,1,2,2026-12-28', /more than expected_usd/]
  ]) assertUnavailable(await readRows([...PAID, row]), 'invalid_records', message);
});
test('Unreadable CSV, no customers and nothing expected are separate errors', async () => {
  assertUnavailable(await readRows(['A,1,0,,,extra']), 'malformed_csv', /not readable as CSV/);
  assertUnavailable(await readRows(['"A,1,0,']), 'malformed_csv', /not readable as CSV/);
  assertUnavailable(await readRows([]), 'no_records', /no customer records/);
  assertUnavailable(await readRows(['A,0,0,']), 'nothing_expected', /total expected is zero/);
});

// --- Configuration and modes ---

test('A missing or unfinished configuration is refused', t => {
  const folder = mkdtempSync(join(tmpdir(), 'decisionvalidator-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'config.json');
  assert.throws(() => readConfig(undefined, path), /Copy google-sheets\.example\.json/);
  writeFileSync(path, '\uFEFF' + JSON.stringify(config));
  assert.deepEqual(readConfig(undefined, path), config);
  assert.equal(readConfig('2027-01-04', path).businessDate, '2027-01-04');
  assert.throws(() => readConfig('tomorrow', path), /Use a date such as/);
  assert.throws(() => readConfig('2026-12-29', new URL('../google-sheets.example.json', import.meta.url)), /between \/d\/ and \/edit/);
});
test('A deadline in the middle of a day is refused, because the sheet has no times', () => {
  assert.throws(() => sheetReader(config, { ...rules, deadline: '2027-01-01T12:00:00Z' }), /end of a UTC day/);
});
test('Fixture mode says that it is a fixture', () => {
  const { evidence } = evaluate(loadContext('pending'), spend);
  assert.deepEqual(evidence.finance, { source: { mode: 'fixture', scenario: 'pending' }, receivedByCutoffPercent: 60 });
});

// --- The whole path over MCP ---

test('A new MCP server uses one snapshot until a refresh, and never falls back to old or fixture figures', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'decisionvalidator-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'config.json');
  writeFileSync(path, JSON.stringify(config));
  // Runs inside the server process before anything else, and gives each request the next answer.
  const replies = [[SHEET, file()], [SHEET.replace('D,10000,0,', 'D,10000,10000,2026-12-29'), file()], [PAGE, page(200)]];
  const preload = `const replies = ${JSON.stringify(replies)};
    globalThis.fetch = async () => { if (!replies.length) throw Error('Unexpected request'); return new Response(...replies.shift()); };`;

  await withServer(['sheets', '2026-12-29', path], async (client, call) => {
    // Sent together, so both must wait for the same request.
    const [context, result] = await Promise.all([call('get_business_context'), call('evaluate_claim', spend)]);
    assert.equal(context.finance.receivedByCutoffPercent, 60);
    assert.deepEqual(result.evidence.finance.source, context.finance.source);
    assert.deepEqual(result.evidence.finance.totals, context.finance.totals);
    assert.equal(result.condition.status, 'pending');
    assert.match(result.condition.reasons[0], /60%, or 60000\.00 of 100000\.00 USD, with payment dates through 2026-12-29/);
    assert.ok(result.evidence.limitations.some(note => /does not say when its records were last updated/.test(note)));

    const misread = await call('evaluate_claim', { ...spend, message: spend.message.replace('$10,000', '$15,000'),
      facts: [{ ...spend.facts[0], excerpt: '$15,000' }, ...spend.facts.slice(1)] });
    assert.equal(misread.evidence.numbers[0].result, 'mismatch');
    assert.equal(misread.communication.recommendation, 'recheck_interpretation');
    const omitted = await call('evaluate_claim', { ...spend, action: 'none_stated', facts: [] });
    assert.equal(omitted.evidence.numbers[0].result, 'not_interpreted');
    assert.deepEqual((await call('get_business_context')).finance, context.finance);

    const refreshed = await call('get_business_context', { refresh: true });
    assert.equal(refreshed.finance.receivedByCutoffPercent, 70);
    assert.deepEqual((await call('evaluate_claim', spend)).evidence.finance.totals, refreshed.finance.totals);

    const failed = await call('get_business_context', { refresh: true });
    assert.equal(failed.finance.source.error.code, 'unexpected_html');
    const unknown = await call('evaluate_claim', spend);
    assert.equal(unknown.condition.status, 'unknown');
    assert.equal(unknown.evidence.finance.receivedByCutoffPercent, null);
    assert.equal(unknown.evidence.finance.source.mode, 'google_sheets');
  }, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
});
