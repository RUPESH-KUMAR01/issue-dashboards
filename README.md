# Issue Dashboards

**Every New Relic issue gets its own investigation dashboard, designed by AI while you watch.**

When an alert fires, the first ten minutes usually go on working out which charts to open. Connect a New Relic key and this app does it for you: one tab per recent issue, each with a dashboard built for that problem, a likely cause, and the query behind every number.

![A dashboard for an error-rate issue, with the likely cause at the top and the OpenUI code that built it alongside](docs/dashboard.png)

*Screenshots use sample data.*

## What it does

- **A tab for every issue** from the last 30 minutes. All you supply is a New Relic User API key.
- **A different dashboard each time.** An error spike and a full disk need different charts, so Claude picks the questions, charts and queries for each issue.
- **A likely cause** in plain English, with a confidence level, evidence linked to the charts, and next steps.
- **Nothing to take on trust.** Every chart shows its NRQL. The AI writes queries, never the numbers.
- **Errors traced end to end.** Up to five error samples, each with its path through your services and every log sharing its trace ID.
- **Follow-up questions.** Click **Dig deeper** or ask your own, and new charts are added.
- **Built in the open.** Watch the OpenUI code being written, and hover over a chart to find its line.

![An error sample showing the services a request passed through and every log from its trace](docs/traces.png)

## Quick start

You need:

- [Node.js](https://nodejs.org) 22.18 or later, and [pnpm](https://pnpm.io)
- [Claude Code](https://code.claude.com), signed in (check with `claude -p "hello"`)
- A New Relic **User** API key (user menu → **API keys**; it starts with `NRAK-`)

```bash
pnpm install
pnpm dev
```

Open <http://127.0.0.1:3000> and paste in your New Relic key.

### Options

Optional. Set these in `.env.local`, then restart.

| Setting | Default | What it does |
|---|---|---|
| `DASHBOARD_MODEL` | `opus` | Claude model. `sonnet` may be faster. |
| `DASHBOARD_EFFORT` | `medium` | How hard Claude thinks: `low`, `medium` or `high`. |

## How it works

```mermaid
flowchart LR
    I[New Relic issue] --> A[Check which<br/>data exists]
    A --> B[Claude designs the<br/>dashboard in OpenUI Lang]
    B --> C[App runs each<br/>NRQL query]
    C --> D[OpenUI draws<br/>the dashboard]
    C --> E[Claude explains<br/>the likely cause]
    E --> D
```

**Claude is the brain, New Relic is the data, and [OpenUI](https://github.com/thesysdev/openui) is how it reaches the screen.** Claude writes short lines like this:

```
top = NrqlPanel("Top errors", "Separates one failure from many.", "SELECT count(*) FROM TransactionError FACET error.class", "donut")
```

The app runs the query as soon as the line is finished and OpenUI draws the chart, so the page fills in as it's written. If a query fails, Claude gets one chance to fix it.

## Your data

- **Your New Relic key** is held only in the local server's memory. It's never saved or sent to the AI.
- **Query results go to Anthropic** through Claude Code and count towards your Claude usage. Email addresses are masked.
- **Raw log lines are kept out** of what the AI receives. Text in other results, such as error messages, can be included.
- **The app listens only on your own computer** and gives Claude no tools. It isn't built to be hosted for other people.

## Limits

- It covers the period around the issue: from 30 minutes before it opened, to now or shortly after it closed.
- Following an error across services needs trace IDs in your logs. New Relic's *logs in context* adds them.
- The likely cause is a lead to check, not a verdict.

## Development

| Command | What it does |
|---|---|
| `pnpm dev` | Run the app locally |
| `pnpm test` | Run the unit tests |
| `pnpm build` | Build for production |
| `pnpm typecheck` | Check types (run `pnpm generate` first on a fresh copy) |

| File | What's in it |
|---|---|
| `src/lib/agent.ts` | Claude prompts, and the steps that build a dashboard |
| `src/lib/library.tsx` | The OpenUI components Claude can use |
| `src/lib/newrelic.ts` | New Relic access and the search for an issue's data |
| `src/lib/nrql.ts` | Query checks, and turning results into charts |
| `src/lib/insight.ts` | The findings under "What stands out" |
| `src/lib/traces.ts` | Error samples and trace flows |
| `src/lib/share.ts` | What the AI is allowed to see |

Built with Next.js, React, TypeScript, OpenUI and Claude Code.
