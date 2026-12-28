import { withServer } from './src/client.js';

// A fixture scenario such as pending, or "sheets" with an optional business date for the live Google Sheet.
const args = process.argv.length > 2 ? process.argv.slice(2) : ['pending'];
console.log('Decision Validator | Synthetic case | ' + args.join(' '));
await withServer(args, async (client, call) => {
  const { tools } = await client.listTools();
  console.log('MCP connected  ·  version ' + client.getServerVersion().version + '  ·  ' + tools.map(t => t.name).join('  ·  '));
  const meeting = await call('get_call');
  const { rules, finance } = await call('get_business_context');
  const line = meeting.sentences.find(s => s.index === rules.sourceLine);
  console.log('\nFounder, line ' + line.index + '  “' + line.text + '”');
  showSource(finance);
  console.log('Review time    ' + finance.now + '  (simulated)');
  if (!finance.totals) console.log('Finance as of  ' + (finance.asOf ?? 'unknown'));
  console.log('Received by cutoff  ' + (finance.receivedByCutoffPercent == null ? 'unknown' : finance.receivedByCutoffPercent + '%'));

  // Both messages make the same claim. Only the proposed action differs.
  const check = (nextStep, action, facts = []) => call('evaluate_claim', {
    message: 'The founder approved the extra $10,000. ' + nextStep,
    messageType: 'assertion', approvalClaim: 'approved', action,
    facts: [{ field: 'increase_amount', value: 10000, currency: 'USD', excerpt: 'extra $10,000' }, ...facts],
    sourceLine: line.index
  });
  const prep = await check('Let’s prepare the creatives in-house for free.', 'free_internal_preparation');
  const spend = await check('Let’s spend all of it on ads.', 'financial_commitment', [
    { field: 'spend_amount', value: 10000, currency: 'USD', excerpt: 'spend all of it' },
    { field: 'funded_from', value: 'increase', excerpt: 'all of it' }
  ]);
  console.log('\nThis demo supplies both interpretations by hand. No AI model is involved.');
  for (const r of [prep, spend]) {
    console.log('\nMarketing  “' + r.message + '”');
    console.log('  Claim        ' + r.claim.assessment);
    console.log('  Action       ' + r.action.assessment);
    console.log('  Collections  ' + r.condition.status + (r.condition.verifiedException ? ', waived by ' + r.condition.verifiedException : ''));
    console.log('  Start date   ' + (r.condition.effective ? 'reached' : 'not reached'));
    console.log('  Response     ' + r.communication.recommendation);
    for (const reason of r.communication.reasons) console.log('               - ' + reason);
  }
  console.log('\n' + spend.advisory);
});

function showSource({ source, records, totals }) {
  if (source.mode === 'fixture') return console.log('Data source    local fixture "' + source.scenario + '"');
  console.log('Data source    live Google Sheet, worksheet "' + source.worksheet + '"');
  console.log('Retrieved at   ' + (source.retrievedAt ? source.retrievedAt + '  (real time, not proof that the records are current)' : 'not retrieved'));
  if (source.error) {
    process.exitCode = 1;
    return console.log('UNAVAILABLE    ' + source.error.message + '\n               No fixture figures are used instead.');
  }
  console.table(records);
  console.table(totals);
}
