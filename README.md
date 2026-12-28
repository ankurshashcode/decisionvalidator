# Decision Validator

**Checks a message against a recorded business decision, and checks that the message was read
correctly, before anyone replies to it.**

## The problem

Decisions often come with conditions, and the conditions get lost in the messages that follow.
An AI assistant can watch for that. But when it misreads a message, it may correct a person for
something they never wrote, or stay silent when it should speak up.

**An example.** In a budget meeting, the founder says:

> We can increase it by $10,000 starting Monday, January 4, provided all expected customer
> payments arrive by the end of Friday, January 1, UTC.

On December 29, only 60% of the payments have arrived. Marketing writes:

> I understand that collections are still pending. However, I want to pay the agency a
> non-refundable $2,000 advance today against the proposed $10,000 increase.

| The message is read | What should happen |
| --- | --- |
| correctly, as $2,000 | Marketing gets a warning. The money is not available yet, and it could not be recovered. |
| wrongly, as $20,000 | Marketing hears nothing. The reading is the problem, not the message. |

Decision Validator is a small local [MCP](https://modelcontextprotocol.io) server that tells these
two apart. It recommends a response and gives its reasons. It never approves spending.

## Quick start: 60 seconds offline, after a one-time setup

You need Git and Node.js 22.12 or newer. The setup uses the network and downloads about 4 MB:

```powershell
git clone https://github.com/ankurshashcode/decisionvalidator.git
cd decisionvalidator
npm.cmd ci --ignore-scripts
```

The showcase then runs offline, with made-up local records and no account, API key or other credential:

```powershell
npm.cmd run demo:showcase
```

In tests on a busy Windows 11 laptop with Node.js 24, the setup took between one and two and a half
minutes, and the showcase less than 20 seconds. On macOS or Linux, type `npm` instead of `npm.cmd`.

```text
DECISION VALIDATOR SHOWCASE | synthetic case | scripted readings, no AI model | nothing is sent
Source    LOCAL FIXTURE, fixtures/collections.csv
Decision  Founder, meeting line 14: "We can increase it by $10,000 starting Monday, January 4, provided
          all expected customer payments arrive by the end of Friday, January 1, UTC."
Date      Simulated business date 2026-12-29. Condition: 100% of payments by 2027-01-01, pending
Payments  $60,000 of $100,000 received by 2026-12-29 = 60%. Outstanding: $40,000

1. WAITING FOR FINANCE | scripted reading: "additional $10,000" read as 10,000: agrees
Message   "The founder hasn't approved the additional $10,000 unconditionally. Please wait for Finance
          to confirm the collections."
Evidence  Nothing the message says about the increase differs from the record. Waiting commits no money.
Next step NO MESSAGE, there is nothing to raise.

2. AN ADVANCE, MISREAD ON PURPOSE | scripted reading: "$2,000 advance" read as 20,000: mismatch
Message   "I understand that collections are still pending. However, I want to pay the agency a
          non-refundable $2,000 advance today against the proposed $10,000 increase."
Evidence  The interpretation gives the spend amount as 20000 USD. The message says $2,000.
Next step INTERNAL REVIEW, Marketing is not contacted. Correct the reading before any reply.

3. THE SAME ADVANCE, READ CORRECTLY | scripted reading: "$2,000 advance" read as 2,000: agrees
Evidence  The spending is planned before the increase starts on 2027-01-04.
          Collection status: pending. No verified waiver is on record.
          The spending is described as non-refundable and a commitment to someone outside the company.
Next step WARNING, needs a person's confirmation. Check with Finance before any money is spent.
```

The totals are calculated from the customers in the file, and the results come from the same
evaluator that every other command uses.

## How it works

```mermaid
flowchart LR
    R["Reading of a message<br/>(scripted, or by Claude Code)"] -->|"values with<br/>exact quotes"| S["Decision Validator<br/>(MCP server)"]
    D[("Decision, policy<br/>and payments")] --> S
    S --> N["No message"]
    S --> I["Internal review"]
    S --> W["Suggested message,<br/>a person must confirm it"]
```

1. The client reads the message and gives every value together with the exact words it came from.
2. The server compares each amount and percentage with those words. If one does not agree, or an
   amount of money was left out, the result is always an internal review.
3. The server compares the rest with the decision, the policy and the payments. It judges what the
   message claims and what it proposes separately.
4. The server recommends a response. It has no tool that approves or sends anything.

## Scripted demo or Claude Code

**The scripted demo** sends readings that were written by hand, in
[examples/eight-cases.yaml](examples/eight-cases.yaml). No AI model takes part, so the result is
always the same. One reading in the showcase is wrong on purpose.

**Claude Code** can use the same server as an MCP client. Then the model reads the message itself and
may misread it. The server makes the same checks either way. To connect it, create `.mcp.json` in the
project folder with your own path. Git ignores this file.

```json
{
  "mcpServers": {
    "decisionvalidator": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/path/to/decisionvalidator/src/server.js", "collections"]
    }
  }
}
```

Start Claude Code in that folder, allow the server, and try a
[prompt from the reference](docs/reference.md#separate-language-exercise).

## Two optional live steps

The tests and the default showcase never use these. Each one needs your own settings.

### Read a real Google Sheet

The payments can come from a Google Sheet. The read uses no credentials, so the sheet must be open
to anyone with the link. Only put made-up data in it. Name the worksheet `Collections` and give it
the rows of [fixtures/collections.csv](fixtures/collections.csv). Then copy
`google-sheets.example.json` to `google-sheets.local.json`, which Git ignores, and add your ID:

```json
{
  "spreadsheetId": "YOUR_SPREADSHEET_ID",
  "worksheet": "Collections",
  "businessDate": "2026-12-29"
}
```

```powershell
npm.cmd run demo:showcase -- --live
```

If the sheet cannot be read, the command says why and stops. It never shows local figures instead.

### Send one Slack message, after a person confirms it

This is a separate command. It needs the Google Sheet settings from the step above. Without an option,
it only shows a preview:

```powershell
npm.cmd run demo:slack
npm.cmd run demo:slack -- --send
```

With `--send`, it shows the exact message, the original text and how it was read. Then it waits. Only
the typed word `send` posts the message, once, to a Slack incoming webhook. The webhook address looks
like `https://hooks.slack.com/services/T.../B.../...` and is a secret. The command reads it only from
the environment variable `DECISION_VALIDATOR_SLACK_WEBHOOK`. The reference explains
[how to set it](docs/reference.md#send-the-message). Nothing is ever read from Slack.

**A real delivery was verified by hand.** Ankur Sawhney ran this command with a locally configured
webhook. Slack confirmed the delivery, and the message was checked in the destination channel. The live
sheet held five synthetic customers, with $60,000 of $100,000 received. The reading of the message was
scripted, so no AI model took part.

## Tests

```powershell
npm.cmd test
```

The tests run offline, with stand-ins for Google and Slack.

**One regression example.** In an early evaluation, a message said $15,000 and was read as 10,000.
That happens to be the recorded amount, so the wrong amount went unnoticed. Since then, every amount
is compared with the words it came from:

| "$15,000" is read as | Recommendation before | Recommendation now |
| --- | --- | --- |
| 10,000, a misreading | `remain_silent` | `recheck_interpretation` |
| 15,000 | `correct_discrepancy` | `correct_discrepancy` |

[test/numbers.test.js](test/numbers.test.js) holds this case, under "Regression".

## Limitations

- **All records are synthetic.** The meeting, the people, the customers and the amounts are made up.
- **Dates are simulated.** The business date is set by hand. The computer's clock is not used for it.
- **Slack is not read automatically.** Neither are emails or meetings. Someone has to supply each message.
- **It is not deployed in production.** It runs on one computer, without user accounts, monitoring or an audit log.
- **There is one decision on record.** It was entered by hand, not extracted from a meeting automatically.
- **Meaning is not verified.** The server checks amounts and percentages against the quoted words. It cannot tell whether a date, a refund or a budget was understood.
- **Reading accuracy is not measured.** The tests use fixed readings, so they do not show how often a model reads a message correctly.

The [reference](docs/reference.md) has the full list, all fields and results, and more demos.

## Credits

**Ankur Sawhney:** workflow design, requirements, test scenarios and hands-on validation.

The implementation was AI-assisted, with ChatGPT/Codex and Claude Code. Codex wrote the first
version, and Claude Code made the later changes. This repository starts with a single release commit,
so its history does not show those steps.

It uses the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk),
[csv-parse](https://csv.js.org/parse/), [zod](https://zod.dev) (all MIT) and
[yaml](https://eemeli.org/yaml/) (ISC). npm installs them. They are not part of this repository.
