// Compares the amounts and percentages in the interpretation with the numbers written in the message,
// and finds amounts of money that the interpretation leaves out. It checks digits and currency, nothing
// else. It cannot tell whether the words were understood or whether the message is genuine.

const CODES = 'USD|EUR|GBP|INR|CAD|AUD|NZD|SGD|HKD|JPY|CNY|CHF';
// "$" is read as USD unless another code is written next to the number.
const CURRENCY = new Map([
  ['$', 'USD'], ['us$', 'USD'], ['dollar', 'USD'], ['dollars', 'USD'], ['usdollars', 'USD'],
  ['€', 'EUR'], ['euro', 'EUR'], ['euros', 'EUR'], ['£', 'GBP'], ['pounds', 'GBP'], ['₹', 'INR'],
  ...CODES.split('|').map(code => [code.toLowerCase(), code])
]);
const MAGNITUDE = '(?:hundred|thousand|million|billion|lakh|crore)s?';

// In "January 4 $10,000" and "January 4 USD 10,000" the currency belongs to the amount after it, not to the date.
const UNIT = '%|\\p{Sc}(?!\\s?\\d)|(?:' + CODES + ')\\b(?!\\s?\\d[\\d,]{2})|' +
  '(?:per\\s?cent|(?:US\\s)?dollars?|euros?|pounds|cents?|grand|[km]|[mb]n|' + MAGNITUDE + ')\\b';

// One number as written, with the sign, currency and unit attached to it.
const NUMBER = new RegExp([
  '(?<!\\p{L}-?|\\d[.,]?)', // Never starts inside a longer number, or in a label such as Q1 or AD-1042.
  '(?<sign>[-−])?',
  '(?<code>(?:' + CODES + ')\\s?)?(?<symbol>\\p{L}{0,2}\\p{Sc}\\s?)?', // USD, $ or US$
  '(?<digits>\\.?\\d+(?:[.,]\\d+)*)', // Always the whole number, so 1000 is never found inside 10000.
  '(?<unit>\\s?(?:' + UNIT + ')|\\p{L}+)?', // %, USD or million, or letters attached to the number as in 10k
  '|(?<worded>%|\\b(?:per\\s?cent|' + MAGNITUDE + ')\\b)' // Words such as "ten thousand" cannot be read, but must not go unnoticed.
].join(''), 'giu');

// 10000, 10,000 and 10,000.50 are clear. 10.000 could mean ten or ten thousand, so it is left out.
const CLEAR = /^(?!\d{1,3}\.\d{3}$)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

// Numbers are compared as text, so nothing is rounded. "10,000.50" becomes "10000.5".
const plain = digits => digits.replaceAll(',', '').replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

function numbersIn(message) {
  return [...message.matchAll(NUMBER)].map(({ 0: text, index, groups }) => {
    const [code, symbol, unit] = [groups.code, groups.symbol, groups.unit ?? groups.worded]
      .map(part => part?.replace(/\s/g, '').toLowerCase());
    const percent = unit === '%' || unit === 'percent';
    const readable = groups.digits && !groups.sign && CLEAR.test(groups.digits) &&
      (!symbol || CURRENCY.has(symbol)) && (!unit || percent || CURRENCY.has(unit));
    return {
      text, start: index, end: index + text.length, percent,
      currency: CURRENCY.get(code) ?? CURRENCY.get(unit) ?? CURRENCY.get(symbol),
      value: readable ? plain(groups.digits) : null
    };
  });
}

// True if the excerpt covers any part of the number, wherever the excerpt occurs.
function isQuoted(message, excerpt, { start, end }) {
  const at = message.indexOf(excerpt, start - excerpt.length + 1);
  return at !== -1 && at < end;
}

// The record is in USD. If the client leaves the currency out, only a different one in the message matters.
const sameCurrency = (n, currency) => n.currency === currency || (!currency && n.currency === 'USD');

// The result is agrees, mismatch, ambiguous, unverifiable or words_only.
// A reason is added whenever the value cannot be relied on.
export function checkNumber(message, { field, value, currency, excerpt }) {
  const isPercent = field === 'collection_percent';
  const label = field.replaceAll('_', ' ');
  const given = isPercent ? `${value}%` : currency ? `${value} ${currency}` : `${value}`;

  // A percentage is never an amount of money, and money is never a percentage.
  const numbers = numbersIn(message).filter(n => isPercent ? !n.currency : !n.percent);
  let quoted = numbers.filter(n => isQuoted(message, excerpt, n));
  // "all 12 payments" states no percentage, so 12 is not compared.
  if (isPercent && !quoted.some(n => n.percent)) quoted = [];

  if (quoted.length === 0) {
    // "all payments" can mean 100%. "all of it" can mean an amount that the message gives elsewhere.
    if (isPercent || numbers.some(n => n.value === String(value) && sameCurrency(n, currency))) return { result: 'words_only' };
    return { result: 'unverifiable', reason: `The words quoted for the ${label} contain no number, and the message does not give ${given} anywhere else.` };
  }
  if (new Set(quoted.map(n => n.value)).size > 1) {
    const texts = [...new Set(quoted.map(n => n.text))];
    return { result: 'ambiguous', reason: `More than one number is quoted for the ${label}: ${texts.join(' and ')}.` };
  }
  if (quoted[0].value === null) {
    return { result: 'unverifiable', reason: `The number quoted for the ${label}, "${excerpt}", is written in a form that cannot be checked.` };
  }
  const other = quoted.find(n => n.value !== String(value) || !sameCurrency(n, currency));
  if (!other) return { result: 'agrees' };
  if (other.value === String(value) && !other.currency) {
    return { result: 'unverifiable', reason: `The interpretation gives the ${label} as ${given}. The message shows no currency next to ${other.text}.` };
  }
  return { result: 'mismatch', reason: `The interpretation gives the ${label} as ${given}. The message says ${other.text}.` };
}

// Finds amounts of money that no increase_amount or spend_amount accounts for, withdrawn ones included.
// Only digits with a currency next to them count. A bare number could be a date, a count or an invoice.
// What a missing amount is for is never guessed, so its field is unknown.
export function findMissingAmounts(message, facts) {
  const money = numbersIn(message).filter(n => (n.currency || /\p{Sc}/u.test(n.text)) && n.value !== '0');
  const texts = numbers => [...new Set(numbers.map(n => n.text))];
  const accounted = facts.filter(f => f.field.endsWith('_amount')).flatMap(({ value, currency, excerpt }) => {
    const equal = texts(money.filter(n => n.value === String(value) && sameCurrency(n, currency)));
    const quoted = texts(money.filter(n => isQuoted(message, excerpt, n)));
    // A quote with several amounts accounts only for the one that has the same value.
    return quoted.length === 1 ? [...equal, ...quoted] : equal;
  });
  return texts(money).filter(text => !accounted.includes(text)).map(text => ({
    field: 'unknown', excerpt: text, result: 'not_interpreted',
    reason: `The message gives ${text}, but the interpretation leaves it out. This check cannot tell what it is for, or whether it matters.`
  }));
}
