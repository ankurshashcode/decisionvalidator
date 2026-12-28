import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { slackSender, WebhookError } from '../src/slack.js';

// Slack is replaced by a server on this computer. Requests keep their real settings, and only the address
// changes, so timeouts, redirects and broken connections are real. Nothing here can reach the real Slack.
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('A test tried to use the network.'); };

const SECRETS = ['T0MADEUP', 'B0MADEUP', 'madeUpToken000000000000'];
const WEBHOOK = 'https://hooks.slack.com/services/' + SECRETS.join('/');
const env = { DECISION_VALIDATOR_SLACK_WEBHOOK: WEBHOOK };
const BODY = JSON.stringify({ text: 'Payments: “$60,000” • 60%', blocks: [] }, null, 2);

// Sends BODY to a server that answers as told. Returns the result and every request that arrived.
async function post(respond, options) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ method: request.method, url: request.url, type: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
    respond(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fetcher = (url, init) => {
    assert.equal(url, WEBHOOK);
    return realFetch(`http://127.0.0.1:${server.address().port}/webhook`, init);
  };
  try {
    return { ...await slackSender(env, { fetcher, ...options })(BODY), requests };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
const answer = (status, body, headers) => response => response.writeHead(status, headers).end(body);
const failing = error => slackSender(env, { fetcher: async () => { throw error; } })(BODY);

// --- The destination ---

test('Without a webhook there is nothing to send with', () => {
  for (const value of [undefined, '', '   ']) {
    assert.throws(() => slackSender({ DECISION_VALIDATOR_SLACK_WEBHOOK: value }), error => error instanceof WebhookError && /is not set/.test(error.message));
  }
});
test('Only the address of a Slack incoming webhook is accepted, and a refused address is not repeated', () => {
  const path = '/services/' + SECRETS.join('/');
  for (const address of [
    'http://hooks.slack.com' + path, // not encrypted
    'https://example.com' + path,
    'https://hooks.slack.com.example.com' + path,
    'https://hooks.slack.com@example.com' + path,
    'https://user:password@hooks.slack.com' + path,
    'https://hooks.slack.com:8443' + path,
    'https://example.com/?next=https://hooks.slack.com' + path,
    'https://hooks.slack.com/services/' + SECRETS.slice(0, 2).join('/'),
    'https://hooks.slack.com/services/../' + SECRETS.join('/'),
    'https://hooks.slack.com/triggers/' + SECRETS.join('/'),
    WEBHOOK + '/more', WEBHOOK + '?channel=general', WEBHOOK + '#here', WEBHOOK + '\nhttps://example.com',
    `"${WEBHOOK}"`, 'not an address'
  ]) {
    assert.throws(() => slackSender({ DECISION_VALIDATOR_SLACK_WEBHOOK: address }), error => {
      assert.ok(error instanceof WebhookError, address);
      assert.match(error.message, /is not the address of a Slack incoming webhook/);
      for (const part of [...SECRETS, 'example.com', 'password', 'not an address']) assert.ok(!error.message.includes(part), part);
      return true;
    });
  }
});
test('Spaces around the address do not matter', () => {
  assert.equal(typeof slackSender({ DECISION_VALIDATOR_SLACK_WEBHOOK: ` ${WEBHOOK}\r\n` }), 'function');
});

// --- What Slack answers ---

test('A delivery is one POST of exactly the given text, and Slack has to confirm it', async () => {
  const { requests, ...result } = await post(answer(200, 'ok'));
  assert.deepEqual(result, { status: 'delivered' });
  assert.deepEqual(requests, [{ method: 'POST', url: '/webhook', type: 'application/json; charset=utf-8', body: BODY }]);
});
test('A refusal by Slack is final, says why and is not repeated', async () => {
  for (const [status, body, headers, reason] of [
    [400, 'invalid_payload', {}, 'Slack refused the message (invalid_payload, HTTP 400).'],
    [403, 'action_prohibited', {}, 'Slack refused the message (action_prohibited, HTTP 403).'],
    [404, 'no_service', {}, 'Slack refused the message (no_service, HTTP 404).'],
    [410, 'channel_is_archived\n', {}, 'Slack refused the message (channel_is_archived, HTTP 410).'],
    [404, '<html>Not found</html>', {}, 'Slack refused the message (HTTP 404).'],
    [429, 'rate_limited', { 'retry-after': '30' }, 'Slack is limiting requests (rate_limited, HTTP 429). Wait at least 30 seconds.'],
    [429, '', {}, 'Slack is limiting requests (HTTP 429).']
  ]) {
    const { requests, ...result } = await post(answer(status, body, headers));
    assert.deepEqual(result, { status: 'not_delivered', reason });
    assert.equal(requests.length, 1);
  }
});
test('Any other answer leaves the delivery open, and is not repeated', async () => {
  for (const [status, body, headers, detail] of [
    [200, '', {}, 'HTTP 200'],
    [200, '<html>Sign in</html>', {}, 'HTTP 200'],
    [200, 'no_text', {}, 'no_text, HTTP 200'],
    [202, 'ok', {}, 'ok, HTTP 202'],
    [500, 'rollup_error', {}, 'rollup_error, HTTP 500'],
    [503, 'Service Unavailable', {}, 'HTTP 503'],
    // The message and the address must not follow a redirect.
    [302, '', { location: '/elsewhere' }, 'HTTP 302'],
    [307, '', { location: '/elsewhere' }, 'HTTP 307']
  ]) {
    const { requests, ...result } = await post(answer(status, body, headers));
    assert.deepEqual(result, { status: 'unconfirmed', reason: `Slack gave an unexpected answer (${detail}).` });
    assert.deepEqual(requests.map(r => r.url), ['/webhook']);
  }
});

// --- When there is no answer ---

test('A slow answer or a broken connection leaves the delivery open, and is not repeated', async () => {
  const slow = await post(() => {}, { timeoutMs: 100 });
  assert.deepEqual([slow.status, slow.reason, slow.requests.length], ['unconfirmed', 'Slack did not answer within 0.1 seconds.', 1]);
  const stalled = await post(response => response.writeHead(200).write('o'), { timeoutMs: 100 });
  assert.deepEqual([stalled.status, stalled.requests.length], ['unconfirmed', 1]);
  const dropped = await post(response => response.destroy());
  assert.deepEqual([dropped.status, dropped.requests.length], ['unconfirmed', 1]);
  assert.match(dropped.reason, /^The connection failed before Slack confirmed the message \(\w+\)\.$/);
});
test('Without a connection nothing was sent, and the result says so', async () => {
  // A port that was free a moment ago refuses the connection.
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const refused = await slackSender(env, { fetcher: (url, init) => realFetch(`http://127.0.0.1:${port}/`, init) })(BODY);
  assert.deepEqual(refused, { status: 'not_delivered', reason: 'Slack could not be reached (ECONNREFUSED).' });
  const offline = await failing(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
  assert.deepEqual(offline, { status: 'not_delivered', reason: 'Slack could not be reached (ENOTFOUND).' });
  // An unknown failure is never taken for a safe one.
  assert.equal((await failing(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).status, 'unconfirmed');
  assert.equal((await failing(new TypeError('fetch failed'))).status, 'unconfirmed');
});

// --- The credential ---

test('No result contains any part of the webhook, even if an answer or an error repeats it', async () => {
  const results = [
    await post(answer(404, WEBHOOK)), await post(answer(500, `Cannot POST ${WEBHOOK}`)), await post(answer(302, WEBHOOK, { location: WEBHOOK })),
    await post(answer(429, WEBHOOK, { 'retry-after': WEBHOOK })),
    await failing(new TypeError('Failed to parse URL from ' + WEBHOOK)), await failing(Object.assign(Error(WEBHOOK), { cause: Error(WEBHOOK) }))
  ];
  for (const { status, reason } of results) {
    assert.notEqual(status, 'delivered');
    for (const part of SECRETS) assert.ok(!reason.includes(part), reason);
  }
});
