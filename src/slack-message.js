// Turns one evaluation into a Slack message, or says why there must not be one.
// The same evaluation always gives the same message. No AI model, clock or network is involved.
//
// Text from the client is never copied, because it could hold mentions, links or invented figures. The wording
// is fixed in this file. The figures come from the recorded decision and the Google Sheet. The only figures
// from the speaker are amounts of money that the evaluation has found in the original message.

const FOUND_IN_MESSAGE = ['agrees', 'words_only'];

// These findings rest on a date that the client worked out or left out. Nothing can check such a date.
const ABOUT_DATES = ['incorrect_deadline', 'incorrect_effective_date', 'not_yet_effective', 'before_effective_date'];

const ACTIONS = {
  waiting_for_confirmation: 'Wait for confirmation',
  free_internal_preparation: 'Prepare internally at no cost',
  unspecified_preparation: 'Start preparing',
  non_binding_quotation: 'Ask for a quotation without committing',
  unknown: 'Not clear'
};
const DETAILS = {
  increase_amount: 'size of the increase', increase_currency: 'currency of the increase',
  collection_percent: 'share of payments needed', collection_deadline: 'payment deadline', effective_date: 'start date',
  amount: 'amount to spend', currency: 'currency of the spending', date: 'spending date',
  refundable: 'answer on refunds', externalCommitment: 'answer on outside commitments', fundedFrom: 'budget that would pay'
};

// Works on text such as "60000.00", so large amounts are never rounded.
function digits(value) {
  const [whole, cents = ''] = String(value).split('.');
  return BigInt(whole).toLocaleString('en-US') + (Number(cents) > 0 ? '.' + cents.padEnd(2, '0') : '');
}
const usd = value => '$' + digits(value);
// An amount from the speaker. Its currency can be missing, or given twice.
const spoken = (value, currency) => currency === 'USD' ? usd(value) : (/^[A-Z]{3}$/.test(currency) ? currency + ' ' : '') + digits(value);

