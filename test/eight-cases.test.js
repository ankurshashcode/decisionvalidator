import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { loadContext } from '../src/context.js';
import { evaluate } from '../src/evaluate.js';

// The interpretations are fixed and written by hand. No AI model takes part in this test.
const cases = parse(readFileSync(new URL('../examples/eight-cases.yaml', import.meta.url), 'utf8'));
const codes = part => part.findings.map(f => f.code);

test('All eight cases are present', () => assert.equal(cases.length, 8));

for (const { name, message, interpretation, expected } of cases) {
  test('Case ' + name, () => {
    const r = evaluate(loadContext('pending'), { message, ...interpretation, sourceLine: 14 });
    assert.deepEqual({
      claim: r.claim.assessment, claimFindings: codes(r.claim),
      action: r.action.assessment, actionFindings: codes(r.action),
      recommendation: r.communication.recommendation
    }, expected);
    assert.equal(r.message, message);
    assert.deepEqual(r.interpretation, interpretation);
  });
}
