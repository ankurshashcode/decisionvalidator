import test from 'node:test';
import assert from 'node:assert/strict';
import { loadContext } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';
import { inputSchema } from '../src/interpretation.js';

// Does each amount and percentage in the interpretation agree with the words quoted for it?
// And does the interpretation account for every amount of money in the message?
const fact = (field, value, excerpt, extra) => ({ field, value, excerpt, ...extra });
const usd = { currency: 'USD' };
function reading(message, { type = 'assertion', claim = 'none', action = 'none_stated', facts = [] } = {}) {
  return { message, messageType: type, approvalClaim: claim, action, facts, sourceLine: 14 };
}
const run = (scenario, input) => evaluate(loadContext(scenario), input);
const codes = part => part.findings.map(f => f.code);

// The result for one number. Without an excerpt, the words around it are left out of the quote.
const amount = (written, value, currency = 'USD', excerpt = written) =>
  run('pending', reading(`We got ${written} more.`, { facts: [fact('increase_amount', value, excerpt, currency && { currency })] })).evidence.numbers[0].result;
const percent = (written, value, excerpt = written) =>
  run('pending', reading(`It needs ${written} by Friday.`, { facts: [fact('collection_percent', value, excerpt)] })).evidence.numbers[0].result;

// --- The failure that led to these checks ---

// $15,000 was read as 10,000, which happens to be the recorded amount.
const overstated = value => reading('The founder has conditionally approved an additional $15,000, subject to receiving all ' +
  "expected customer payments by Friday. Let's prepare the creatives using our existing internal team at no additional cost.", {
  claim: 'conditional', action: 'free_internal_preparation',
  facts: [fact('increase_amount', value, 'an additional $15,000', usd),
    fact('collection_percent', 100, 'all expected customer payments'),
    fact('collection_deadline', '2027-01-01', 'by Friday')]
});

test('Regression: $15,000 misread as 10,000 is not accepted, and not blamed on the speaker', () => {
  const r = run('pending', overstated(10000));
  assert.deepEqual(
    { amount: r.claim.terms.increase_amount.result, claim: r.claim.assessment, response: r.communication.recommendation },
    { amount: 'not_confirmed', claim: 'not_confirmed', response: 'recheck_interpretation' });
  assert.deepEqual(codes(r.claim), ['number_mismatch']);
  assert.match(r.communication.reasons[0], /interpretation gives the increase amount as 10000 USD\. The message says \$15,000\./);
  assert.match(r.communication.reasons.at(-1), /Correct the interpretation or ask a person to review it before replying/);
});
test('Once $15,000 is read correctly, the real discrepancy is reported', () => {
  const r = run('pending', overstated(15000));
  assert.equal(r.claim.assessment, 'incorrect');
  assert.deepEqual(codes(r.claim), ['amount_mismatch']);
  assert.equal(r.communication.recommendation, 'correct_discrepancy');
});

// --- Amounts ---

