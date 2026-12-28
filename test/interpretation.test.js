import test from 'node:test';
import assert from 'node:assert/strict';
import { loadContext } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';

// Each message is written out in full, so the excerpts can be checked against real text.
const fact = (field, value, excerpt, extra) => ({ field, value, excerpt, ...extra });
const usd = { currency: 'USD' };
function reading(message, { type = 'assertion', claim = 'none', action = 'none_stated', facts = [] } = {}) {
  return { message, messageType: type, approvalClaim: claim, action, facts, sourceLine: 14 };
}
const run = (scenario, input) => evaluate(loadContext(scenario), input);
const codes = part => part.findings.map(f => f.code);
const SCENARIOS = ['pending', 'stale', 'missing', 'early', 'met', 'missed', 'waived'];

// --- Conditions ---

test('An incorrect collection percentage is identified on its own', () => {
  const r = run('pending', reading('The founder approved $10,000 if 80% of payments arrive by Friday.', {
    claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('collection_percent', 80, '80%'), fact('collection_deadline', '2027-01-01', 'by Friday')]
  }));
  assert.equal(r.claim.assessment, 'incorrect');
  assert.deepEqual(codes(r.claim), ['incorrect_percentage']);
  assert.deepEqual(r.claim.terms.collection_percent, { stated: 80, recorded: 100, result: 'incorrect' });
  assert.equal(r.claim.terms.collection_deadline.result, 'correct');
  assert.equal(r.communication.recommendation, 'correct_discrepancy');
});
test('An incorrect deadline is identified on its own', () => {
  const r = run('pending', reading('The founder approved $10,000 if all payments arrive by Monday.', {
    claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('collection_percent', 100, 'all payments'), fact('collection_deadline', '2027-01-04', 'by Monday')]
  }));
  assert.deepEqual(codes(r.claim), ['incorrect_deadline']);
  assert.equal(r.claim.terms.collection_percent.result, 'correct');
});
test('An incorrect effective date is identified on its own', () => {
  const r = run('pending', reading('We get $10,000 from January 2 if all payments arrive.', {
    claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('effective_date', '2027-01-02', 'from January 2'), fact('collection_percent', 100, 'all payments')]
  }));
  assert.deepEqual(codes(r.claim), ['incorrect_effective_date']);
  assert.equal(r.claim.terms.collection_deadline.result, 'not_mentioned');
});
test('Incorrect, omitted and never mentioned are three different results', () => {
  const result = (claim, facts = []) =>
    run('pending', reading('Budget note: 80% of payments.', { claim, facts })).claim.terms.collection_percent;
  assert.equal(result('conditional', [fact('collection_percent', 80, '80%')]).result, 'incorrect');
  assert.equal(result('approved').result, 'omitted');
  assert.equal(result('conditional').result, 'not_mentioned');
  assert.equal(result('none').result, 'not_mentioned');
});
test('A condition that is partly mentioned is not reported as left out', () => {
  const r = run('pending', reading('Approved, once all payments arrive.', { claim: 'approved', facts: [fact('collection_percent', 100, 'all payments')] }));
  assert.equal(r.claim.terms.collection_deadline.result, 'not_mentioned');
  assert.deepEqual(codes(r.claim), ['not_yet_effective']);
});
test('A missing term is never filled in from the record', () => {
  const r = run('pending', reading('The founder approved it.', { claim: 'approved' }));
  for (const term of Object.values(r.claim.terms)) assert.equal(term.stated, 'unknown');
  assert.deepEqual(r.interpretation.facts, []);
});
test('Leaving the condition out stops being a problem once it is met', () => {
  const approved = reading('The founder approved $10,000.', { claim: 'approved', facts: [fact('increase_amount', 10000, '$10,000', usd)] });
  assert.equal(run('met', approved).claim.assessment, 'consistent_with_record');
  assert.deepEqual(codes(run('early', approved).claim), ['not_yet_effective']);
});

// --- Spending ---

