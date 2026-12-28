import test from 'node:test';
import assert from 'node:assert/strict';
import { withServer } from '../src/client.js';
import { fetchWorksheet, readConfig } from '../src/google-sheets.js';

// Reads the real Google Sheet, so it needs internet access and google-sheets.local.json.
// It is outside the test folder so that npm test never runs it.
// The expected figures are those of fixtures/collections.csv. If the sheet has other rows, they need to change too.
const DATE = '2026-12-29';

test('A new MCP server reads the real sheet and evaluates a claim with it', async () => {
  const started = Date.now();
  await withServer(['sheets', DATE], async (client, call) => {
    const { finance } = await call('get_business_context');
    console.log(finance);
    assert.equal(finance.source.mode, 'google_sheets');
    assert.equal(finance.source.status, 'available', finance.source.error?.message);
    assert.ok(Date.parse(finance.source.retrievedAt) >= started);
    assert.deepEqual(finance.records.map(r => r.customer_id), ['CUST-001', 'CUST-002', 'CUST-003', 'CUST-004', 'CUST-005']);
    const { customers, expectedUSD, receivedUSD, outstandingUSD } = finance.totals;
    assert.deepEqual({ customers, expectedUSD, receivedUSD, outstandingUSD },
      { customers: 5, expectedUSD: '100000.00', receivedUSD: '60000.00', outstandingUSD: '40000.00' });
    assert.equal(finance.receivedByCutoffPercent, 60);

    const check = value => call('evaluate_claim', {
      message: 'The founder approved the extra $15,000.', messageType: 'assertion', approvalClaim: 'approved', action: 'none_stated',
      facts: [{ field: 'increase_amount', value, currency: 'USD', excerpt: 'extra $15,000' }], sourceLine: 14
    });
    const misread = await check(10000);
    assert.equal(misread.condition.status, 'pending');
    assert.deepEqual(misread.evidence.finance.source, finance.source);
    assert.equal(misread.evidence.numbers[0].result, 'mismatch');
    assert.equal(misread.communication.recommendation, 'recheck_interpretation');
    assert.equal((await check(15000)).claim.terms.increase_amount.result, 'incorrect');

    const refreshed = await call('get_business_context', { refresh: true });
    assert.equal(refreshed.finance.source.status, 'available');
    assert.ok(refreshed.finance.source.retrievedAt > finance.source.retrievedAt);
  });
});
test('Google refuses a worksheet that does not exist, instead of sending the first one', async () => {
  await assert.rejects(fetchWorksheet({ ...readConfig(DATE), worksheet: 'No Such Worksheet' }), { code: 'worksheet_unavailable' });
});
test('An unknown spreadsheet is an error', async () => {
  await assert.rejects(fetchWorksheet({ ...readConfig(DATE), spreadsheetId: 'x'.repeat(44) }), { code: 'http_error' });
});
