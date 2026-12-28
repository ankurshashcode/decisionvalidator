import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { withServer } from './src/client.js';

// Sends the eight example messages to a new MCP server. The interpretations were written by hand.
const cases = parse(readFileSync(new URL('./examples/eight-cases.yaml', import.meta.url), 'utf8'));
await withServer('pending', async (client, call) => {
  console.log('Decision Validator ' + client.getServerVersion().version + ' | Eight example messages | local fixture "pending"');
  for (const { name, message, interpretation } of cases) {
    const r = await call('evaluate_claim', { message, ...interpretation, sourceLine: 14 });
    console.log('\n' + name + '\n  “' + message + '”');
    console.log('  Claim     ' + r.claim.assessment);
    console.log('  Action    ' + r.action.assessment + ' (' + r.action.type + ')');
    console.log('  Response  ' + r.communication.recommendation);
    for (const reason of r.communication.reasons) console.log('            - ' + reason);
  }
});