// Every date is a UTC day, like the days in the sheet.
const DAY = { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' };
const plainDay = new Intl.DateTimeFormat('en-US', DAY);
const namedDay = new Intl.DateTimeFormat('en-US', { ...DAY, weekday: 'long' });
const date = instant => plainDay.format(new Date(instant.slice(0, 10)));
const weekday = instant => namedDay.format(new Date(instant.slice(0, 10)));

function describeAction({ type, details }) {
  if (type !== 'financial_commitment') return ACTIONS[type];
  const money = typeof details.amount === 'number' ? spoken(details.amount, details.currency) : 'money';
  const from = { increase: ' from the increase', other_budget: ' from another budget' }[details.fundedFrom] ?? '';
  const notes = [];
  if (details.refundable === false) notes.push('non-refundable');
  if (details.externalCommitment === true) notes.push('outside commitment');
  return `Spend ${money}${from}` + (notes.length > 0 ? ` (${notes.join(', ')})` : '');
}

// The details for which the message seems to give more than one value.
function givenTwice({ claim, action }) {
  const spending = action.type === 'financial_commitment' ? action.details : {};
  return [
    ...Object.keys(claim.terms).filter(name => claim.terms[name].result === 'contradictory'),
    ...Object.keys(spending).filter(name => Array.isArray(spending[name]))
  ];
}
const costIsUnclear = ({ action }) => action.assessment === 'unclear_action' && action.findings.some(f => f.code === 'contradictory_information');

function describeContradictions(result) {
  const twice = givenTwice(result).map(name => DETAILS[name]);
  const sentences = [];
  if (twice.length > 0) sentences.push(`There is more than one ${twice.join(' and more than one ')}.`);
  if (costIsUnclear(result)) sentences.push('It is not clear whether this would cost money or promise anything.');
  return sentences.join(' ');
}

// The strongest finding decides the title and the next step. At least one finding of that kind must not rest on a
// date, or on a percentage that was read from words. Otherwise a misreading alone could cause the message.
function isWellFounded(result, raised) {
  const { action, evidence } = result;
  const wordedPercent = evidence.numbers.some(n => n.field === 'collection_percent' && n.result !== 'agrees');
  const uncheckable = ['collection_deadline', 'effective_date', 'date', ...(wordedPercent ? ['collection_percent'] : [])];
  const isSound = ({ code }) => {
    if (ABOUT_DATES.includes(code)) return false;
    if (code === 'incorrect_percentage') return !wordedPercent;
    if (code === 'contradictory_information') return costIsUnclear(result) || givenTwice(result).some(name => !uncheckable.includes(name));
    // This one only makes another problem with the spending more serious.
    if (code === 'hard_to_undo') return action.findings.some(f => f.code !== code && isSound(f));
    return true;
  };
  return raised.some(f => f.kind === raised[0].kind && isSound(f));
}

// One sentence for each finding that can be raised. A sentence states the record, or says what looks unclear or
// risky. None of them says what the speaker did wrong, so they are still fair if the message was misread.
function describeFindings(rules, result) {
  const { increase_amount, increase_currency } = result.claim.terms;
  const { status, effective } = result.condition;
  const increase = usd(rules.increaseUSD);
  const other = typeof increase_amount.stated === 'number' ? `, not ${spoken(increase_amount.stated, increase_currency.stated)}` : '';
  const startDate = `The recorded start date is ${weekday(rules.effectiveFrom)}.`;
  const start = effective ? startDate : 'The increase has not started yet.';
  const payments = status === 'missed'
    ? 'The increase depended on customer payments that did not all arrive by the deadline.'
    : 'The increase depends on customer payments that have not all arrived yet.';
  return {
    unverified_waiver: 'No verified waiver of the payment condition is on record.',
    amount_mismatch: `The recorded increase is ${increase}${other}.`,
    currency_mismatch: 'The recorded increase is in US dollars.',
    incorrect_percentage: `The recorded condition is ${rules.requiredPercent}% of the expected customer payments.`,
    incorrect_deadline: `The recorded payment deadline is ${weekday(rules.deadline)}.`,
    incorrect_effective_date: startDate,
    condition_omitted: payments,
    not_yet_effective: start,
    unclear_wording: 'It is not clear whether the approval is meant as final.',
    contradictory_information: describeContradictions(result),
    prep_not_allowed: 'The policy does not allow free internal preparation.',
    preparation_unspecified: 'It is not clear whether the preparation is both internal and free.',
    no_quotation_rule: 'The policy has no rule about quotations.',
    unknown_action: 'It is not clear what is being proposed.',
    other_budget: 'These records cover only the increase, not other budgets.',
    funding_unknown: 'It is not clear which budget would pay.',
    spend_amount_unknown: 'It is not clear how much would be spent.',
    spend_currency_differs: 'The increase is in US dollars, so spending in another currency cannot be compared with it.',
    exceeds_increase: `The increase covers ${increase} at most.`,
    before_effective_date: start,
    collections_not_settled: payments,
    hard_to_undo: 'This spending looks hard to undo.'
  };
}

// A title and a next step for each response. remain_silent and recheck_interpretation have none on purpose.
const describeResponses = (rules, action) => ({
  warn: [action.type === 'financial_commitment' ? 'Please hold this spending for now' : 'Please hold off for now',
    'Check with Finance before any money is spent or promised.'],
  request_authorised_confirmation: ['Please get this confirmed first',
    `Ask the ${rules.exceptionRole} to confirm it in writing, and hold off until then.`],
  correct_discrepancy: ['Please check the budget details',
    'Use the recorded details above for any further planning.'],
  clarify: ['Could you clarify a detail?',
    'Reply with the detail that is not clear, so that it can be checked.'],
  answer_question: ['What is on record about the budget increase',
    'Treat the increase as available only once the payment condition is settled and the start date is reached.']
});

// The outcome is message, silent or internal. Only a message has a payload.
export function composeSlackMessage(rules, result) {
  const { claim, action, condition, evidence } = result;
  const { recommendation, reasons } = result.communication;
  const { source, totals, receivedByCutoffPercent } = evidence.finance;
  const internal = (...why) => ({ outcome: 'internal', reasons: why });

  // A misreading is our problem, not the speaker's, so it goes no further than this. The numbers are checked
  // once more here, in case the recommendation itself is ever wrong.
  if (recommendation === 'recheck_interpretation') return internal(...reasons);
  if (evidence.numbers.some(n => !FOUND_IN_MESSAGE.includes(n.result))) return internal('A number in the interpretation is in doubt.');
  if (recommendation === 'remain_silent') return { outcome: 'silent', reasons };
  if (source.mode !== 'google_sheets') return internal('The figures come from a local fixture, not from the Google Sheet.');
  if (source.status !== 'available' || condition.status === 'unknown') return internal(condition.reasons[0]);

  if (evidence.numbers.some(n => n.result === 'words_only' && n.field !== 'collection_percent')) {
    return internal('An amount was read from words that contain no number, so nothing confirms it.');
  }

  // The evaluation has already chosen what to raise, and in which order.
  const wording = describeFindings(rules, result);
  const findings = reasons.flatMap(reason => [...claim.findings, ...action.findings].filter(f => f.reason === reason));
  const raised = findings.map(f => f.code);
  if (raised.includes('condition_omitted') && /%|per\s?cent/i.test(result.message)) {
    return internal('The message gives a percentage, but the interpretation leaves it out.');
  }
  // For a question, the question itself is the reason to answer.
  if (findings.length > 0 && recommendation !== 'answer_question' && !isWellFounded(result, findings)) {
    return internal('The response rests on a date, or on a percentage in words, that nothing has checked.');
  }
  const response = describeResponses(rules, action)[recommendation];
  const missing = raised.filter(code => !wording[code]);
  if (!response) missing.push(recommendation);
  if (missing.length > 0) return internal(`There is no Slack wording for ${missing.join(', ')}.`);

  const status = condition.verifiedException ? 'waived' : { met: 'met', pending: 'not met yet', missed: 'not met' }[condition.status];
  const points = [...new Set(raised.map(code => wording[code]))];
  // A plain question raises nothing, so it is answered with the decision itself.
  if (points.length === 0) points.push(`The ${usd(rules.increaseUSD)} increase was approved on a condition that is ${status}.`);
  const facts = [
    ['Proposed action', describeAction(action)],
    ['Budget increase', `${usd(rules.increaseUSD)} from ${weekday(rules.effectiveFrom)}`],
    ['Payment condition', `${rules.requiredPercent}% by ${weekday(rules.deadline)} (${status})`],
    ['Customer payments', `${usd(totals.receivedByDeadlineUSD)} of ${usd(totals.expectedUSD)} (${receivedByCutoffPercent}%), counted through ${date(totals.countedThrough)}`]
  ].filter(([, value]) => value);
  const notes = [
    `Sources: Google Sheet “${source.worksheet}”, read on ${date(source.retrievedAt)} at ${source.retrievedAt.slice(11, 16)} UTC. ` +
      `Decision ${rules.decision}, meeting line ${evidence.source.index}.`,
    `Demo with synthetic data. The review date, ${date(source.businessDate)}, is simulated. ` +
      'This was prepared automatically and approves nothing. If it misread something, please say so.'
  ];
  const [title, nextStep] = response;
  return { outcome: 'message', payload: layOut({ title, points, facts, nextStep, notes }) };
}

// Slack reads <...> as a mention or a link. Without `verbatim`, it would also turn a plain @here into a mention.
const escaped = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const mrkdwn = text => ({ type: 'mrkdwn', text: escaped(text), verbatim: true });

function layOut({ title, points, facts, nextStep, notes }) {
  return {
    // Screen readers and phone notifications use only this text, so it says everything that the blocks say.
    text: escaped([title, ...points, ...facts.map(([label, value]) => `${label}: ${value}`),
      'Recommended next step: ' + nextStep, ...notes].join('\n')),
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: title } },
      { type: 'section', text: mrkdwn(points.length > 1 ? points.map(point => '• ' + point).join('\n') : points[0]) },
      { type: 'section', fields: facts.map(([label, value]) => mrkdwn(`*${label}*\n${value}`)) },
      { type: 'section', text: mrkdwn('*Recommended next step*\n' + nextStep) },
      { type: 'context', elements: notes.map(mrkdwn) }
    ]
  };
}