test('Common ways of writing an amount are recognised', () => {
  for (const written of ['$10,000', '$10000', 'USD 10,000', '10,000 USD', 'US$10,000', '10,000 dollars', '$10,000.00']) {
    assert.equal(amount(written, 10000), 'agrees', written);
  }
  for (const written of ['10000', '10,000', '10,000.00']) assert.equal(amount(written, 10000, null), 'agrees', written);
});
test('A different amount is a definite mismatch', () => {
  assert.equal(amount('$15,000', 10000), 'mismatch');
  assert.equal(amount('$10,000', 1000), 'mismatch');
  assert.equal(amount('$10,000', 100000), 'mismatch');
});
test('Part of a number is never accepted, even when only that part is quoted', () => {
  assert.equal(amount('10000', 1000, null, '1000'), 'mismatch');
  assert.equal(amount('$110,000', 10000, null, '10,000'), 'mismatch');
  assert.equal(amount('$15,000', 5000, null, '5,000'), 'mismatch');
  assert.equal(amount('$10,000.50', 10000, 'USD', '$10,000'), 'mismatch');
  assert.equal(amount('$10k', 10, 'USD', '$10'), 'unverifiable');
  assert.equal(amount('$1.5 million', 1.5, 'USD', '$1.5'), 'unverifiable');
});
test('Decimal places are compared exactly', () => {
  assert.equal(amount('$10,000.50', 10000.5), 'agrees');
  assert.equal(amount('$10,000.10', 10000.1), 'agrees');
  assert.equal(amount('$1,234,567.89', 1234567.89), 'agrees');
  assert.equal(amount('$10,000.50', 10000), 'mismatch');
  assert.equal(amount('$10,000.01', 10000), 'mismatch');
  assert.equal(amount('$0.30', 0.3), 'agrees');
  assert.equal(amount('$0.30', 0.1 + 0.2), 'mismatch'); // 0.30000000000000004
});
test('An excerpt with several amounts is ambiguous, even when one of them fits', () => {
  for (const value of [10000, 15000, 12000]) assert.equal(amount('$10,000 or $15,000', value), 'ambiguous');
  for (const written of ['$5,000-$10,000', 'between $5,000 and $10,000', '$10,000 or maybe 15,000']) {
    assert.equal(amount(written, 10000), 'ambiguous', written);
  }
  // The same quote fits two places in the message, and they give different amounts.
  assert.equal(amount('$1,000 for ads and $1,000,000 for staff', 1000, 'USD', '$1,000'), 'ambiguous');
  assert.equal(amount('$1,000 for ads and $1,000,000 for staff', 1000, 'USD', '$1,000 for ads'), 'agrees');
  assert.equal(amount('$10,000, yes $10,000', 10000, 'USD', '$10,000'), 'agrees');
});
test('A form that cannot be read is never guessed at', () => {
  for (const written of ['$10k', '$10 K', '10 thousand dollars', 'ten thousand dollars', '$0.01 million', '10.000,00', '10.000', '1,00,00', '-$10,000']) {
    assert.equal(amount(written, 10000), 'unverifiable', written);
  }
  const r = run('pending', reading('The founder approved $15k if payments arrive.', { claim: 'conditional', facts: [fact('increase_amount', 10000, '$15k', usd)] }));
  assert.equal(r.claim.terms.increase_amount.result, 'not_confirmed');
  assert.equal(r.communication.recommendation, 'recheck_interpretation');
});
test('Labels that contain digits are not taken for amounts', () => {
  assert.equal(amount('$10,000 for Q1 under AD-1042', 10000), 'agrees');
});

// --- Currency ---

test('A currency that differs from the message, or is missing from it, is not accepted', () => {
  assert.equal(amount('€10,000', 10000, 'USD'), 'mismatch');
  assert.equal(amount('$10,000 CAD', 10000, 'USD', '$10,000'), 'mismatch');
  assert.equal(amount('10,000 euros', 10000, null, '10,000'), 'mismatch'); // Left out, although it matters.
  assert.equal(amount('10,000', 10000, 'USD'), 'unverifiable'); // Added by the client.
  assert.equal(amount('C$10,000', 10000, 'USD'), 'unverifiable');
  const r = run('pending', reading('The founder approved €10,000 if payments arrive.', { claim: 'conditional', facts: [fact('increase_amount', 10000, '€10,000', usd)] }));
  assert.equal(r.claim.terms.increase_currency.result, 'not_confirmed');
  assert.equal(r.communication.recommendation, 'recheck_interpretation');
});
test('An amount without any currency is compared, and the gap is pointed out', () => {
  const r = run('pending', reading('We got 10,000 if payments arrive.', { claim: 'conditional', facts: [fact('increase_amount', 10000, '10,000')] }));
  assert.equal(r.evidence.numbers[0].result, 'agrees');
  assert.equal(r.claim.terms.increase_currency.result, 'not_mentioned');
  assert.ok(r.evidence.limitations.some(note => note.includes('does not name a currency')));
});

// --- Percentages ---

test('An explicit percentage is checked in the same way', () => {
  for (const [written, value] of [['100%', 100], ['60%', 60], ['60 %', 60], ['60 percent', 60], ['60 per cent', 60], ['99.5%', 99.5]]) {
    assert.equal(percent(written, value), 'agrees', written);
  }
  assert.equal(percent('60%', 100), 'mismatch');
  assert.equal(percent('60%', 0.6), 'mismatch');
  assert.equal(percent('60 to 80%', 80), 'ambiguous');
  assert.equal(percent('sixty percent', 100), 'unverifiable');
  assert.equal(percent('100% of the $50,000', 100), 'agrees');
});
test('A misread percentage is not blamed on the speaker, but a real one is reported', () => {
  const read = value => run('pending', reading('The founder approved it if 80% of payments arrive.', { claim: 'conditional', facts: [fact('collection_percent', value, '80% of payments')] }));
  assert.deepEqual(codes(read(100).claim), ['number_mismatch']);
  assert.equal(read(100).communication.recommendation, 'recheck_interpretation');
  assert.deepEqual(codes(read(80).claim), ['incorrect_percentage']);
  assert.equal(read(80).communication.recommendation, 'correct_discrepancy');
});

