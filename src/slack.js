// Posts one message to Slack through an incoming webhook.
// Anyone who knows the webhook address can post, so it is treated like a password. It is read from the
// environment and from nowhere else, it stays inside this file, and no result or error ever contains it.

const VARIABLE = 'DECISION_VALIDATOR_SLACK_WEBHOOK';
// The address decides the channel, so only a Slack incoming webhook is accepted.
const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/T\w+\/B\w+\/\w+$/;
const TIMEOUT_MS = 10000;

// These errors mean that there was no connection, so nothing was sent. After any other error, Slack may have
// received the message.
const NO_CONNECTION = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'];

export class WebhookError extends Error {}

// Returns a function that posts a message. Nobody who uses it can choose or see the destination.
export function slackSender(env = process.env, { fetcher = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const webhook = env[VARIABLE]?.trim();
  if (!webhook) throw new WebhookError(`${VARIABLE} is not set in this PowerShell session.`);
  if (!WEBHOOK.test(webhook)) {
    throw new WebhookError(`${VARIABLE} is not the address of a Slack incoming webhook. ` +
      'It must look like https://hooks.slack.com/services/T.../B.../... and its value is not repeated here.');
  }

  // Each call makes one request. Nothing here tries again, because a second request could post a second message.
  return async body => {
    let response, answer;
    try {
      response = await fetcher(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body,
        redirect: 'manual', // Neither the message nor the address may follow a redirect to another place.
        signal: AbortSignal.timeout(timeoutMs)
      });
      answer = (await response.text()).trim();
    } catch (error) {
      if (error.name === 'TimeoutError') return { status: 'unconfirmed', reason: `Slack did not answer within ${timeoutMs / 1000} seconds.` };
      const code = error.cause?.code ?? error.name; // error.message is left out, because it can contain the address.
      return NO_CONNECTION.includes(code)
        ? { status: 'not_delivered', reason: `Slack could not be reached (${code}).` }
        : { status: 'unconfirmed', reason: `The connection failed before Slack confirmed the message (${code}).` };
    }

    if (response.status === 200 && answer === 'ok') return { status: 'delivered' };
    // Slack explains a refusal with a short code such as no_service. Any other text is not repeated.
    const detail = (/^[a-z_]{1,60}$/.test(answer) ? answer + ', ' : '') + 'HTTP ' + response.status;
    if (response.status === 429) {
      const wait = /^\d+$/.exec(response.headers.get('retry-after') ?? '')?.[0];
      return { status: 'not_delivered', reason: `Slack is limiting requests (${detail}).` + (wait ? ` Wait at least ${wait} seconds.` : '') };
    }
    if (response.status >= 400 && response.status < 500) return { status: 'not_delivered', reason: `Slack refused the message (${detail}).` };
    return { status: 'unconfirmed', reason: `Slack gave an unexpected answer (${detail}).` };
  };
}
