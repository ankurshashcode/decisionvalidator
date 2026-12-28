import test from 'node:test';
import assert from 'node:assert/strict';
import { loadContext } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';

// The guarantees from version 0.1, written in the new input format.
// As in 0.1, `amount` is both the claimed increase and the amount to spend.
function note({ amount = 10000, approvalClaim = 'approved', action = 'free_internal_preparation' } = {}) {
  const price = '$' + amount.toLocaleString('en-US');
  const facts = [{ field: 'increase_amount', value: amount, currency: 'USD', excerpt: price }];
  if (action === 'financial_commitment') {
    facts.push({ field: 'spend_amount', value: amount, currency: 'USD', excerpt: 'all of it' });
    facts.push({ field: 'funded_from', value: 'increase', excerpt: 'all of it' });
  }
  const next = action === 'financial_commitment' ? 'spend all of it on ads' : 'prepare the creatives in-house for free';
  return { message: `The founder approved the extra ${price}. Let's ${next}.`,
    messageType: 'assertion', approvalClaim, action, facts, sourceLine: 14 };
}
const original = note();
const spend = note({ action: 'financial_commitment' });
const run = (scenario, claim = spend) => evaluate(loadContext(scenario), claim);
const problems = part => part.findings.filter(f => f.kind !== 'ok').map(f => f.code);

test('A. An omitted condition and permissible preparation can coexist', () => {
  const r = run('pending', original);
  assert.ok(problems(r.claim).includes('condition_omitted'));
  assert.equal(r.condition.status, 'pending');
  assert.equal(r.action.assessment, 'prep_permitted');
});
test('B. Explicit qualification removes the warning for free preparation', () => {
  const r = run('pending', note({ approvalClaim: 'conditional' }));
  assert.deepEqual(problems(r.claim), []);
  assert.equal(r.action.assessment, 'prep_permitted');
});
test('C. A larger increase is unsupported even after collections clear', () => {
  const r = run('met', note({ amount: 15000, action: 'financial_commitment' }));
  assert.deepEqual(problems(r.claim), ['amount_mismatch']);
  assert.equal(r.action.assessment, 'review_required');
});
test('D. Understanding the condition does not permit an early advance', () => {
  const r = run('pending', note({ approvalClaim: 'conditional', action: 'financial_commitment' }));
  assert.deepEqual(problems(r.claim), []);
  assert.equal(r.action.assessment, 'review_required');
});
test('E. Six-hour-old receipts are inconclusive', () => {
  assert.equal(run('stale').condition.status, 'unknown');
  assert.equal(run('stale').action.assessment, 'review_required');
});
test('F. Full collection alone cannot move the effective date', () => {
  assert.equal(run('early').condition.status, 'met');
  assert.equal(run('early').action.assessment, 'review_required');
  assert.equal(run('met').action.assessment, 'recorded_terms_met');
});
test('G. Missing data and unclear intent remain unresolved', () => {
  const r = run('missing', note({ approvalClaim: 'unclear', action: 'unknown' }));
  assert.equal(r.condition.status, 'unknown');
  assert.equal(r.action.assessment, 'unclear_action');
  assert.ok(problems(r.claim).includes('unclear_wording'));
});
test('H. A waiver claim needs independent evidence', () => {
  const claim = note({ approvalClaim: 'waiver_claimed', action: 'financial_commitment' });
  const r = run('missed', claim);
  assert.equal(r.condition.status, 'missed');
  assert.equal(r.action.assessment, 'review_required');
  assert.deepEqual(problems(r.claim), ['unverified_waiver']);
  assert.equal(run('waived', claim).condition.verifiedException, 'EX-9');
  assert.equal(run('waived', claim).action.assessment, 'recorded_terms_met');
});
test('A waiver cannot bypass its scope, authority, amount or issue date', () => {
  for (const patch of [{ verified:false }, { role:'analyst' }, { decision:'other' },
    { scope:'date' }, { increaseUSD:12000 }, { at:'2027-01-05T00:00:00Z' }]) {
    const ctx = loadContext('waived');
    Object.assign(ctx.finance.exception, patch);
    assert.equal(evaluate(ctx, spend).action.assessment, 'review_required');
  }
});
test('A fresh snapshot just before cutoff cannot establish a missed deadline', () => {
  const ctx = loadContext('pending');
  ctx.finance.now = '2027-01-02T00:05:00Z';
  ctx.finance.asOf = '2027-01-01T23:50:00Z';
  assert.equal(evaluate(ctx, spend).condition.status, 'pending');
});
test('A finance reading dated after the review time is not usable', () => {
  const ctx = loadContext('met');
  ctx.finance.asOf = '2027-01-04T09:05:00Z';
  assert.equal(evaluate(ctx, spend).condition.status, 'unknown');
  assert.equal(evaluate(ctx, spend).action.assessment, 'review_required');
});
test('An unknown scenario is refused with the list of choices', () => {
  assert.throws(() => loadContext('unheard_of'), /Choose pending, stale/);
});
test('Changing the preparation rule changes only the action', () => {
  const ctx = loadContext('pending');
  const before = evaluate(ctx, original);
  ctx.rules.allowFreeInternalPrep = false;
  const after = evaluate(ctx, original);
  assert.equal(after.action.assessment, 'review_required');
  assert.deepEqual(after.claim, before.claim);
  assert.deepEqual(after.condition, before.condition);
});
