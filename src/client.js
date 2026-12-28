import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import pkg from '../package.json' with { type: 'json' };

// Exercise the real stdio boundary. No LLM or API key is necessary.
// `args` is a scenario, or a list such as ['sheets', '2026-12-29'].
export async function withServer(args, run, nodeOptions = []) {
  const client = new Client({ name: 'decisionvalidator-demo', version: pkg.version });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...nodeOptions, fileURLToPath(new URL('./server.js', import.meta.url)), ...[args].flat()]
  });
  try {
    await client.connect(transport);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return await run(client, call);
  } finally {
    await client.close();
  }
}
