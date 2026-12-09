import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { createParser, generateSystemPrompt, type LibrarySpec } from "@openuidev/lang-core";
import spec from "@/generated/spec.json";
import { AppError, investigate, runNrql, session } from "./newrelic";
import { shareable, type Shared } from "./share";
import { pickSamples, traceQueries, type Sample } from "./traces";
import { checkView, withWindow, type QueryResult, type View } from "./nrql";

const all = spec as unknown as LibrarySpec & { schema: any };
/** The part of the component library one prompt may use. */
const only = (root: string, names: string[]): LibrarySpec & { schema: any } => {
  const keep = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => names.includes(k)));
  return { root, components: keep(all.components) as LibrarySpec["components"], schema: { ...all.schema, properties: keep(all.schema.properties), $defs: keep(all.schema.$defs), required: names } };
};
const library = only("IssueDashboard", ["IssueDashboard", "Section", "NrqlPanel"]);
const parser = createParser(library.schema, library.root);
const diagnosisLibrary = only("Diagnosis", ["Diagnosis"]);
const diagnosisParser = createParser(diagnosisLibrary.schema, "Diagnosis");

const diagnosisSystem = generateSystemPrompt({
  library: diagnosisLibrary,
  promptOptions: {
    preamble: "You are a senior site reliability engineer. Explain to an on-call engineer, in plain English, the likeliest cause of this New Relic issue from the query results given.",
    additionalRules: [
      "Output only openui-lang: root = Diagnosis(...).",
      "Use only facts in the data. Every evidence item names a panel exactly as given and quotes its numbers. Do not invent numbers, services or events, and do not give clock times.",
      "Things happening together is not proof. Say high confidence only when several panels point to the same cause. If the data does not show a cause, say so plainly in cause, use low confidence, and make nextSteps say what to check.",
      "Short, plain sentences. No jargon the data does not use. nextSteps are 2 to 4 concrete checks or actions, safest first; never suggest anything destructive as a first step. followUps are 2 or 3 short questions the reader could ask next that New Relic data could answer.",
      "If a question is given, the headline answers it directly.",
    ],
    examples: ['root = Diagnosis("Checkout fails because calls to payments time out", "Most failures are timeouts, and nearly a third of calls to payments fail, so payments is the likely source.", "medium", [{panel: "Service map", says: "31% of calls from checkout to payments fail"}, {panel: "Top errors", says: "PaymentTimeout is 412 of 473 errors"}], ["Check the health of payments and its recent deployments", "If payments is slow, consider turning off checkout retries"], ["Which payment endpoints are slowest?", "Did a deployment happen before this?"])'],
  },
});

