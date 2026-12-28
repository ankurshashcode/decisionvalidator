import { parse } from 'csv-parse/sync';
import { z } from 'zod';

// Turns the text of the Collections worksheet into customer records, and the records into totals.
// Nothing here uses the network. If anything is missing or unclear, there are no totals at all.

const COLUMNS = ['customer_id', 'expected_usd', 'received_usd', 'received_date'];
// 20000, 20,000, $20,000 and 20000.50 are clear. Anything else needs a person.
const AMOUNT = /^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;
const NEGATIVE = /^(?:[-−]\s?\$?|\$\s?[-−]|\(\$?)\d/;

export class DataError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Money is held as a whole number of cents, so nothing is rounded.
function toCents(text) {
  const [dollars, cents = ''] = text.replace(/[$,]/g, '').split('.');
  return BigInt(dollars) * 100n + BigInt(cents.padEnd(2, '0'));
}
const toUSD = cents => `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;

export function readRecords(csv) {
  let rows;
  try {
    rows = parse(csv, { bom: true, trim: true });
  } catch (error) {
    throw new DataError('malformed_csv', `The worksheet is not readable as CSV (${error.code}).`);
  }
  const header = rows[0] ?? [];
  const wrong = COLUMNS.filter(name => header.filter(h => h === name).length !== 1);
  if (wrong.length > 0) {
    throw new DataError('wrong_columns', `The first row must name each of these columns once: ${wrong.join(', ')}. ` +
      `It contains: ${header.filter(Boolean).join(', ') || 'nothing'}.`);
  }

  const records = [];
  const problems = [];
  const seen = new Set();
  rows.slice(1).forEach((cells, i) => {
    if (cells.every(cell => cell === '')) return;
    const [id, expected, received, date] = COLUMNS.map(name => cells[header.indexOf(name)]);
    const before = problems.length;
    const problem = text => problems.push(`Row ${i + 2}${id && ` (${id})`}: ${text}`);
    const checkAmount = (name, text) => {
      if (text === '') problem(`${name} is missing. A blank is not counted as zero.`);
      else if (NEGATIVE.test(text)) problem(`${name} is negative: "${text}".`);
      else if (!AMOUNT.test(text)) problem(`${name} is not a clear amount: "${text}".`);
      else return toCents(text);
    };

    if (id === '') problem('customer_id is missing.');
    else if (/^(?:(?:sub|grand)\s?)?total\b/i.test(id)) problem('this looks like a total, not a customer.');
    else if (seen.has(id.toUpperCase())) problem('customer_id appears more than once.');
    seen.add(id.toUpperCase());

    const expectedCents = checkAmount('expected_usd', expected);
    const receivedCents = checkAmount('received_usd', received);
    if (date !== '' && !z.iso.date().safeParse(date).success) problem(`received_date is not a valid YYYY-MM-DD date: "${date}".`);
    if (receivedCents > 0n && date === '') problem('money was received, but received_date is missing.');
    if (receivedCents === 0n && date !== '') problem('received_date is given, but received_usd is 0.');
    // An extra payment from one customer must not hide a missing payment from another.
    if (receivedCents > expectedCents) problem('received_usd is more than expected_usd.');

    if (problems.length === before) records.push({ id, expectedCents, receivedCents, date: date || null });
  });

  if (problems.length > 0) {
    const more = problems.length > 5 ? ` There are ${problems.length - 5} more problems.` : '';
    throw new DataError('invalid_records', problems.slice(0, 5).join(' ') + more);
  }
  if (records.length === 0) throw new DataError('no_records', 'The worksheet has no customer records.');
  return records;
}

// Both dates are whole UTC days. A payment counts from the day recorded for it, never earlier.
export function calculate(records, businessDate, deadlineDate) {
  const sum = (field, include = () => true) => records.filter(include).reduce((total, r) => total + r[field], 0n);
  const expected = sum('expectedCents');
  if (expected === 0n) throw new DataError('nothing_expected', 'The total expected is zero, so there is no percentage to calculate.');

  const arrived = r => r.date !== null && r.date <= businessDate;
  const received = sum('receivedCents', arrived);
  const onTime = sum('receivedCents', r => arrived(r) && r.date <= deadlineDate);
  return {
    totals: {
      customers: records.length,
      expectedUSD: toUSD(expected),
      receivedUSD: toUSD(received),
      receivedByDeadlineUSD: toUSD(onTime),
      receivedAfterDeadlineUSD: toUSD(received - onTime),
      outstandingUSD: toUSD(expected - received),
      datedAfterBusinessDateUSD: toUSD(sum('receivedCents', r => r.date > businessDate)),
      countedThrough: businessDate < deadlineDate ? businessDate : deadlineDate
    },
    // Rounded down to two decimals, so 99.999% can never look like 100%.
    percent: Number(onTime * 10000n / expected) / 100
  };
}

export const showRecord = r => ({
  customer_id: r.id, expected_usd: toUSD(r.expectedCents), received_usd: toUSD(r.receivedCents), received_date: r.date
});
