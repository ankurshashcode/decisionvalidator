import { showcase } from './src/showcase.js';

// Offline by default. With --live, the payments come from the Google Sheet named in google-sheets.local.json.
process.exitCode = await showcase(process.argv.slice(2));