const system = generateSystemPrompt({
  library,
  promptOptions: {
    preamble: "You are a site reliability engineer. Given one New Relic issue, build the dashboard an on-call engineer needs to find its cause.",
    additionalRules: [
      "Output only openui-lang. The root is IssueDashboard holding 2 to 4 Sections; together they hold 4 to 8 NrqlPanels. Use nothing else: no Query, no variables, no written-in numbers. Define each Section right before its panels, one statement per line.",
      "Design the layout for this issue. Each Section asks one specific question in plain words that its panels answer, in the order an engineer would ask: how bad is it, what is failing, why. Never use generic titles such as Overview or Metrics. Vary the charts to suit the data.",
      "Choose panels for this specific issue. Errors: error rate, top errors, service map. Latency: percentiles, slowest transactions, database time, service map. Host or container: the resource over time, top processes. Leave out anything that does not help explain this issue.",
      "Use only event types listed under available, only their listed attributes, and always apply that event type's filter. An event type that is not listed has no data.",
      "The raw log lines are already shown, so never list log messages. When Log is available, a count of logs over time or by a Log attribute may still help. Read logs FROM exactly what its from value says.",
      "Never write SINCE, UNTIL or COMPARE WITH: the time range is added for you.",
      'view must fit the query. "line": TIMESERIES AUTO, optionally FACET. "area": like line, for volumes. "bars": FACET with one numeric value, for rankings. "donut": FACET with count or sum, few parts of a whole. "heatmap": FACET with TIMESERIES AUTO, one numeric value, to spot which item went bad when. "stat": one number, no FACET, no TIMESERIES. "table": any rows. "map": FROM Span, FACET exactly two attributes, caller then callee.',
      'When Span is available and dependencies could matter, include one "map" panel with two values named calls and errorRate, filtered to outgoing calls, e.g. SELECT count(*) AS calls, percentage(count(*), WHERE error.message IS NOT NULL) AS errorRate FROM Span WHERE ... AND span.kind = \'client\' FACET entity.name, server.address. If Span lists no error attribute, leave errorRate out; never select a constant. Use whichever callee attribute is listed (server.address, peer.hostname, db.system).',
      "Attribute names containing anything but letters, digits, dots or underscores need backticks. Give values readable names with AS. Do not repeat the alert query; it is already shown.",
      "why is one plain sentence on what this panel tells the reader about this issue. Do not claim a cause: you have not seen the data.",
    ],
    examples: [
      `root = IssueDashboard([bad, what])
bad = Section("Are requests still failing?", [rate])
rate = NrqlPanel("Failing requests", "Shows when failures began and whether they continue.", "SELECT percentage(count(*), WHERE error IS true) AS 'Error rate' FROM Transaction WHERE entityGuid IN ('ABC') TIMESERIES AUTO", "line", "full", "percent")
what = Section("Is it one error or many?", [top, when])
top = NrqlPanel("Top errors", "Separates one failure from many.", "SELECT count(*) FROM TransactionError WHERE entityGuid IN ('ABC') FACET error.class LIMIT 10", "donut", "half", "number")
when = NrqlPanel("Errors over time", "Shows which error appeared first.", "SELECT count(*) FROM TransactionError WHERE entityGuid IN ('ABC') FACET error.class TIMESERIES AUTO", "heatmap", "half", "number")`,
    ],
  },
});

