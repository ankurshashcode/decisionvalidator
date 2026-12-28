import { NOT_CONFIRMED, readInterpretation } from './interpretation.js';

// The client supplies an interpretation. Only the local records supply evidence.

// Every finding says what was found and why. Its kind selects a response in fixtures/communication.yaml.
// The kind not_confirmed is about the interpretation, not the speaker. It always asks for a recheck.
const finding = (kind, code, reason) => ({ kind, code, reason });
const day = instant => instant.slice(0, 10);
const show = value => typeof value === 'number' ? value.toLocaleString('en-US') : String(value);
const words = name => name.replaceAll('_', ' ');
const collectionsSettled = condition => condition.status === 'met' || condition.verifiedException !== null;

// Missing details stay unknown. Conflicting details are all shown.
function summarise(values) {
  if (values.length === 0) return 'unknown';
  return values.length === 1 ? values[0] : values;
}

function collections(rules, finance) {
  const pct = finance.receivedByCutoffPercent;
  if (pct == null || !finance.asOf) return 'unknown';
  const age = Date.parse(finance.now) - Date.parse(finance.asOf);
  if (age < 0 || age > rules.maxAgeMinutes * 60000) return 'unknown';
  if (pct >= rules.requiredPercent) return 'met';
  return Date.parse(finance.asOf) >= Date.parse(rules.deadline) ? 'missed' : 'pending';
}

function describePayments(rules, finance, status) {
  const { source, totals, receivedByCutoffPercent: percent } = finance;
  if (source.error) return `The live payment records could not be used: ${source.error.message}`;
  if (status === 'unknown') return `There is no usable finance reading from the last ${rules.maxAgeMinutes} minutes.`;
  // A sheet has no reading time of its own, so it is described by the payment dates that count.
  const counted = totals
    ? `${percent}%, or ${totals.receivedByDeadlineUSD} of ${totals.expectedUSD} USD, with payment dates through ${totals.countedThrough}`
    : `${percent}%, read at ${finance.asOf}`;
  return `Payments counted: ${counted}. Needed: ${rules.requiredPercent}% by ${rules.deadline}.`;
}

// Step 1. What do the records say about the money? The message plays no part here.
function checkCondition(rules, finance) {
  const ex = finance.exception;
  const status = collections(rules, finance);
  const waived = Boolean(ex?.verified && ex.role === rules.exceptionRole &&
    ex.decision === rules.decision && ex.scope === 'collections' &&
    ex.increaseUSD === rules.increaseUSD && Date.parse(ex.at) <= Date.parse(finance.now));
  const effective = Date.parse(finance.now) >= Date.parse(rules.effectiveFrom);

  const reasons = [
    describePayments(rules, finance, status),
    `The increase starts on ${day(rules.effectiveFrom)}. The review time is ${finance.now}.`
  ];
  if (waived) reasons.push(`Verified exception ${ex.id} waives the collection condition. It does not move the start date.`);
  return { status, effective, verifiedException: waived ? ex.id : null, reasons };
}

