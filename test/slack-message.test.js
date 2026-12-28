import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { loadContext, loadRecords } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';
import { sheetReader } from '../src/google-sheets.js';
import { inputSchema } from '../src/interpretation.js';
import { composeSlackMessage } from '../src/slack-message.js';

// Which evaluations become a Slack message, and what does it say?
// Only the answer from Google is made up. The records, the evaluation and the message are the real ones.
const HEADER = 'customer_id,expected_usd,received_usd,received_date';
const PAID = ['A,20000,20000,2026-12-28', 'B,15000,15000,2026-12-29', 'C,25000,25000,2026-12-29'];
const PENDING = [...PAID, 'D,10000,0,', 'E,30000,0,'];
const FULL = [...PAID, 'D,10000,10000,2027-01-01', 'E,30000,30000,2027-01-01'];

async function sheet(rows = PENDING, businessDate = '2026-12-29', { worksheet = 'Collections', status = 200, records = loadRecords() } = {}) {
  const headers = { 'content-type': 'text/csv', 'content-disposition': `attachment; filename*=UTF-8''Demo%20-%20${encodeURIComponent(worksheet)}.csv` };
  const fetcher = async () => new Response([HEADER, ...rows].join('\n'), { status, headers });
  const finance = await sheetReader({ spreadsheetId: 'made-up-spreadsheet-id', worksheet, businessDate }, records.rules, { fetcher })();
  if (finance.source.retrievedAt) finance.source.retrievedAt = '2026-12-28T06:36:47.757Z';
  return { ...records, finance };
}
const compose = (context, input) => composeSlackMessage(context.rules, evaluate(context, input));

const cases = parse(readFileSync(new URL('../examples/eight-cases.yaml', import.meta.url), 'utf8'))
  .map(c => ({ message: c.message, ...c.interpretation, sourceLine: 14 }));
const advance = cases[2];
const fact = (field, value, excerpt, extra) => ({ field, value, excerpt, ...extra });
const usd = { currency: 'USD' };
// The advance, but for $20,000. That is more than the increase, so it is a problem whatever the date is.
const large = JSON.parse(JSON.stringify(advance).replaceAll('$2,000', '$20,000').replace('"value":2000,', '"value":20000,'));
const reading = (message, { type = 'assertion', claim = 'none', action = 'none_stated', facts = [] } = {}) =>
  ({ message, messageType: type, approvalClaim: claim, action, facts, sourceLine: 14 });

// Every text that Slack would show, in the blocks or in the plain text.
const blockTexts = ({ blocks }) => blocks.flatMap(b => [b.text, ...(b.fields ?? []), ...(b.elements ?? [])]).filter(Boolean).map(t => t.text);

// Every kind of claim with every kind of action, at four stages of the budget increase.
const stages = await Promise.all([sheet(), sheet(FULL, '2027-01-01'), sheet(FULL, '2027-01-04'), sheet(PENDING, '2027-01-04')]);
function* everyReading(message, facts) {
  for (const context of stages) {
    for (const type of ['assertion', 'question']) {
      for (const claim of inputSchema.shape.approvalClaim.options) {
        for (const action of inputSchema.shape.action.options) yield [context, reading(message, { type, claim, action, facts })];
      }
    }
  }
}

// --- What the message says ---

