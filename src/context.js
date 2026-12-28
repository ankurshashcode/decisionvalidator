import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { calculate, readRecords, showRecord } from './collections.js';

const read = name => readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8');
const instant = z.iso.datetime();
const positive = z.int().positive();
const percent = z.number().min(0).max(100);

const policy = z.strictObject({
  version: z.string().min(1), decision: z.string().min(1), sourceLine: positive,
  increaseUSD: positive, deadline: instant, effectiveFrom: instant,
  requiredPercent: percent.positive(), maxAgeMinutes: positive,
  allowFreeInternalPrep: z.boolean(), exceptionRole: z.string().min(1)
});

const snapshot = z.strictObject({
  now: instant, asOf: instant.nullish(), receivedByCutoffPercent: percent.nullish(),
  exception: z.strictObject({
    id: z.string().min(1), decision: z.string(), role: z.string(), verified: z.boolean(),
    scope: z.string(), increaseUSD: positive, at: instant
  }).optional()
});

// Instead of a finished percentage, a scenario can name a file of customer records and the day to count them on.
const customerFile = z.strictObject({ businessDate: z.iso.date(), recordsFile: z.string().min(1) });

// A typing mistake or a missing line in communication.yaml stops the server at startup.
const kinds = ['unverified', 'risk', 'question', 'incorrect', 'incomplete', 'unclear', 'no_rule', 'ok'];
const responses = ['request_authorised_confirmation', 'warn', 'answer_question', 'correct_discrepancy', 'clarify', 'remain_silent'];
const preferences = z.strictObject({
  strongestFirst: z.array(z.enum(responses)).length(responses.length)
    .refine(list => new Set(list).size === list.length, 'List every response once.'),
  responseTo: z.record(z.enum(kinds), z.enum(responses))
});

// Everything except the finance data. Both data sources use the same records.
export function loadRecords() {
  const rules = policy.parse(parse(read('rules.yaml')));
  const communication = preferences.parse(parse(read('communication.yaml')));
  const meeting = JSON.parse(read('meeting.json'));
  const lines = meeting.sentences.filter(line => line.index === rules.sourceLine);
  if (lines.length !== 1 || !lines[0].text) throw Error('Decision requires one matching transcript line.');
  return { rules, communication, meeting, source: lines[0] };
}

// Fixture mode. The figures come from one scenario in finance.json.
export function loadContext(scenario = 'pending') {
  const records = loadRecords();
  const data = JSON.parse(read('finance.json'));
  if (!Object.hasOwn(data, scenario)) throw Error('Unknown scenario. Choose ' + Object.keys(data).join(', ') + ', or sheets.');
  const source = { mode: 'fixture', scenario };
  if (data[scenario].recordsFile) return { ...records, finance: countCustomers(source, data[scenario], records.rules) };
  return { ...records, finance: { source, ...snapshot.parse(data[scenario]) } };
}

// The same calculation as for a live sheet, but with made-up customers from a local file.
function countCustomers(source, scenario, rules) {
  const { businessDate, recordsFile } = customerFile.parse(scenario);
  const customers = readRecords(read(recordsFile));
  const { totals, percent } = calculate(customers, businessDate, rules.deadline.slice(0, 10));
  const now = businessDate + 'T23:59:59Z';
  return { source: { ...source, file: 'fixtures/' + recordsFile }, now, asOf: now, receivedByCutoffPercent: percent, totals, records: customers.map(showRecord) };
}
