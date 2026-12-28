import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { calculate, DataError, readRecords, showRecord } from './collections.js';

// Reads payment records from one public Google Sheet. It only ever sends GET requests, without credentials.

const CONFIG_FILE = fileURLToPath(new URL('../google-sheets.local.json', import.meta.url));
const TIMEOUT_MS = 10000;

const configSchema = z.strictObject({
  spreadsheetId: z.string().regex(/^[\w-]{20,}$/, 'Use the part of the address between /d/ and /edit.'),
  worksheet: z.string().min(1),
  businessDate: z.iso.date('Use a date such as 2026-12-29.')
});

// A mistake here stops the server at startup, like a mistake in the YAML files.
export function readConfig(businessDate, file = CONFIG_FILE) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw Error(`Cannot read ${file}. Copy google-sheets.example.json to google-sheets.local.json and add your spreadsheet ID.`);
  }
  const config = JSON.parse(text.replace(/^\uFEFF/, '')); // Some Windows editors add this mark.
  return configSchema.parse(businessDate ? { ...config, businessDate } : config);
}

// Google can answer "200 OK" with a sign-in page or with a different worksheet, so the status alone proves nothing.
export async function fetchWorksheet({ spreadsheetId, worksheet }, { fetcher = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = new URL(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/export`);
  // Google refuses a range that names a missing worksheet. Without one, it returns the first worksheet instead.
  url.search = new URLSearchParams({ format: 'csv', range: `'${worksheet.replaceAll("'", "''")}'!A:ZZ` });

  let response, body;
  try {
    response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
    body = await response.text();
  } catch (error) {
    if (error.name === 'TimeoutError') throw new DataError('timeout', `Google Sheets did not answer within ${timeoutMs / 1000} seconds.`);
    throw new DataError('network_error', `Google Sheets could not be reached (${error.cause?.code ?? error.name}).`);
  }

  const type = response.headers.get('content-type') ?? 'no content type';
  if (response.status === 400) {
    throw new DataError('worksheet_unavailable', `Google refused the request (HTTP 400). The worksheet "${worksheet}" probably does not exist.`);
  }
  if (!response.ok) {
    throw new DataError('http_error', `Google answered with HTTP ${response.status}. The spreadsheet may be private, deleted or temporarily unavailable.`);
  }
  if (type.includes('html') || /^\s*<(?:!doctype|html)/i.test(body)) {
    throw new DataError('unexpected_html', 'Google returned a web page instead of data. It may be a sign-in page, so check that anyone with the link can view the sheet.');
  }
  if (!type.startsWith('text/csv')) throw new DataError('unexpected_format', `Google returned ${type} instead of CSV.`);
  // The file is named "<spreadsheet> - <worksheet>.csv", which shows which worksheet was really sent.
  if (!fileName(response).endsWith(` - ${worksheet}.csv`)) {
    throw new DataError('worksheet_unavailable', `The answer could not be confirmed to be the worksheet "${worksheet}".`);
  }
  return body;
}

function fileName(response) {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('content-disposition'))?.[1] ?? '';
  try {
    return decodeURIComponent(encoded);
  } catch {
    return '';
  }
}

// Returns finance data in the same shape as a fixture. If the sheet cannot be used, the figures are
// null and source.error says why. Fixture figures are never used instead.
async function retrieve(config, rules, options) {
  const { worksheet, businessDate } = config;
  const now = businessDate + 'T23:59:59Z';
  const source = { mode: 'google_sheets', status: 'available', worksheet, retrievedAt: null, businessDate };
  try {
    const csv = await fetchWorksheet(config, options);
    source.retrievedAt = new Date().toISOString();
    const records = readRecords(csv);
    const { totals, percent } = calculate(records, businessDate, rules.deadline.slice(0, 10));
    return { source, now, asOf: now, receivedByCutoffPercent: percent, totals, records: records.map(showRecord) };
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    source.status = 'unavailable';
    source.error = { code: error.code, message: error.message };
    return { source, now, asOf: null, receivedByCutoffPercent: null };
  }
}

// Every caller shares one snapshot until someone asks for a refresh. A failed refresh replaces the old
// snapshot too, so old figures are never presented as the latest ones.
export function sheetReader(config, rules, options) {
  // The sheet records days, not times, so it cannot settle a deadline in the middle of a day.
  if (!rules.deadline.endsWith('T23:59:59Z')) throw Error('Google Sheets mode needs a deadline at the end of a UTC day.');
  let snapshot;
  return ({ refresh = false } = {}) => {
    if (refresh || !snapshot) snapshot = retrieve(config, rules, options);
    return snapshot;
  };
}