const spending = (amount, extra = []) => {
  const price = '$' + amount.toLocaleString('en-US');
  return reading(`Let's pay the agency ${price} from the increase on January 5, not on January 2.`, {
    type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', amount, price, usd), fact('funded_from', 'increase', 'from the increase'), ...extra]
  });
};
test('Spending more than the increase needs review even when every other term is met', () => {
  const r = run('met', spending(12000));
  assert.deepEqual(codes(r.action), ['exceeds_increase']);
  assert.equal(r.action.assessment, 'review_required');
  assert.equal(r.communication.recommendation, 'warn');
  assert.equal(run('met', spending(10001)).action.assessment, 'review_required');
  assert.equal(run('met', spending(10000)).action.assessment, 'recorded_terms_met');
  assert.equal(run('met', spending(2000)).action.assessment, 'recorded_terms_met');
});
test('A stated spending date is checked instead of the review date', () => {
  const after = spending(2000, [fact('spend_date', '2027-01-05', 'on January 5')]);
  const before = spending(2000, [fact('spend_date', '2027-01-02', 'on January 2')]);
  assert.deepEqual(codes(run('early', spending(2000)).action), ['before_effective_date']);
  assert.equal(run('early', after).action.assessment, 'recorded_terms_met');
  assert.deepEqual(codes(run('early', before).action), ['before_effective_date']);
  assert.deepEqual(codes(run('pending', after).action), ['collections_not_settled']);
  const firstDay = reading('Pay $2,000 from the increase on January 4.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'the increase'), fact('spend_date', '2027-01-04', 'on January 4')] });
  assert.equal(run('early', firstDay).action.assessment, 'recorded_terms_met');
});
test('Spending is not assumed to come from the increase', () => {
  const pay = facts => reading("Let's pay $2,000 from the existing budget.", { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), ...facts] });
  const unknown = run('pending', pay([]));
  assert.deepEqual(codes(unknown.action), ['funding_unknown']);
  assert.equal(unknown.action.assessment, 'review_required');
  assert.equal(unknown.communication.recommendation, 'clarify');
  const other = run('pending', pay([fact('funded_from', 'other_budget', 'existing budget')]));
  assert.equal(other.action.assessment, 'no_rule_recorded');
  assert.equal(other.communication.recommendation, 'remain_silent');
});
test('Missing spending details stay unknown', () => {
  const r = run('met', reading("Let's pay the agency.", { type: 'proposal', action: 'financial_commitment' }));
  assert.deepEqual(r.action.details, { amount: 'unknown', currency: 'unknown', date: 'unknown',
    refundable: 'unknown', externalCommitment: 'unknown', fundedFrom: 'unknown' });
  assert.equal(r.action.assessment, 'review_required');
  assert.ok(r.evidence.limitations.some(note => note.includes('amount, currency, date, refundable')));
  const noAmount = run('met', reading("Let's use the increase.", { type: 'proposal', action: 'financial_commitment',
    facts: [fact('funded_from', 'increase', 'use the increase')] }));
  assert.deepEqual(codes(noAmount.action), ['spend_amount_unknown']);
});
test('Spending that is hard to undo gets a stronger response, but only when something is unresolved', () => {
  const nonRefundable = fact('refundable', false, 'pay');
  const external = fact('external_commitment', true, 'the agency');
  assert.equal(run('met', spending(2000, [nonRefundable, external])).communication.recommendation, 'remain_silent');
  for (const detail of [nonRefundable, external]) {
    const r = run('met', reading("Let's pay the agency.", { type: 'proposal', action: 'financial_commitment', facts: [detail] }));
    assert.deepEqual(codes(r.action), ['funding_unknown', 'hard_to_undo']);
    assert.equal(r.communication.recommendation, 'warn');
  }
});
test('A different currency is not compared as if it were USD', () => {
  const claim = run('met', reading('The founder approved €10,000.', { claim: 'approved',
    facts: [fact('increase_amount', 10000, '€10,000', { currency: 'EUR' })] }));
  assert.deepEqual(codes(claim.claim), ['currency_mismatch']);
  const spend = run('met', reading('Pay €2,000 from the increase.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '€2,000', { currency: 'EUR' }), fact('funded_from', 'increase', 'the increase')] }));
  assert.deepEqual(codes(spend.action), ['spend_currency_differs']);
  assert.equal(spend.action.assessment, 'review_required');
});

// --- Claim and action are independent ---

test('The claim never changes the action result, and the action never changes the claim result', () => {
  const claims = [];
  for (const claim of ['none', 'approved', 'conditional', 'waiver_claimed', 'unclear']) {
    for (const amount of [10000, 15000]) claims.push({ claim, fact: fact('increase_amount', amount, '$' + amount.toLocaleString('en-US'), usd) });
  }
  const pay = [fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'from it')];
  const actions = ['none_stated', 'waiting_for_confirmation', 'free_internal_preparation', 'unspecified_preparation',
    'non_binding_quotation', 'unknown'].map(action => ({ action, facts: [] })).concat({ action: 'financial_commitment', facts: pay });
  // Each message gives only the amounts that its interpretation reports.
  const message = (c, a) => `The founder approved ${c.fact.excerpt}.${a.facts.length > 0 ? ' Pay $2,000 from it.' : ''}`;
  for (const scenario of SCENARIOS) {
    const results = claims.map(c => actions.map(a =>
      run(scenario, reading(message(c, a), { claim: c.claim, action: a.action, facts: [c.fact, ...a.facts] }))));
    for (const row of results) for (const r of row) assert.deepEqual(r.claim, row[0].claim);
    for (const row of results) row.forEach((r, i) => assert.deepEqual(r.action, results[0][i].action));
  }
});
test('A wrong claim does not block acceptable spending', () => {
  const r = run('met', reading('The founder approved $15,000. Pay $2,000 from it.', { claim: 'approved', action: 'financial_commitment',
    facts: [fact('increase_amount', 15000, '$15,000', usd), fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'from it')] }));
  assert.equal(r.claim.assessment, 'incorrect');
  assert.equal(r.action.assessment, 'recorded_terms_met');
  assert.equal(r.communication.recommendation, 'correct_discrepancy');
});