type Message = { role: "system" | "user" | "assistant"; content: string };
/** Models sometimes wrap programs in a code fence; keep only the program. */
const program = (text: string) => text.split("\n").filter((l) => !/^\s*```/.test(l)).join("\n").trim();

/** Runs the Claude CLI already signed in on this computer. It gets no tools: it only writes OpenUI Lang. */
async function generate(messages: Message[], onText: (lang: string) => void = () => {}): Promise<string> {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const prompt = messages.filter((m) => m.role !== "system").map((m) => (m.role === "assistant" ? `You wrote this earlier:\n${m.content}` : m.content)).join("\n\n");
  const claude = spawn("claude", ["-p", "--model", process.env.DASHBOARD_MODEL || "opus", "--effort", process.env.DASHBOARD_EFFORT || "medium", "--system-prompt", system,
    "--tools", "", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--output-format", "stream-json", "--verbose", "--include-partial-messages"],
    { cwd: tmpdir(), timeout: 180_000 });
  const failed = new Promise<never>((_, reject) => claude.once("error", (e: NodeJS.ErrnoException) =>
    reject(new AppError(e.code === "ENOENT" ? "Install Claude Code so that the claude command works, then restart the app" : "Claude could not start", 500))));
  const closed = new Promise<void>((done) => claude.once("close", () => done()));
  let errors = "";
  claude.stderr.on("data", (d) => { errors = (errors + d).slice(-500); });
  claude.stdin.on("error", () => {}); // it exited early; the result below says why
  claude.stdin.end(prompt);

  const read = async () => {
    let text = "", result: { is_error?: boolean; result?: string } | undefined;
    for await (const line of createInterface({ input: claude.stdout })) {
      if (!line.startsWith("{")) continue;
      const e = JSON.parse(line);
      if (e.type === "stream_event" && e.event.delta?.type === "text_delta") { text += e.event.delta.text; onText(program(text)); }
      if (e.type === "result") result = e;
    }
    await closed;
    if (!result || result.is_error) {
      console.error("Claude:", result?.result ?? errors);
      throw new AppError(/log ?in|authenticat/i.test(result?.result ?? errors) ? "Claude is signed out. Run claude in a terminal and sign in." : result?.result ? `Claude stopped: ${result.result.slice(0, 200)}` : "Claude did not respond", 502);
    }
    return program(result.result || text);
  };
  const lang = await Promise.race([read(), failed]);
  if (!lang) throw new AppError("Claude returned an empty answer", 502);
  return lang;
}

type PanelProps = { title: string; view: View; nrql: string; format?: string };
const keyOf = (p: PanelProps) => `${p.view}|${p.nrql}`;
const panelsIn = (lang: string): PanelProps[] =>
  ((parser.parse(lang).root?.props.children ?? []) as any[])
    .flatMap((s) => (s?.typeName === "Section" && Array.isArray(s.props.panels) ? s.props.panels : []))
    .filter((p) => p?.typeName === "NrqlPanel" && !p.partial).map((p) => p.props).slice(0, 12);

export type Meta = { hasErrorLogs: boolean; opened: number | null; operator?: string; threshold: number | null; entities: string[]; notes: string[]; logs: { title: string; why: string; related: boolean; result: QueryResult } | null; alert: QueryResult | null };
/** Sent to the browser one per line while a dashboard is being built. */
export type BuildEvent =
  | { t: "status"; text: string } | { t: "lang"; text: string } | { t: "result"; key: string; result: QueryResult }
  | { t: "meta"; meta: Meta } | { t: "samples"; samples: Sample[] } | { t: "built" } | { t: "diagnosis"; text: string | null; citable: string[] } | { t: "done" } | { t: "error"; message: string };

export async function buildDashboard(s: Awaited<ReturnType<typeof session>>, accountId: number, issueId: string, question: string | null, send: (e: BuildEvent) => void) {
  const memory = `${accountId}|${issueId}`;
  const past = question ? s.seen.get(memory) : undefined;
  if (question && !past) throw new AppError("Build this issue's dashboard first");
  if (!past) send({ t: "status", text: "Reading the issue and checking which data exists" });
  const ctx = past?.ctx ?? await investigate(s, accountId, issueId);

  const run = async (nrql: string, view: View): Promise<QueryResult> => {
    let full = nrql;
    try {
      full = withWindow(nrql, ctx.begin, ctx.end);
      const rows = await runNrql(s, accountId, full);
      return { nrql: full, rows, error: checkView(view, rows) ?? undefined };
    } catch (e) {
      if (e instanceof AppError && e.status === 401) throw e;
      return { nrql: full, rows: [], error: (e as Error).message };
    }
  };

  const operator = ctx.issue.operator ? String(ctx.issue.operator) : undefined;
  const alertNrql = ctx.alertNrql && (/\bTIMESERIES\b/i.test(ctx.alertNrql) ? ctx.alertNrql : `${ctx.alertNrql} TIMESERIES AUTO`);
  const [alert, logRows] = question ? [null, null] : await Promise.all([alertNrql ? run(alertNrql, "line") : null, run(ctx.logs.nrql, "logs")]);
  send({ t: "meta", meta: {
    hasErrorLogs: Boolean(logRows && ctx.logs.traced),
    opened: ctx.opened, operator, threshold: ctx.threshold, entities: ctx.issue.entities.names ?? [], notes: question ? [] : ctx.notes, alert,
    logs: logRows && { title: ctx.logs.title, why: ctx.logs.why, related: ctx.logs.related, result: logRows },
  } });

  // Shown to the reader only; never sent to the AI.
  const samples = (async () => {
    if (!logRows || !ctx.logs.traced) return;
    const traced = await run(ctx.logs.traced, "logs");
    send({ t: "samples", samples: await Promise.all(pickSamples(traced.rows.length ? traced.rows : logRows.rows).map(async (x): Promise<Sample> => {
      if (!x.traceId) return { ...x, logs: null, spans: null };
      const q = traceQueries(ctx.logs.from, x.traceId);
      const [logs, spans] = await Promise.all([run(q.logs, "logs"), run(q.spans, "table")]);
      return { ...x, logs, spans };
    })) });
  })().catch((e) => { console.error("Samples:", e.message); send({ t: "samples", samples: [] }); });

  // Each query runs once, as soon as the AI finishes writing its panel.
  const running = new Map<string, Promise<QueryResult>>();
  const start = (p: PanelProps) => {
    const key = keyOf(p);
    if (!running.has(key)) {
      const result = run(p.nrql, p.view);
      running.set(key, result);
      result.then((r) => send({ t: "result", key, result: r }), () => {}); // a rejection is handled where results are awaited
    }
    return running.get(key)!;
  };
  const check = async (lang: string) => {
    const panels = panelsIn(lang);
    const results = await Promise.all(panels.map(start));
    const problems = panels.length ? panels.flatMap((p, i) => (results[i].error ? [`"${p.title}": ${results[i].error}`] : []))
      : ["No valid NrqlPanel was found. The shape is root = IssueDashboard([section]), section = Section(question, [panel]), panel = NrqlPanel(...)"];
    return { lang, panels, results, problems };
  };

  send({ t: "status", text: "Designing the dashboard with OpenUI" });
  const messages: Message[] = [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify({ issue: ctx.issue, alertQuery: ctx.alertNrql, available: ctx.available }) },
    ...(past ? [{ role: "assistant" as const, content: past.lang }, { role: "user" as const, content: `The engineer now asks: ${JSON.stringify(question)}. Return an IssueDashboard with 1 or 2 new Sections, 1 to 4 panels, that answer only this. Do not repeat panels already shown.` }] : []),
  ];
  let best = await check(await generate(messages, (lang) => {
    send({ t: "lang", text: lang });
    panelsIn(lang.slice(0, lang.lastIndexOf("\n") + 1)).forEach(start); // whole lines only
  }));
  if (best.problems.length) {
    send({ t: "status", text: `Fixing ${best.problems.length} ${best.problems.length === 1 ? "query" : "queries"} that didn't work` });
    const retry = await generate([...messages, { role: "assistant", content: best.lang },
      { role: "user", content: `Some panels failed. Return the whole corrected dashboard:\n${best.problems.join("\n")}` }])
      .then(check).catch((e) => { if (e.status === 401) throw e; return null; });
    if (retry?.panels.length && (!best.panels.length || retry.problems.length <= best.problems.length)) best = retry;
  }
  if (!best.panels.length) throw new AppError("The AI could not build a dashboard for this. Try again.", 502);
  send({ t: "lang", text: best.lang });
  send({ t: "built" });
  s.seen.set(memory, { ctx, lang: past ? `${past.lang}\n\n${best.lang}` : best.lang });

  send({ t: "status", text: question ? "Answering from the results" : "Explaining what the results mean" });
  const shared: Shared[] = [
    ...(alert ? [{ title: "The alert", view: "line" as View, nrql: alert.nrql, result: alert, threshold: ctx.threshold, operator }] : []),
    ...best.panels.map((p, i) => ({ ...p, result: best.results[i] })),
  ];
  const evidence = shared.flatMap((p) => shareable(p, ctx.opened) ?? []);
  // The dashboard is useful without an explanation, so failing to get one must not lose it.
  const citable = evidence.map((e) => e.panel);
  const diagnosis = !evidence.length ? null : await generate([
    { role: "system", content: diagnosisSystem },
    { role: "user", content: JSON.stringify({ issue: ctx.issue, question, panels: evidence }) },
  ], (text) => send({ t: "diagnosis", text, citable })).then((text) => (diagnosisParser.parse(text).root?.typeName === "Diagnosis" ? text : null)).catch((e) => { console.error("Diagnosis:", e.message); return null; });
  send({ t: "diagnosis", text: diagnosis, citable });
  await samples;
  send({ t: "done" });
}