// Step 2. Does what the speaker says match the records? The proposed action plays no part here.
function assessClaim(rules, condition, approvalClaim, stated, doubts) {
  const findings = [...doubts];
  const terms = {};
  // `misleading` is true when leaving this term out would give the wrong impression.
  const check = (name, label, code, recorded, misleading = false) => {
    const values = stated[name];
    let result = values[0] === recorded ? 'correct' : 'incorrect';
    if (values.length > 1) result = 'contradictory';
    if (values.length === 0) result = misleading ? 'omitted' : 'not_mentioned';
    if (values.includes(NOT_CONFIRMED)) result = 'not_confirmed';
    terms[name] = { stated: summarise(values), recorded, result };
    if (result === 'incorrect') {
      findings.push(finding('incorrect', code, `The message gives the ${label} as ${show(values[0])}. The record says ${show(recorded)}.`));
    }
    if (result === 'contradictory') {
      findings.push(finding('unclear', 'contradictory_information', `The message gives more than one ${label}: ${values.map(show).join(' and ')}.`));
    }
  };
  const soundsSettled = approvalClaim === 'approved';
  const mentionsCondition = stated.collection_percent.length > 0 || stated.collection_deadline.length > 0;
  const conditionOpen = soundsSettled && !mentionsCondition && !collectionsSettled(condition);
  check('increase_amount', 'increase amount', 'amount_mismatch', rules.increaseUSD);
  check('increase_currency', 'currency of the increase', 'currency_mismatch', 'USD');
  check('collection_percent', 'required collection percentage', 'incorrect_percentage', rules.requiredPercent, conditionOpen);
  check('collection_deadline', 'collection deadline', 'incorrect_deadline', day(rules.deadline), conditionOpen);
  check('effective_date', 'start date', 'incorrect_effective_date', day(rules.effectiveFrom), soundsSettled && !condition.effective);

  if (conditionOpen) {
    findings.push(finding('incomplete', 'condition_omitted',
      `The message leaves out the condition: ${rules.requiredPercent}% of expected payments must arrive by ${day(rules.deadline)}. Current status: ${condition.status}.`));
  }
  if (terms.effective_date.result === 'omitted') {
    findings.push(finding('incomplete', 'not_yet_effective',
      `The message leaves out the start date: the increase does not start until ${day(rules.effectiveFrom)}.`));
  }
  if (approvalClaim === 'waiver_claimed' && !condition.verifiedException) {
    findings.push(finding('unverified', 'unverified_waiver', `The message reports a waiver. No verified ${rules.exceptionRole} exception is on record.`));
  }
  if (approvalClaim === 'unclear') {
    findings.push(finding('unclear', 'unclear_wording', 'It is not clear what the message says about approval.'));
  }

  // The most serious kind of finding names the assessment.
  const worst = ['not_confirmed', 'incorrect', 'unverified', 'unclear', 'incomplete'].find(kind => findings.some(f => f.kind === kind));
  const assessment = approvalClaim === 'none' ? 'no_claim' : worst ?? 'consistent_with_record';
  if (findings.length === 0) {
    findings.push(approvalClaim === 'none'
      ? finding('ok', 'no_claim', 'The message does not say that approval was given.')
      : finding('ok', 'consistent_with_record', 'Nothing the message says about the increase differs from the record.'));
  }
  return { assessment, findings, terms };
}

// These details contradict an action that is supposed to cost or promise nothing.
const CONTRADICTED_BY = {
  none_stated: ['spend_amount', 'external_commitment'],
  waiting_for_confirmation: ['external_commitment'],
  free_internal_preparation: ['spend_amount', 'external_commitment'],
  non_binding_quotation: ['external_commitment']
};

// Step 3. Is the proposed action acceptable? The claim plays no part here.
function assessAction(rules, condition, { action, facts, stated }, doubts) {
  const details = {
    amount: summarise(stated.spend_amount),
    currency: summarise(stated.spend_currency),
    date: summarise(stated.spend_date),
    refundable: summarise(stated.refundable),
    externalCommitment: summarise(stated.external_commitment),
    fundedFrom: summarise(stated.funded_from)
  };
  const result = (assessment, ...findings) => ({ type: action, assessment, findings, details });

  // Only what the client reports can contradict the action. A missing amount is not assumed to be spending.
  const conflicts = (CONTRADICTED_BY[action] ?? []).filter(name => facts.some(f => f.field === name && f.value && !f.withdrawn));
  if (conflicts.length > 0) {
    return result('unclear_action', finding('unclear', 'contradictory_information',
      `The action is read as ${words(action)}, but the message also gives: ${conflicts.map(words).join(', ')}.`));
  }
  if (action === 'none_stated') {
    return result('no_action', finding('ok', 'no_action', 'The message does not propose an action.'));
  }
  if (action === 'waiting_for_confirmation') {
    return result('waiting', finding('ok', 'waiting', 'Waiting commits no money.'));
  }
  if (action === 'free_internal_preparation') {
    return rules.allowFreeInternalPrep
      ? result('prep_permitted', finding('ok', 'prep_permitted', 'The policy allows free internal preparation.'))
      : result('review_required', finding('risk', 'prep_not_allowed', 'The policy does not allow free internal preparation.'));
  }
  if (action === 'unspecified_preparation') {
    return result('unclear_action', finding('unclear', 'preparation_unspecified', 'The message does not say that the preparation is both internal and free.'));
  }
  if (action === 'non_binding_quotation') {
    return result('no_rule_recorded', finding('no_rule', 'no_quotation_rule', 'A non-binding quotation commits no money. The policy has no rule about quotations.'));
  }
  if (action === 'unknown') {
    return result('unclear_action', finding('unclear', 'unknown_action', 'The message proposes something, but it is not clear what.'));
  }

  // Only a financial commitment is left.
  if (details.fundedFrom === 'other_budget') {
    return result('no_rule_recorded', finding('no_rule', 'other_budget', 'The speaker says another budget will pay. These records only cover the increase.'));
  }
  const problems = checkSpending(rules, condition, stated, doubts);
  return problems.length > 0
    ? result('review_required', ...problems)
    : result('recorded_terms_met', finding('ok', 'recorded_terms_met', 'The amount, date and collections fit the recorded terms.'));
}