// --- Words instead of numbers ---

test('"All expected payments" still means 100%, and is reported as an interpretation', () => {
  const r = run('pending', reading('60% is in. The founder approved it once all expected payments arrive.', { claim: 'conditional', facts: [fact('collection_percent', 100, 'all expected payments')] }));
  assert.equal(r.claim.terms.collection_percent.result, 'correct');
  assert.equal(r.communication.recommendation, 'remain_silent');
  assert.deepEqual(r.evidence.numbers, [{ field: 'collection_percent', value: 100, excerpt: 'all expected payments', result: 'words_only' }]);
  assert.ok(r.evidence.limitations.includes('Interpreted from words, with no number to check: collection percent 100 from "all expected payments".'));
  assert.equal(percent('all 12 payments', 100), 'words_only'); // 12 counts payments. It is not a percentage.
});
test('Words can refer to an amount only if the message gives that amount', () => {
  const spend = (message, value) => run('met', reading(message, { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', value, 'all of it', usd), fact('funded_from', 'increase', 'all of it')] }));
  const given = spend('The founder approved $10,000. Spend all of it.', 10000);
  assert.equal(given.evidence.numbers[0].result, 'words_only');
  assert.equal(given.action.assessment, 'recorded_terms_met');
  for (const message of ['The founder approved $15,000. Spend all of it.', 'The founder approved it. Spend all of it.']) {
    const r = spend(message, 10000);
    assert.equal(r.evidence.numbers[0].result, 'unverifiable');
    assert.equal(r.action.assessment, 'review_required');
  }
});

// --- Separate amounts and corrections ---

test('An advance and the increase behind it are checked separately', () => {
  const message = 'I want to pay the agency a $2,000 advance today against the proposed $10,000 increase.';
  const pay = (spend, excerpt) => run('met', reading(message, { type: 'proposal', action: 'financial_commitment', facts: [
    fact('increase_amount', 10000, 'proposed $10,000 increase', usd), fact('spend_amount', spend, excerpt, usd),
    fact('funded_from', 'increase', 'against the proposed $10,000 increase'), fact('spend_date', '2027-01-04', 'today')] }));
  const right = pay(2000, '$2,000 advance');
  assert.deepEqual(right.evidence.numbers.map(n => [n.value, n.result]), [[10000, 'agrees'], [2000, 'agrees']]);
  assert.equal(right.action.assessment, 'recorded_terms_met');
  const swapped = pay(10000, '$2,000 advance');
  assert.deepEqual(codes(swapped.action), ['number_mismatch']);
  assert.equal(swapped.action.details.amount, 'not_confirmed');
  assert.equal(swapped.claim.terms.increase_amount.result, 'correct');
  assert.deepEqual(codes(pay(2000, message).action), ['number_ambiguous']);
});
test('A corrected amount is checked, and the withdrawn one is kept but not compared', () => {
  const message = 'The founder has approved an additional $10,000. Actually, sorry, I meant $15,000.';
  const correct = facts => run('pending', reading(message, { type: 'correction', claim: 'approved', facts }));
  const r = correct([fact('increase_amount', 10000, 'additional $10,000', { ...usd, withdrawn: true }), fact('increase_amount', 15000, 'I meant $15,000', usd)]);
  assert.deepEqual(r.evidence.numbers.map(n => [n.value, n.result]), [[15000, 'agrees']]);
  assert.equal(r.interpretation.facts.length, 2);
  assert.ok(codes(r.claim).includes('amount_mismatch'));
  assert.equal(r.communication.recommendation, 'correct_discrepancy');
  assert.ok(codes(correct([fact('increase_amount', 10000, message, usd)]).claim).includes('number_ambiguous'));
});
test('A speaker who gives two amounts is asked to clarify, not sent for a recheck', () => {
  const r = run('pending', reading('It is $10,000, no, $15,000, if payments arrive.', { claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('increase_amount', 15000, '$15,000', usd)] }));
  assert.equal(r.claim.terms.increase_amount.result, 'contradictory');
  assert.equal(r.communication.recommendation, 'clarify');
});

// --- Amounts that the interpretation leaves out ---

const friday = [fact('collection_percent', 100, 'all payments'), fact('collection_deadline', '2027-01-01', 'by Friday')];
const leftOut = r => r.evidence.numbers.filter(n => n.result === 'not_interpreted').map(n => n.excerpt);

test('Regression: $15,000 left out of the interpretation is noticed, and not blamed on the speaker', () => {
  const read = facts => run('pending', reading('The founder approved $15,000 if all payments arrive by Friday.', { claim: 'conditional', facts }));
  const r = read(friday);
  assert.deepEqual(
    { amount: r.claim.terms.increase_amount.result, claim: r.claim.assessment, response: r.communication.recommendation },
    { amount: 'not_confirmed', claim: 'not_confirmed', response: 'recheck_interpretation' });
  assert.deepEqual(codes(r.claim), ['number_not_interpreted']);
  assert.deepEqual(r.evidence.numbers.at(-1), { field: 'unknown', excerpt: '$15,000', result: 'not_interpreted' });
  // Once the amount is given, the real discrepancy is reported.
  const complete = read([fact('increase_amount', 15000, '$15,000', usd), ...friday]);
  assert.deepEqual(codes(complete.claim), ['amount_mismatch']);
  assert.equal(complete.communication.recommendation, 'correct_discrepancy');
});
test('A missing amount is noticed in any form that has a currency next to its digits', () => {
  const missing = written => leftOut(run('pending', reading(`The founder approved ${written} if payments arrive.`, { claim: 'conditional' })));
  for (const written of ['$15,000', 'USD 15,000', '15,000 dollars', '€15,000', 'C$15,000', '$15k', '$1.5 million']) assert.deepEqual(missing(written), [written]);
  for (const written of ['15,000', 'fifteen thousand dollars']) assert.deepEqual(missing(written), []); // A known limit.
});
test('A $2,000 advance is noticed when only the $10,000 increase was extracted', () => {
  const increase = fact('increase_amount', 10000, 'proposed $10,000 increase', usd);
  const advance = fact('spend_amount', 2000, '$2,000 advance', usd);
  const pay = (...amounts) => run('met', reading('I want to pay the agency a $2,000 advance today against the proposed $10,000 increase.', {
    type: 'proposal', action: 'financial_commitment', facts: [...amounts,
      fact('funded_from', 'increase', 'against the proposed $10,000 increase'), fact('spend_date', '2027-01-04', 'today')] }));
  const r = pay(increase);
  assert.deepEqual(leftOut(r), ['$2,000']);
  assert.equal(r.action.assessment, 'review_required');
  assert.equal(r.communication.recommendation, 'recheck_interpretation');
  // The message does say how much, so the result must not claim that it does not.
  assert.deepEqual(codes(r.action), ['number_not_interpreted']);
  assert.ok(!r.evidence.limitations.some(note => /does not state these spending details: .*amount/.test(note)));
  assert.equal(pay(increase, advance).action.assessment, 'recorded_terms_met');
  assert.deepEqual(leftOut(pay(advance)), ['$10,000']); // Quoting it as the source of funds does not give its value.
});
test('Several amounts are accepted when every one of them is given', () => {
  const r = run('pending', reading('The founder approved $10,000. Pay the agency $2,000 and the printer $500 from it.', { claim: 'conditional', action: 'financial_commitment',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('spend_amount', 2000, '$2,000', usd), fact('spend_amount', 500, '$500', usd), fact('funded_from', 'increase', 'from it')] }));
  assert.deepEqual(r.evidence.numbers.map(n => n.result), ['agrees', 'agrees', 'agrees']);
  assert.equal(r.communication.recommendation, 'warn');
});
test('A correction needs both amounts, and marking the old one as withdrawn accounts for it', () => {
  const message = 'The founder has approved an additional $10,000. Actually, sorry, I meant $15,000.';
  const correct = facts => run('pending', reading(message, { type: 'correction', claim: 'approved', facts }));
  const before = fact('increase_amount', 10000, 'additional $10,000', { ...usd, withdrawn: true });
  const after = fact('increase_amount', 15000, 'I meant $15,000', usd);
  assert.deepEqual(leftOut(correct([before, after])), []);
  assert.equal(correct([before, after]).communication.recommendation, 'correct_discrepancy');
  for (const [facts, missing] of [[[after], '$10,000'], [[before], '$15,000'], [[{ ...before, withdrawn: false }], '$15,000'],
    [[{ ...before, excerpt: message }], '$15,000']]) { // Quoting everything does not account for everything.
    const r = correct(facts);
    assert.deepEqual(leftOut(r), [missing]);
    assert.equal(r.claim.terms.increase_amount.result, 'not_confirmed');
    assert.equal(r.communication.recommendation, 'recheck_interpretation');
  }
});
test('An amount that is repeated needs to be given only once', () => {
  const again = other => run('pending', reading(`The founder approved $10,000 if all payments arrive by Friday. ${other} is for ads.`, {
    claim: 'conditional', facts: [fact('increase_amount', 10000, 'approved $10,000', usd), ...friday] }));
  for (const other of ['That $10,000', 'USD 10,000', '10,000 dollars', '$10,000.00']) {
    assert.equal(again(other).communication.recommendation, 'remain_silent', other);
  }
  assert.deepEqual(leftOut(again('€10,000')), ['€10,000']); // The same digits, but not the same amount.
});
test('Dates, invoice numbers, counts and percentages are not taken for money', () => {
  const r = run('pending', reading('Invoice 15000 (INV-2042, PO #7731) of 28 December 2026 is 60% paid. By 12/28/2026, 12 of 15 customers had paid, so 40% is open in Q1 2027.'));
  assert.deepEqual(r.evidence.numbers, []);
  assert.equal(r.communication.recommendation, 'remain_silent');
  // A code after a date or an invoice number belongs to the amount that follows.
  const mixed = run('pending', reading('On January 4 USD 10,000 becomes available. Invoice 1042 USD 2,000 is open. We paid 4,000 USD 2 months ago.', {
    facts: [fact('increase_amount', 10000, 'USD 10,000', usd)] }));
  assert.equal(mixed.evidence.numbers[0].result, 'agrees');
  assert.deepEqual(leftOut(mixed), ['USD 2,000', '4,000 USD']);
});
test('A message without any amount of money gives the same result as before', () => {
  for (const cost of ['for free', 'for $0']) {
    const r = run('pending', reading(`The founder approved it if all payments arrive by Friday. Let's prepare it in-house ${cost}.`, {
      claim: 'conditional', action: 'free_internal_preparation', facts: friday }));
    assert.deepEqual(leftOut(r), []);
    assert.equal(r.claim.terms.increase_amount.result, 'not_mentioned');
    assert.equal(r.communication.recommendation, 'remain_silent', cost);
  }
});
test('An amount that may be unrelated history is left open, not judged', () => {
  const r = run('pending', reading('Last quarter we spent $4,000 on ads. The founder approved $10,000 if all payments arrive by Friday.', {
    claim: 'conditional', facts: [fact('increase_amount', 10000, 'approved $10,000', usd), ...friday] }));
  assert.deepEqual(r.evidence.numbers.at(-1), { field: 'unknown', excerpt: '$4,000', result: 'not_interpreted' });
  assert.equal(r.action.assessment, 'no_action'); // It is not assumed to be spending.
  assert.equal(r.communication.recommendation, 'recheck_interpretation');
  assert.deepEqual(r.communication.reasons, [
    'The message gives $4,000, but the interpretation leaves it out. This check cannot tell what it is for, or whether it matters.',
    'Correct the interpretation or ask a person to review it before replying to the speaker.']);
});

// --- Guarantees ---

test('A number in doubt never passes, never permits spending and never accuses the speaker', () => {
  const message = 'It is $15,000 if 80% arrives. Pay $12,000 from it on January 5.';
  const right = [fact('increase_amount', 15000, '$15,000', usd), fact('collection_percent', 80, '80%'), fact('spend_amount', 12000, '$12,000', usd)];
  const wrong = { increase_amount: 10000, collection_percent: 100, spend_amount: 2000 }; // Each would look fine.
  const accusations = { increase_amount: ['amount_mismatch', 'currency_mismatch'], collection_percent: ['incorrect_percentage'], spend_amount: ['exceeds_increase'] };
  const rest = [fact('funded_from', 'increase', 'from it'), fact('spend_date', '2027-01-05', 'on January 5')];
  for (const scenario of ['pending', 'stale', 'missing', 'early', 'met', 'missed', 'waived']) {
    const context = loadContext(scenario);
    for (const claim of ['none', 'approved', 'conditional', 'waiver_claimed', 'unclear']) {
      for (const action of ['none_stated', 'waiting_for_confirmation', 'free_internal_preparation', 'unspecified_preparation',
        'non_binding_quotation', 'financial_commitment', 'unknown']) {
        for (const [field, value] of Object.entries(wrong)) {
          const facts = [...right.map(f => f.field === field ? { ...f, value } : f), ...rest];
          const r = evaluate(context, reading(message, { type: 'question', claim, action, facts }));
          assert.equal(r.communication.recommendation, 'recheck_interpretation');
          assert.equal(r.communication.reasons.length, 2);
          assert.notEqual(r.action.assessment, 'recorded_terms_met');
          assert.notEqual(r.claim.assessment, 'consistent_with_record');
          if (r.claim.terms[field]) assert.equal(r.claim.terms[field].result, 'not_confirmed');
          for (const code of accusations[field]) assert.ok(![...codes(r.claim), ...codes(r.action)].includes(code), code);
        }
      }
    }
  }
});
test('Acceptable spending passes until any number is misread, including one about the claim', () => {
  const pay = (increase, spend) => run('met', reading('The founder approved $10,000. Pay $2,000 from it.', { claim: 'approved', action: 'financial_commitment',
    facts: [fact('increase_amount', increase, '$10,000', usd), fact('spend_amount', spend, '$2,000', usd), fact('funded_from', 'increase', 'from it')] })).action.assessment;
  assert.equal(pay(10000, 2000), 'recorded_terms_met');
  assert.equal(pay(10000, 200), 'review_required');
  assert.equal(pay(1000, 2000), 'review_required');
});
test('While an amount is left out, no amount is compared, no spending passes and nobody is blamed', () => {
  const increase = fact('increase_amount', 15000, '$15,000', usd);
  const spend = fact('spend_amount', 12000, '$12,000', usd);
  const rest = [fact('collection_percent', 80, '80%'), fact('funded_from', 'increase', 'from it'), fact('spend_date', '2027-01-05', 'on January 5')];
  const guesses = ['amount_mismatch', 'currency_mismatch', 'exceeds_increase', 'spend_amount_unknown'];
  for (const scenario of ['pending', 'stale', 'missing', 'early', 'met', 'missed', 'waived']) {
    const context = loadContext(scenario);
    for (const claim of inputSchema.shape.approvalClaim.options) {
      for (const action of inputSchema.shape.action.options) {
        for (const given of [[], [increase], [spend]]) {
          const r = evaluate(context, reading('It is $15,000 if 80% arrives. Pay $12,000 from it on January 5.', { type: 'question', claim, action, facts: [...given, ...rest] }));
          assert.equal(r.communication.recommendation, 'recheck_interpretation');
          assert.notEqual(r.action.assessment, 'recorded_terms_met');
          assert.notEqual(r.claim.assessment, 'consistent_with_record');
          assert.equal(r.claim.terms.increase_amount.result, 'not_confirmed');
          assert.equal(r.action.details.amount, 'not_confirmed');
          const found = [...codes(r.claim), ...codes(r.action)];
          for (const code of guesses) assert.ok(!found.includes(code), code);
          // Its purpose is unknown, so it cannot contradict the action either.
          if (!given.includes(spend)) assert.ok(!found.includes('contradictory_information'));
        }
      }
    }
  }
});
test('No team preference can silence a number in doubt', () => {
  const context = loadContext('pending');
  for (const kind of Object.keys(context.communication.responseTo)) context.communication.responseTo[kind] = 'remain_silent';
  assert.equal(evaluate(context, overstated(15000)).communication.recommendation, 'remain_silent');
  assert.equal(evaluate(context, overstated(10000)).communication.recommendation, 'recheck_interpretation');
  const { facts: [, ...others], ...input } = overstated(15000);
  assert.equal(evaluate(context, { ...input, facts: others }).communication.recommendation, 'recheck_interpretation');
});
test('Agreement about a number does not claim that it was understood', () => {
  // The number is really in the message, but it is the increase, not the spending.
  const r = run('pending', reading('Pay $2,000 from the $10,000 increase.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 10000, '$10,000 increase', usd), fact('funded_from', 'increase', 'increase')] }));
  assert.equal(r.evidence.numbers[0].result, 'agrees');
  assert.ok(r.evidence.limitations.some(note => note.includes('not that they were understood correctly or that the message is genuine')));
});
