import { z } from 'zod';
import { checkNumber, findMissingAmounts } from './numbers.js';

// This file describes what the client (a person or an AI) reports about one message.
// It is a reading of the message. It is never evidence about the decision itself.

const amount = z.number().positive();
const date = z.iso.date().describe('YYYY-MM-DD');
const currency = z.string().regex(/^[A-Z]{3}$/).optional()
  .describe('Three-letter code such as USD. Leave out if the message shows no currency.');

const fact = (field, meaning, value, extra) => z.strictObject({
  field: z.literal(field).describe(meaning),
  value,
  ...extra,
  excerpt: z.string().min(1).describe('Exact words from the message that support this value'),
  withdrawn: z.boolean().optional().describe('True if the speaker took this value back, as in "sorry, I meant"')
});

export const inputSchema = z.strictObject({
  message: z.string().min(1).describe('The whole original message, copied exactly'),
  messageType: z.enum(['assertion', 'question', 'proposal', 'correction']).describe(
    'Main purpose. question: asks something. correction: replaces something said earlier. ' +
    'assertion: states something about the decision, with or without a suggested action. ' +
    'proposal: suggests an action without saying it was approved.'),
  approvalClaim: z.enum(['none', 'approved', 'conditional', 'waiver_claimed', 'unclear']).describe(
    'What the speaker says about approval. none: does not say approval was given, as in a genuine question ' +
    'or a plain proposal. approved: presents it as settled. conditional: says it depends on something. ' +
    'waiver_claimed: says a condition was waived. unclear: talks about approval, but the meaning is not clear.'),
  action: z.enum(['none_stated', 'waiting_for_confirmation', 'free_internal_preparation', 'unspecified_preparation',
    'non_binding_quotation', 'financial_commitment', 'unknown']).describe(
    'What the speaker wants to happen next. none_stated: nothing. waiting_for_confirmation: hold until someone confirms. ' +
    'free_internal_preparation: work the speaker says is internal and free. ' +
    'unspecified_preparation: preparation not said to be both internal and free. ' +
    'non_binding_quotation: ask for a price without committing. financial_commitment: spend, pay or promise money. ' +
    'unknown: something is proposed, but it is not clear what.'),
  facts: z.array(z.discriminatedUnion('field', [
    fact('increase_amount', 'Size of the budget increase the speaker mentions', amount, { currency }),
    fact('collection_percent', 'Share of customer payments the speaker says must arrive. All means 100.', z.number().positive().max(100)),
    fact('collection_deadline', 'Day by which the speaker says the payments must arrive', date),
    fact('effective_date', 'Day the speaker says the increase starts', date),
    fact('spend_amount', 'Money the speaker proposes to spend, pay or promise', amount, { currency }),
    fact('spend_date', 'Day the speaker proposes to spend it', date),
    fact('refundable', 'Whether the speaker says the money can be refunded', z.boolean()),
    fact('external_commitment', 'Whether the speaker says someone outside the company is promised something', z.boolean()),
    fact('funded_from', 'Which budget the speaker says will pay', z.enum(['increase', 'other_budget']))
  ])).describe('Only what the speaker states. Leave out anything missing, even if the transcript or rules supply it. ' +
    'If the speaker gives two different values, list both.'),
  sourceLine: z.int().positive().describe('Transcript line that holds the recorded decision. Your citation, not the speaker\'s.')
});

// Stands in for a number that cannot be relied on, because the interpretation is wrong or incomplete.
export const NOT_CONFIRMED = 'not_confirmed';

// Checks the excerpts and adds `stated`, which lists the different values given for each detail.
// No values means the speaker did not say. Two or more means the message contradicts itself.
// Also adds `numbers`, which says how each amount and percentage compares with its excerpt,
// and which amounts of money in the message are missing from the facts.
export function readInterpretation(input) {
  const reading = inputSchema.parse(input);
  const stated = {
    increase_amount: [], increase_currency: [],
    collection_percent: [], collection_deadline: [], effective_date: [],
    spend_amount: [], spend_currency: [], spend_date: [],
    refundable: [], external_commitment: [], funded_from: []
  };
  const add = (name, value) => {
    if (value !== undefined && !stated[name].includes(value)) stated[name].push(value);
  };
  const numbers = [];
  for (const item of reading.facts) {
    const { field, value, currency, excerpt, withdrawn } = item;
    if (!excerpt.trim() || !reading.message.includes(excerpt)) {
      throw Error(`Excerpt not found in the message: "${excerpt}"`);
    }
    if (withdrawn) continue;
    add(field, value);
    if (field === 'increase_amount') add('increase_currency', currency);
    if (field === 'spend_amount') add('spend_currency', currency);
    if (typeof value === 'number') numbers.push({ field, value, excerpt, ...checkNumber(reading.message, item) });
  }
  numbers.push(...findMissingAmounts(reading.message, reading.facts));
  // A doubtful amount or percentage is never compared with the record, and neither is its currency.
  // A missing amount could belong to the increase or to the spending, or correct either one, so both are in doubt.
  const doubtful = numbers.filter(n => n.reason).flatMap(n => n.field === 'unknown' ? ['increase_amount', 'spend_amount'] : [n.field]);
  for (const field of doubtful) {
    stated[field] = [NOT_CONFIRMED];
    stated[field.replace('_amount', '_currency')] = [NOT_CONFIRMED];
  }
  return { ...reading, stated, numbers };
}