function checkSpending(rules, condition, stated, doubts) {
  const problems = [...doubts]; // Any number in doubt, wherever it appears, stops spending from passing.
  for (const name of ['spend_amount', 'spend_currency', 'spend_date', 'refundable', 'external_commitment', 'funded_from']) {
    if (stated[name].length > 1) {
      problems.push(finding('unclear', 'contradictory_information', `The message gives more than one ${words(name)}: ${stated[name].map(show).join(' and ')}.`));
    }
  }
  // Spending is only measured against the increase when the speaker says the increase will pay.
  if (stated.funded_from.length === 0) {
    problems.push(finding('unclear', 'funding_unknown', 'The message does not say which budget will pay.'));
  }
  if (stated.funded_from.includes('increase')) {
    const start = day(rules.effectiveFrom);
    if (stated.spend_amount.length === 0) {
      problems.push(finding('unclear', 'spend_amount_unknown', 'The message does not say how much will be spent.'));
    }
    if (stated.spend_currency.some(code => code !== 'USD' && code !== NOT_CONFIRMED)) {
      problems.push(finding('unclear', 'spend_currency_differs', 'The increase is in USD. The spending is in another currency, so the amounts cannot be compared.'));
    }
    if (stated.spend_amount.some(value => value !== NOT_CONFIRMED && value > rules.increaseUSD)) {
      problems.push(finding('risk', 'exceeds_increase', `The spending is more than the recorded increase of ${show(rules.increaseUSD)} USD.`));
    }
    if (stated.spend_date.some(value => value < start)) {
      problems.push(finding('risk', 'before_effective_date', `The spending is planned before the increase starts on ${start}.`));
    }
    if (stated.spend_date.length === 0 && !condition.effective) {
      problems.push(finding('risk', 'before_effective_date', `No spending date is given, and the increase does not start until ${start}.`));
    }
    if (!collectionsSettled(condition)) {
      problems.push(finding('risk', 'collections_not_settled', `Collection status: ${condition.status}. No verified waiver is on record.`));
    }
  }
  // Something is unresolved, so spending that cannot be undone deserves a stronger response.
  const permanent = [];
  if (stated.refundable.includes(false)) permanent.push('non-refundable');
  if (stated.external_commitment.includes(true)) permanent.push('a commitment to someone outside the company');
  if (problems.length > 0 && permanent.length > 0) {
    problems.push(finding('risk', 'hard_to_undo', `The spending is described as ${permanent.join(' and ')}.`));
  }
  return problems;
}