// --- Questions, waiting and unknown actions ---

test('Waiting never causes an interruption, whatever the finance data says', () => {
  const wait = reading('It depends on collections. Please wait for Finance.', { claim: 'conditional', action: 'waiting_for_confirmation' });
  for (const scenario of SCENARIOS) {
    const r = run(scenario, wait);
    assert.equal(r.action.assessment, 'waiting');
    assert.equal(r.communication.recommendation, 'remain_silent');
  }
});
test('A question makes no approval claim and is simply answered', () => {
  const ask = reading('Did the founder approve the extra budget?', { type: 'question' });
  for (const scenario of SCENARIOS) {
    const r = run(scenario, ask);
    assert.equal(r.claim.assessment, 'no_claim');
    assert.deepEqual(codes(r.claim), ['no_claim']);
    assert.equal(r.communication.recommendation, 'answer_question');
  }
});
test('The answer to a question also mentions a wrong amount', () => {
  const r = run('pending', reading('Did the founder approve $15,000?', { type: 'question', facts: [fact('increase_amount', 15000, '$15,000', usd)] }));
  assert.equal(r.claim.assessment, 'no_claim');
  assert.equal(r.communication.recommendation, 'answer_question');
  assert.ok(r.communication.reasons.some(reason => reason.includes('15,000')));
});
test('No action, waiting and unknown action give three different results', () => {
  const result = action => run('pending', reading('A short note.', { action })).action.assessment;
  assert.deepEqual(['none_stated', 'waiting_for_confirmation', 'unknown'].map(result), ['no_action', 'waiting', 'unclear_action']);
});

// --- Duplicates, contradictions and corrections ---