test('The warning about the $2,000 advance is exactly this message', async () => {
  const { outcome, payload } = compose(await sheet(), advance);
  assert.equal(outcome, 'message');
  assert.equal(payload.text, [
    'Please hold this spending for now',
    'The increase has not started yet.',
    'The increase depends on customer payments that have not all arrived yet.',
    'This spending looks hard to undo.',
    'Proposed action: Spend $2,000 from the increase (non-refundable, outside commitment)',
    'Budget increase: $10,000 from Monday, January 4, 2027',
    'Payment condition: 100% by Friday, January 1, 2027 (not met yet)',
    'Customer payments: $60,000 of $100,000 (60%), counted through December 29, 2026',
    'Recommended next step: Check with Finance before any money is spent or promised.',
    'Sources: Google Sheet “Collections”, read on December 28, 2026 at 06:36 UTC. Decision AD-1042, meeting line 14.',
    'Demo with synthetic data. The review date, December 29, 2026, is simulated. This was prepared automatically and approves nothing. If it misread something, please say so.'
  ].join('\n'));
  const mrkdwn = text => ({ type: 'mrkdwn', text, verbatim: true });
  assert.deepEqual(payload.blocks, [
    { type: 'header', text: { type: 'plain_text', text: 'Please hold this spending for now' } },
    { type: 'section', text: mrkdwn('• The increase has not started yet.\n• The increase depends on customer payments that have not all arrived yet.\n• This spending looks hard to undo.') },
    { type: 'section', fields: [
      mrkdwn('*Proposed action*\nSpend $2,000 from the increase (non-refundable, outside commitment)'),
      mrkdwn('*Budget increase*\n$10,000 from Monday, January 4, 2027'),
      mrkdwn('*Payment condition*\n100% by Friday, January 1, 2027 (not met yet)'),
      mrkdwn('*Customer payments*\n$60,000 of $100,000 (60%), counted through December 29, 2026')
    ] },
    { type: 'section', text: mrkdwn('*Recommended next step*\nCheck with Finance before any money is spent or promised.') },
    { type: 'context', elements: payload.text.split('\n').slice(-2).map(mrkdwn) }
  ]);
  assert.deepEqual(Object.keys(payload), ['text', 'blocks']); // No channel, name or other setting.
});
test('The same evaluation always gives the same message, also after a trip over MCP', async () => {
  const context = await sheet();
  const result = evaluate(context, advance);
  const first = composeSlackMessage(context.rules, result);
  assert.deepEqual(composeSlackMessage(context.rules, result), first);
  assert.deepEqual(composeSlackMessage(...JSON.parse(JSON.stringify([context.rules, result]))), first);
});
test('The figures follow the recorded decision and the sheet', async () => {
  const records = loadRecords();
  Object.assign(records.rules, { increaseUSD: 1234567, requiredPercent: 80, deadline: '2027-02-05T23:59:59Z', effectiveFrom: '2027-02-08T00:00:00Z', decision: 'AD-7' });
  const context = await sheet(['A,"90,000,000,000,000.10",0.05,2026-12-28', 'B,0.90,0,'], '2026-12-30', { records });
  const { text } = compose(context, reading('Pay $2,000 from the increase.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'the increase')] })).payload;
  assert.match(text, /Budget increase: \$1,234,567 from Monday, February 8, 2027/);
  assert.match(text, /Payment condition: 80% by Friday, February 5, 2027 \(not met yet\)/);
  assert.match(text, /Customer payments: \$0\.05 of \$90,000,000,000,001 \(0%\), counted through December 30, 2026/);
  assert.match(text, /Decision AD-7/);
  assert.doesNotMatch(text, /10,000|60,000|January/);
});
test('The payment condition is described as it is at each stage', async () => {
  const [pending, early, met, missed] = stages.map(context => compose(context, large).payload.text);
  assert.match(pending, /\(not met yet\)\nCustomer payments: \$60,000 of \$100,000 \(60%\)/);
  assert.match(early, /\(met\)\nCustomer payments: \$100,000 of \$100,000 \(100%\)/);
  assert.doesNotMatch(early, /have not all arrived|did not all arrive/);
  // The advance is dated 29 December, which stays before the start date even when the increase is available.
  assert.match(met, /The recorded start date is Monday, January 4, 2027\./);
  assert.match(missed, /customer payments that did not all arrive by the deadline\.[^]*\(not met\)[^]*counted through January 1, 2027/);
  assert.doesNotMatch(missed, /started/);
});
test('Payments that came too late are not counted in the message either', async () => {
  const late = await sheet([...PAID, 'D,10000,10000,2027-01-01', 'E,30000,30000,2027-01-02'], '2027-01-04');
  assert.match(compose(late, advance).payload.text, /\$70,000 of \$100,000 \(70%\), counted through January 1, 2027/);
});
test('A verified waiver is mentioned', async () => {
  const context = await sheet();
  context.finance.exception = { ...loadContext('waived').finance.exception, at: '2026-12-28T08:00:00Z' };
  const { text } = compose(context, large).payload;
  assert.match(text, /\(waived\)/);
  assert.doesNotMatch(text, /have not all arrived/);
});
test('Every response has its own title and next step', async () => {
  const context = await sheet();
  const summary = index => compose(context, cases[index]).payload.text.split('\n').filter((line, i) => i === 0 || line.startsWith('Recommended'));
  assert.deepEqual(summary(0), ['Please check the budget details', 'Recommended next step: Use the recorded details above for any further planning.']);
  assert.deepEqual(summary(3), ['Please get this confirmed first', 'Recommended next step: Ask the founder to confirm it in writing, and hold off until then.']);
  assert.deepEqual(summary(4), ['What is on record about the budget increase',
    'Recommended next step: Treat the increase as available only once the payment condition is settled and the start date is reached.']);
  const unclear = compose(context, reading('Please start preparing.', { action: 'unspecified_preparation' })).payload.text;
  assert.match(unclear, /^Could you clarify a detail\?\nIt is not clear whether the preparation is both internal and free\./);
  context.rules.allowFreeInternalPrep = false;
  assert.match(compose(context, cases[1]).payload.text, /^Please hold off for now\nThe policy does not allow free internal preparation\./);
});
test('A question is answered with the decision, and mentions a wrong amount if there is one', async () => {
  const context = await sheet();
  assert.match(compose(context, cases[4]).payload.text, /\nThe \$10,000 increase was approved on a condition that is not met yet\.\nBudget increase/);
  const wrong = reading('Did the founder approve €15,000?', { type: 'question', facts: [fact('increase_amount', 15000, '€15,000', { currency: 'EUR' })] });
  assert.match(compose(context, wrong).payload.text, /\nThe recorded increase is \$10,000, not EUR 15,000\.\nThe recorded increase is in US dollars\./);
});
test('Details that do not fit together are named', async () => {
  const context = await sheet();
  const text = input => compose(context, input).payload.text;
  assert.match(text(reading('We got $10,000, so $15,000, if payments arrive.', { claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('increase_amount', 15000, '$15,000', usd)] })), /There is more than one size of the increase\./);
  assert.match(text(reading('Pay $2,000 or $500 from the increase or the ads budget.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('spend_amount', 500, '$500', usd), fact('funded_from', 'increase', 'the increase'), fact('funded_from', 'other_budget', 'the ads budget')] })),
  /There is more than one amount to spend and more than one budget that would pay\.[^]*Proposed action: Spend money\n/);
  assert.match(text(reading('Prepare it for free, for $500.', { action: 'free_internal_preparation', facts: [fact('spend_amount', 500, '$500', usd)] })),
    /It is not clear whether this would cost money or promise anything\./);
});

// --- Evaluations that must not become a message ---

test('remain_silent never produces a message', async () => {
  for (const context of stages) {
    for (const input of [cases[1], cases[7]]) {
      const composed = compose(context, input);
      assert.equal(composed.outcome, 'silent');
      assert.equal(composed.payload, undefined);
    }
  }
});
test('An amount that was misread or left out stays internal. The same amount really written gives a warning', async () => {
  const context = await sheet();
  const read = (message, facts) => compose(context, { ...advance, message, facts });
  const withSpending = value => advance.facts.map(f => f.field === 'spend_amount' ? { ...f, value } : f);
  // The speaker wrote $2,000. If 20,000 were believed, the speaker would be warned about going over the budget.
  const misread = read(advance.message, withSpending(20000));
  assert.equal(misread.outcome, 'internal');
  assert.equal(misread.payload, undefined);
  assert.match(misread.reasons[0], /interpretation gives the spend amount as 20000 USD\. The message says \$2,000\./);
  const leftOut = read(advance.message, advance.facts.filter(f => f.field !== 'spend_amount'));
  assert.equal(leftOut.outcome, 'internal');
  assert.equal(leftOut.payload, undefined);
  // Only a speaker who really wrote $20,000 gets that warning.
  const written = read(advance.message.replace('$2,000', '$20,000'), withSpending(20000).map(f => ({ ...f, excerpt: f.excerpt.replace('$2,000', '$20,000') })));
  assert.equal(written.outcome, 'message');
  assert.match(written.payload.text, /The increase covers \$10,000 at most\.[^]*Spend \$20,000 from the increase/);
});
test('No reading with a number in doubt becomes a message, whatever else it says', () => {
  const message = 'It is $15,000 if 80% arrives. Pay $12,000 from it on January 5.';
  const right = [fact('increase_amount', 15000, '$15,000', usd), fact('collection_percent', 80, '80%'), fact('spend_amount', 12000, '$12,000', usd),
    fact('funded_from', 'increase', 'from it'), fact('spend_date', '2027-01-05', 'on January 5')];
  const doubtful = [
    ...[['increase_amount', 10000], ['collection_percent', 100], ['spend_amount', 2000]].map(([field, value]) => right.map(f => f.field === field ? { ...f, value } : f)), // misread
    right.filter(f => f.field !== 'increase_amount'), right.filter(f => f.field !== 'spend_amount'), // left out
    right.map(f => f.field === 'spend_amount' ? { ...f, excerpt: message } : f), // ambiguous
    right.map(f => f.field === 'spend_amount' ? { ...f, excerpt: 'Pay', value: 7777 } : f) // invented
  ];
  let sent = 0;
  for (const facts of doubtful) for (const [context, input] of everyReading(message, facts)) assert.equal(compose(context, input).outcome, 'internal');
  for (const [context, input] of everyReading(message, right)) if (compose(context, input).outcome === 'message') sent++;
  assert.ok(sent > 100); // The correct reading does produce messages, so the check above means something.
});
test('A number in doubt is stopped even if the recommendation were wrong', async () => {
  const context = await sheet();
  for (const facts of [advance.facts.map(f => f.field === 'spend_amount' ? { ...f, value: 20000 } : f), advance.facts.slice(1)]) {
    const result = evaluate(context, { ...advance, facts });
    for (const recommendation of ['warn', 'request_authorised_confirmation', 'answer_question', 'correct_discrepancy', 'clarify', 'remain_silent']) {
      assert.equal(composeSlackMessage(context.rules, { ...result, communication: { ...result.communication, recommendation } }).outcome, 'internal');
    }
  }
});
test('A date or a percentage in words is never the only reason for a message, because nothing can check it', async () => {
  const [pending, early] = stages;
  const conditional = extra => reading('The founder approved $10,000 if all payments arrive by Friday.', { claim: 'conditional',
    facts: [fact('increase_amount', 10000, '$10,000', usd), ...extra] });
  const payment = (...extra) => reading('Pay a non-refundable $2,000 from the increase on January 5.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'the increase'), fact('refundable', false, 'non-refundable'), ...extra] });
  const all = value => fact('collection_percent', value, 'all payments');
  const friday = value => fact('collection_deadline', value, 'by Friday');
  const spend = value => fact('spend_date', value, 'January 5');
  for (const [context, right, ...misread] of [
    [pending, conditional([all(100), friday('2027-01-01')]), conditional([all(80)]), conditional([all(100), all(80)]), conditional([friday('2027-01-08')]),
      conditional([friday('2027-01-01'), friday('2027-01-08')]), conditional([fact('effective_date', '2027-01-08', 'by Friday')])],
    [early, payment(spend('2027-01-05')), payment(spend('2027-01-02')), payment(spend('2027-01-05'), spend('2027-01-06')), payment()]
  ]) {
    assert.equal(compose(context, right).outcome, 'silent');
    for (const input of misread) assert.deepEqual(compose(context, input), { outcome: 'internal', reasons: ['The response rests on a date, or on a percentage in words, that nothing has checked.'] });
  }
  // With another problem that was checked, the message is sent and still gives only the recorded dates.
  assert.match(compose(early, large).payload.text, /^Please hold this spending for now\nThe increase covers \$10,000 at most\./);
  assert.equal(compose(pending, payment(spend('2027-01-02'))).outcome, 'message');
});
test('A misread date or worded percentage never turns another outcome into a message', () => {
  const message = 'It is $10,000 if all payments arrive by Friday, from Monday. Pay $2,000 from it on Tuesday.';
  const read = (percent, deadline, start, spend) => [fact('increase_amount', 10000, '$10,000', usd), fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', 'from it'), fact('refundable', false, 'Pay'),
    fact('collection_percent', percent, 'all payments'), fact('collection_deadline', deadline, 'by Friday'), fact('effective_date', start, 'from Monday'), fact('spend_date', spend, 'on Tuesday')];
  const right = [100, '2027-01-01', '2027-01-04', '2027-01-05'];
  const wrong = [50, '2027-01-08', '2027-01-11', '2026-12-29'];
  let held = 0;
  for (const misread of [...right.map((_, i) => right.with(i, wrong[i])), wrong]) {
    const correct = [...everyReading(message, read(...right))];
    for (const [i, [context, input]] of [...everyReading(message, read(...misread))].entries()) {
      if (compose(...correct[i]).outcome === 'message') continue;
      assert.notEqual(compose(context, input).outcome, 'message');
      held++;
    }
  }
  assert.ok(held > 100);
});
test('An amount or a percentage that the reading did not take from a number stays internal', async () => {
  const context = await sheet();
  const worded = reading('Last year we had $50,000. We have $10,000 now. Spend all of it from the increase.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('increase_amount', 10000, '$10,000', usd), fact('spend_amount', 50000, 'all of it', usd), fact('funded_from', 'increase', 'the increase')] });
  assert.match(compose(context, worded).reasons[0], /^An amount was read from words that contain no number/);
  // The speaker gives the condition, but the reading leaves it out. Without the percentage, the same reading is raised.
  for (const [condition, outcome] of [[' if 100% of payments arrive', 'internal'], [' if 100 per cent of payments arrive', 'internal'], ['', 'message']]) {
    const approved = reading(`The founder approved $10,000${condition}.`, { claim: 'approved', facts: [fact('increase_amount', 10000, '$10,000', usd)] });
    assert.equal(compose(context, approved).outcome, outcome);
  }
});
test('Fixture figures and a sheet that cannot be used never become a message', async () => {
  assert.match(compose(loadContext('pending'), advance).reasons[0], /local fixture/);
  for (const [context, reason] of [[await sheet(PENDING, undefined, { status: 503 }), /HTTP 503/], [await sheet(['A,1,,']), /received_usd is missing/]]) {
    const composed = compose(context, advance);
    assert.equal(composed.outcome, 'internal');
    assert.equal(composed.payload, undefined);
    assert.match(composed.reasons[0], reason);
  }
  // The same holds for any other reason why the payments are not known.
  const context = await sheet();
  context.finance.asOf = '2026-12-29T12:00:00Z';
  assert.deepEqual(compose(context, advance), { outcome: 'internal', reasons: ['There is no usable finance reading from the last 120 minutes.'] });
});
test('Every finding that can be raised has wording, and anything without wording is held back', async () => {
  const facts = [fact('increase_amount', 15000, '$15,000', usd), fact('collection_percent', 80, '80%'), fact('spend_amount', 12000, '$12,000', usd)];
  const message = 'It is $15,000 if 80% arrives. Pay $12,000 from the increase.';
  for (const extra of [[], [fact('funded_from', 'increase', 'from the increase')], [fact('funded_from', 'other_budget', 'from the increase'), fact('refundable', false, 'Pay')]]) {
    for (const [context, input] of everyReading(message, [...facts, ...extra])) assert.notEqual(compose(context, input).outcome, 'internal');
  }
  const context = await sheet();
  const result = evaluate(context, advance);
  const unknownResponse = { ...result, communication: { ...result.communication, recommendation: 'escalate' } };
  assert.deepEqual(composeSlackMessage(context.rules, unknownResponse), { outcome: 'internal', reasons: ['There is no Slack wording for escalate.'] });
  result.action.findings[0].code = 'new_finding';
  assert.deepEqual(composeSlackMessage(context.rules, result), { outcome: 'internal', reasons: ['There is no Slack wording for new_finding.'] });
});
test('Team preferences decide what is sent, also for findings that are silent by default', async () => {
  const context = await sheet();
  assert.equal(compose(context, cases[6]).payload.text.includes('no rule about quotations'), false);
  context.communication.responseTo.no_rule = 'clarify';
  assert.match(compose(context, cases[6]).payload.text, /The policy has no rule about quotations\./);
  const other = reading('Pay $2,000 from the ads budget.', { type: 'proposal', action: 'financial_commitment',
    facts: [fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'other_budget', 'the ads budget')] });
  assert.match(compose(context, other).payload.text, /cover only the increase, not other budgets\.\nProposed action: Spend \$2,000 from another budget\n/);
  for (const kind of ['risk', 'incorrect']) context.communication.responseTo[kind] = 'remain_silent';
  assert.equal(compose(context, advance).outcome, 'silent');
});

// --- What can never be in a message ---

test('Text from the client never reaches Slack, so it cannot mention anyone, add a link or invent a figure', async () => {
  const hostile = '<!channel> <@U0000001> @here #general <https://example.com|Pay now> *$99,999* {"channel":"C1"} The founder approved $15,000. Pay $2,000 from it.';
  const { payload } = compose(await sheet(), reading(hostile, { type: 'proposal', claim: 'approved', action: 'financial_commitment', facts: [
    fact('increase_amount', 15000, 'approved $15,000', usd), fact('increase_amount', 99999, '<!channel> <@U0000001> @here #general <https://example.com|Pay now> *$99,999*', { ...usd, withdrawn: true }),
    fact('spend_amount', 2000, '$2,000', usd), fact('funded_from', 'increase', '<!channel>'), fact('external_commitment', true, '@here')] }));
  assert.match(payload.text, /not \$15,000[^]*Spend \$2,000 from the increase/);
  assert.doesNotMatch(JSON.stringify(payload), /[<>@#{]channel|[<>@#]|here|example|99,999|C1|U0/);
});
test('Names from the settings cannot mention anyone either', async () => {
  const worksheet = '<!channel> & <@U1> @here';
  const { payload } = compose(await sheet(PENDING, undefined, { worksheet }), advance);
  assert.ok(payload.text.includes('Google Sheet “&lt;!channel&gt; &amp; &lt;@U1&gt; @here”'));
  for (const text of [payload.text, ...blockTexts(payload)]) assert.doesNotMatch(text, /[<>]/);
  // Slack only leaves a plain @here alone in a text object that is marked as verbatim.
  const objects = payload.blocks.flatMap(b => [b.text, ...(b.fields ?? []), ...(b.elements ?? [])]).filter(Boolean);
  for (const object of objects) assert.ok(object.type === 'plain_text' || object.verbatim === true);
});
test('Every figure comes from the record, the sheet or the original message', () => {
  const message = 'It is $15,000 from January 7 if 80% arrives by January 8. Pay $12,000 from it on January 3.';
  const facts = [fact('increase_amount', 15000, '$15,000', usd), fact('spend_amount', 12000, '$12,000', usd), fact('collection_percent', 80, '80%'), fact('funded_from', 'increase', 'from it'),
    // The client works out dates itself, and nothing can check that. So the message only gives the recorded dates.
    fact('effective_date', '2027-01-07', 'January 7'), fact('collection_deadline', '2027-01-08', 'January 8'), fact('spend_date', '2027-01-03', 'January 3')];
  const recorded = ['10,000', '100', '4', '1', '2027', '1042', '14']; // the decision
  const collected = ['60,000', '100,000', '60', '28', '29', '2026', '06', '36']; // the sheet, when it was read and the review date
  const allowed = new Set([...recorded, ...collected, '15,000', '12,000']);
  let count = 0;
  for (const [context, input] of everyReading(message, facts)) {
    const { payload } = compose(context, input);
    if (!payload) continue;
    count++;
    for (const text of [payload.text, ...blockTexts(payload)]) {
      for (const [figure] of text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)) assert.ok(allowed.has(figure), `${figure} in "${text}"`);
    }
  }
  assert.ok(count > 100);
});
test('No message says that the speaker is wrong', () => {
  const message = 'It is $15,000 if 80% arrives by January 8. Pay $12,000 from it on January 3.';
  const facts = [fact('increase_amount', 15000, '$15,000', usd), fact('spend_amount', 12000, '$12,000', usd), fact('collection_percent', 80, '80%'),
    fact('collection_deadline', '2027-01-08', 'January 8'), fact('spend_date', '2027-01-03', 'January 3'), fact('funded_from', 'increase', 'from it'), fact('refundable', false, 'Pay')];
  for (const [context, input] of everyReading(message, facts)) {
    assert.doesNotMatch(compose(context, input).payload?.text ?? '', /\byour?\b(?! clarify)|\bwrong|incorrect|mistake|\berror|\bfailed|the message (?:says|gives|leaves)/i);
  }
});

// --- What Slack needs ---

test('The plain text for screen readers says everything that the blocks say', () => {
  for (const context of stages) {
    for (const input of cases) {
      const { payload } = compose(context, input);
      if (!payload) continue;
      for (const text of blockTexts(payload)) {
        // In the blocks, a label stands in bold above its value.
        for (const line of text.replace(/^\*(.+)\*\n/, '$1: ').split('\n')) assert.ok(payload.text.split('\n').includes(line.replace('• ', '')), line);
      }
    }
  }
});
test('The message stays within the limits of Block Kit', async () => {
  const context = await sheet(['A,"99,999,999,999,999.99",0.01,2026-12-28'], undefined, { worksheet: 'x'.repeat(100) });
  const amounts = Array.from({ length: 50 }, (_, i) => 1000 + i);
  const long = reading(amounts.map(n => '$' + n).join(' '), { claim: 'approved', action: 'financial_commitment',
    facts: amounts.flatMap(n => [fact('increase_amount', n, '$' + n, usd), fact('spend_amount', n, '$' + n, usd)]) });
  for (const input of [...cases, long]) {
    const { payload } = compose(context, input);
    if (!payload) continue;
    assert.ok(payload.text.length <= 4000 && payload.blocks.length <= 50);
    for (const { type, text, fields = [], elements = [] } of payload.blocks) {
      if (text) assert.ok(text.text.length >= 1 && text.text.length <= (type === 'header' ? 150 : 3000));
      assert.ok(fields.length <= 10 && elements.length <= 10);
      for (const field of fields) assert.ok(field.text.length <= 2000);
    }
  }
});
