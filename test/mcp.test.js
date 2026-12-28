import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import pkg from '../package.json' with { type: 'json' };
import { withServer } from '../src/client.js';
import { loadContext } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';

// These checks start a new server process and talk to it over standard input and output.
const cases = parse(readFileSync(new URL('../examples/eight-cases.yaml', import.meta.url), 'utf8'))
  .map(c => ({ name: c.name, input: { message: c.message, ...c.interpretation, sourceLine: 14 } }));
const example = cases[1].input;

test('MCP discovers and invokes all three tools and rejects invented evidence', async t => {
  await withServer('pending', async (client, call) => {
    await t.test('The server runs the current version and offers three tools', async () => {
      const { tools } = await client.listTools();
      assert.equal(client.getServerVersion().version, pkg.version);
      assert.deepEqual(tools.map(tool => tool.name).sort(), ['evaluate_claim', 'get_business_context', 'get_call']);
      const { inputSchema } = tools.find(tool => tool.name === 'evaluate_claim');
      assert.deepEqual([...inputSchema.required].sort(), ['action', 'approvalClaim', 'facts', 'message', 'messageType', 'sourceLine']);
      assert.equal(inputSchema.properties.messageType.enum.length, 4);
      assert.equal(inputSchema.properties.action.enum.length, 7);
      assert.equal(inputSchema.properties.facts.items.oneOf.length, 9);
    });
    await t.test('The evidence and the original message survive the round trip', async () => {
      const transcript = await call('get_call');
      const context = await call('get_business_context');
      assert.equal(context.finance.receivedByCutoffPercent, 60);
      const result = await call('evaluate_claim', example);
      assert.equal(result.action.assessment, 'prep_permitted');
      assert.equal(result.message, example.message);
      assert.deepEqual(result.evidence.source, transcript.sentences[1]);
    });
    for (const { name, input } of cases) {
      await t.test('Case ' + name + ' gives the same result over MCP', async () => {
        assert.deepEqual(await call('evaluate_claim', input), evaluate(loadContext('pending'), input));
      });
    }
    await t.test('A misread amount asks for a recheck, and the corrected reading shows the discrepancy', async () => {
      const [first, ...rest] = example.facts;
      const read = value => call('evaluate_claim', { ...example, message: example.message.replace('$10,000', '$15,000'),
        facts: [{ ...first, value, excerpt: 'additional $15,000' }, ...rest] });
      const misread = await read(10000);
      assert.equal(misread.claim.terms.increase_amount.result, 'not_confirmed');
      assert.equal(misread.evidence.numbers[0].result, 'mismatch');
      assert.equal(misread.communication.recommendation, 'recheck_interpretation');
      const corrected = await read(15000);
      assert.equal(corrected.claim.terms.increase_amount.result, 'incorrect');
      assert.equal(corrected.communication.recommendation, 'correct_discrepancy');
    });
    await t.test('An amount left out of the interpretation asks for a recheck', async () => {
      const input = { ...example, facts: example.facts.slice(1) };
      const result = await call('evaluate_claim', input);
      assert.deepEqual(result.evidence.numbers.at(-1), { field: 'unknown', excerpt: '$10,000', result: 'not_interpreted' });
      assert.equal(result.communication.recommendation, 'recheck_interpretation');
      assert.deepEqual(result, evaluate(loadContext('pending'), input));
    });
    await t.test('Invalid input is rejected', async () => {
      const [first, ...rest] = example.facts;
      await assert.rejects(call('evaluate_claim', { ...example, sourceLine: 999 }), /configured decision line/);
      await assert.rejects(call('evaluate_claim', { ...example, verified: true }));
      await assert.rejects(call('evaluate_claim', { ...example, facts: [{ ...first, value: -1 }, ...rest] }));
      await assert.rejects(call('evaluate_claim', { ...example, facts: [{ ...first, verified: true }, ...rest] }));
      await assert.rejects(call('evaluate_claim', { ...example, facts: [{ ...first, excerpt: '$15,000' }, ...rest] }), /Excerpt not found/);
    });
    await t.test('The four-field input from version 0.1 is rejected, not guessed at', async () => {
      await assert.rejects(call('evaluate_claim', { amountUSD: 10000, wording: 'approved', action: 'commit_increase', sourceLine: 14 }));
    });
  });
});
