import { slackDemo } from './src/slack-demo.js';

// Without an option this only shows a preview. With --send, a person has to confirm the message first.
process.exitCode = await slackDemo(process.argv.slice(2));