// Step 4. What can this check not tell us?
function listLimitations(source, finance, reading, condition, action) {
  const { messageType, approvalClaim, stated, numbers } = reading;
  const notes = [
    'The client supplied the message and its interpretation. Matching words and numbers show what that message contains, not that they were understood correctly or that the message is genuine.',
    `Only the decision on line ${source.index} and one finance snapshot were checked. A decision recorded elsewhere would not be seen.`
  ];
  if (finance.source.status === 'available') {
    notes.push(`The payments were read from a Google Sheet at ${finance.source.retrievedAt}. The sheet does not say when its records were last updated, so they may be out of date. The review time is simulated.`);
  }
  const worded = numbers.filter(n => n.result === 'words_only').map(n => `${words(n.field)} ${n.value} from "${n.excerpt}"`);
  if (worded.length > 0) notes.push(`Interpreted from words, with no number to check: ${worded.join(', ')}.`);
  if (condition.status === 'unknown') notes.push('Collections cannot be confirmed without a recent finance reading.');
  if (approvalClaim === 'waiver_claimed' && !condition.verifiedException) {
    notes.push('A missing exception record does not prove that no waiver was given.');
  }
  if (approvalClaim === 'conditional' && stated.collection_percent.length === 0 && stated.collection_deadline.length === 0) {
    notes.push('The message calls the approval conditional but gives no collection terms to compare.');
  }
  if (approvalClaim !== 'none' && ['question', 'proposal'].includes(messageType)) {
    notes.push(`This ${messageType} was also read as claiming approval. Check that the speaker really said so.`);
  }
  if (stated.increase_amount.length > 0 && stated.increase_currency.length === 0) {
    notes.push('The message does not name a currency for the increase.');
  }
  if ([...stated.collection_deadline, ...stated.effective_date, ...stated.spend_date].length > 0) {
    notes.push('The client worked out the calendar dates. They were compared by day, without times or time zones.');
  }
  if (action.type === 'financial_commitment') {
    const missing = Object.keys(action.details).filter(name => action.details[name] === 'unknown');
    if (missing.length > 0) notes.push(`The message does not state these spending details: ${missing.join(', ')}.`);
  }
  if (stated.funded_from.includes('increase')) notes.push('Earlier spending from the increase is not tracked here.');
  return notes;
}

// Step 5. Which response do the team preferences suggest? The strongest one wins.
// A number in doubt comes before all of them. Nobody should be corrected because the interpretation is wrong or incomplete.
function recommend({ strongestFirst, responseTo }, findings) {
  const doubts = findings.filter(f => f.kind === 'not_confirmed');
  if (doubts.length > 0) {
    return { recommendation: 'recheck_interpretation', reasons: [...new Set(doubts.map(f => f.reason)),
      'Correct the interpretation or ask a person to review it before replying to the speaker.'] };
  }
  const strength = f => strongestFirst.indexOf(responseTo[f.kind]);
  const ordered = [...findings].sort((a, b) => strength(a) - strength(b));
  const recommendation = responseTo[ordered[0].kind];
  const toRaise = ordered.filter(f => responseTo[f.kind] !== 'remain_silent');
  return { recommendation, reasons: (toRaise.length > 0 ? toRaise : ordered).map(f => f.reason) };
}

export function evaluate({ rules, finance, source, communication }, input) {
  const reading = readInterpretation(input);
  if (reading.sourceLine !== rules.sourceLine) throw Error('Cite the configured decision line.');

  const condition = checkCondition(rules, finance);
  const doubtsAbout = (...fields) => reading.numbers.filter(n => n.reason && fields.includes(n.field))
    .map(n => finding('not_confirmed', 'number_' + n.result, n.reason));
  const claimDoubts = doubtsAbout('increase_amount', 'collection_percent', 'unknown');
  const doubts = [...claimDoubts, ...doubtsAbout('spend_amount')];
  const claim = assessClaim(rules, condition, reading.approvalClaim, reading.stated, claimDoubts);
  const action = assessAction(rules, condition, reading, doubts);
  const findings = [...doubts, ...claim.findings, ...action.findings];
  if (reading.messageType === 'question') {
    findings.push(finding('question', 'question_asked', `The speaker asked a question. Line ${source.index} holds the recorded decision.`));
  }

  const { message, messageType, approvalClaim, facts } = reading;
  return {
    decision: rules.decision, policyVersion: rules.version,
    message, interpretation: { messageType, approvalClaim, action: reading.action, facts },
    claim, action, condition,
    evidence: {
      source,
      numbers: reading.numbers.map(({ reason, ...number }) => number),
      finance: { source: finance.source, receivedByCutoffPercent: finance.receivedByCutoffPercent ?? null, ...(finance.totals && { totals: finance.totals }) },
      limitations: listLimitations(source, finance, reading, condition, action)
    },
    communication: recommend(communication, findings),
    advisory: 'No spending authority granted. No action taken. No message sent.'
  };
}