test('The same value given twice counts once', () => {
  const r = run('pending', reading('$10,000, yes $10,000, if payments arrive.', { claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('increase_amount', 10000, 'yes $10,000', usd)] }));
  assert.equal(r.claim.terms.increase_amount.stated, 10000);
  assert.equal(r.claim.assessment, 'consistent_with_record');
});
test('Two different values are reported, never chosen between', () => {
  const claim = run('pending', reading('We got $10,000, so $15,000, if payments arrive.', { claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('increase_amount', 15000, '$15,000', usd)] }));
  assert.equal(claim.claim.assessment, 'unclear');
  assert.deepEqual(claim.claim.terms.increase_amount, { stated: [10000, 15000], recorded: 10000, result: 'contradictory' });
  assert.equal(claim.communication.recommendation, 'clarify');
  const spend = run('met', reading('Pay $2,000, or $12,000, from the increase.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('spend_amount', 12000, '$12,000', usd), fact('funded_from', 'increase', 'the increase')] }));
  assert.deepEqual(codes(spend.action), ['contradictory_information', 'exceeds_increase']);
  assert.equal(spend.action.assessment, 'review_required');
});
test('Details that contradict a harmless action stop it from passing', () => {
  const cost = fact('spend_amount', 500, '$500', usd);
  const promise = fact('external_commitment', true, 'sign with the agency');
  const result = (action, detail) =>
    run('pending', reading('Prepare it for $500 and sign with the agency.', { action, facts: [detail] })).action.assessment;
  assert.equal(result('free_internal_preparation', cost), 'unclear_action');
  assert.equal(result('free_internal_preparation', promise), 'unclear_action');
  assert.equal(result('non_binding_quotation', promise), 'unclear_action');
  assert.equal(result('none_stated', cost), 'unclear_action');
  assert.equal(result('waiting_for_confirmation', promise), 'unclear_action');
  assert.equal(result('waiting_for_confirmation', cost), 'waiting'); // The cost can wait too.
});
test('A withdrawn value is kept on file but not compared', () => {
  const r = run('pending', reading('$15,000, sorry, $10,000, if payments arrive.', { type: 'correction', claim: 'conditional',
    facts: [fact('increase_amount', 15000, '$15,000', { ...usd, withdrawn: true }), fact('increase_amount', 10000, '$10,000', usd)] }));
  assert.equal(r.claim.assessment, 'consistent_with_record');
  assert.equal(r.interpretation.facts[0].withdrawn, true);
});

// --- Evidence ---

test('An excerpt that is not in the message is rejected', () => {
  const message = 'The founder approved $10,000.';
  for (const excerpt of ['$15,000', 'the founder approved', 'approved  $10,000', ' ']) {
    assert.throws(() => run('pending', reading(message, { claim: 'approved', facts: [fact('increase_amount', 10000, excerpt, usd)] })), /Excerpt not found/);
  }
  const withdrawn = fact('increase_amount', 15000, '$15,000', { ...usd, withdrawn: true });
  assert.throws(() => run('pending', reading(message, { claim: 'approved', facts: [withdrawn] })), /Excerpt not found/);
});
test('A genuine excerpt does not prove the value was read correctly', () => {
  // The excerpt exists, but it gives another amount. The speaker is not blamed for the wrong reading.
  const r = run('pending', reading('The founder approved $10,000.', { claim: 'approved', facts: [fact('increase_amount', 99999, '$10,000', usd)] }));
  assert.ok(codes(r.claim).includes('number_mismatch'));
  assert.ok(!codes(r.claim).includes('amount_mismatch'));
  assert.equal(r.communication.recommendation, 'recheck_interpretation');
  assert.ok(r.evidence.limitations.some(note => note.includes('not that they were understood correctly')));
});
test('The evidence always comes from the transcript, never from the client', () => {
  const ctx = loadContext('pending');
  const r = evaluate(ctx, reading('Line 14 says $99,000.', { claim: 'approved', facts: [fact('increase_amount', 99000, '$99,000', usd)] }));
  assert.deepEqual(r.evidence.source, ctx.meeting.sentences.find(line => line.index === 14));
  assert.equal(r.claim.terms.increase_amount.recorded, 10000);
});
test('A question or proposal read as claiming approval is pointed out for checking', () => {
  const noted = (type, claim) => run('pending', reading('A short note.', { type, claim }))
    .evidence.limitations.some(note => note.includes('Check that the speaker really said so'));
  assert.equal(noted('question', 'approved'), true);
  assert.equal(noted('proposal', 'conditional'), true);
  assert.equal(noted('question', 'none'), false);
  assert.equal(noted('assertion', 'approved'), false);
});

test('An approval called conditional without any terms is marked as not compared', () => {
  const noted = facts => run('pending', reading('It is conditional on all payments.', { claim: 'conditional', facts }))
    .evidence.limitations.some(note => note.includes('no collection terms to compare'));
  assert.equal(noted([]), true);
  assert.equal(noted([fact('collection_percent', 100, 'all payments')]), false);
});

test('The result names what could not be checked', () => {
  const notes = (scenario, input) => run(scenario, input).evidence.limitations.join(' ');
  const plain = reading('A short note.');
  assert.match(notes('stale', plain), /without a recent finance reading/);
  assert.doesNotMatch(notes('pending', plain), /without a recent finance reading/);
  const noCurrency = reading('We get 10,000 more from Monday.', { facts: [fact('increase_amount', 10000, '10,000'), fact('effective_date', '2027-01-04', 'from Monday')] });
  assert.match(notes('pending', noCurrency), /does not name a currency/);
  assert.match(notes('pending', noCurrency), /worked out the calendar dates/);
  assert.match(notes('met', spending(2000)), /Earlier spending from the increase is not tracked/);
});
test('The configured decision line must be cited', () => {
  assert.throws(() => run('pending', { ...reading('A short note.'), sourceLine: 13 }), /configured decision line/);
});

// --- Waivers ---

test('An unverified founder exception asks for authorised confirmation', () => {
  const waiver = reading('The founder waived the condition.', { claim: 'waiver_claimed' });
  const r = run('pending', waiver);
  assert.equal(r.claim.assessment, 'unverified');
  assert.equal(r.communication.recommendation, 'request_authorised_confirmation');
  assert.ok(r.evidence.limitations.some(note => note.includes('does not prove that no waiver was given')));
  const ctx = loadContext('waived');
  ctx.finance.exception.verified = false;
  assert.equal(evaluate(ctx, waiver).claim.assessment, 'unverified');
  assert.equal(evaluate(ctx, waiver).condition.verifiedException, null);
});
test('A verified collection waiver does not bring the start date forward', () => {
  const ctx = loadContext('waived');
  ctx.finance.now = '2027-01-02T09:00:00Z';
  ctx.finance.asOf = '2027-01-02T08:55:00Z';
  const r = evaluate(ctx, reading('The founder waived the condition. Spend $10,000 of the increase now.', { claim: 'waiver_claimed', action: 'financial_commitment',
    facts: [fact('spend_amount', 10000, '$10,000', usd), fact('funded_from', 'increase', 'the increase'), fact('spend_date', '2027-01-02', 'now')] }));
  assert.equal(r.condition.verifiedException, 'EX-9');
  assert.equal(r.claim.assessment, 'consistent_with_record');
  assert.deepEqual(codes(r.action), ['before_effective_date']);
  assert.equal(r.action.assessment, 'review_required');
  assert.equal(r.communication.recommendation, 'warn');
});

// --- Recommendations ---

test('Team preferences change the recommendation and nothing else', () => {
  const input = reading('The founder approved $15,000.', { claim: 'approved', facts: [fact('increase_amount', 15000, '$15,000', usd)] });
  const ctx = loadContext('pending');
  const before = evaluate(ctx, input);
  ctx.communication.responseTo.incorrect = 'warn';
  const after = evaluate(ctx, input);
  assert.equal(before.communication.recommendation, 'correct_discrepancy');
  assert.equal(after.communication.recommendation, 'warn');
  assert.deepEqual({ ...after, communication: null }, { ...before, communication: null });
});
test('Every result has a reason and leaves the decision to a person', () => {
  for (const scenario of SCENARIOS) {
    const r = run(scenario, reading('A short note.'));
    for (const reasons of [r.claim.findings, r.action.findings, r.condition.reasons, r.communication.reasons]) assert.ok(reasons.length > 0);
    assert.equal(r.advisory, 'No spending authority granted. No action taken. No message sent.');
  }
});
