"use client";
import { dashboardComponents } from "@openuidev/dashboard-library";
import { createLibrary, defineComponent, useIsStreaming, useTriggerAction } from "@openuidev/react-lang";
import { createContext, useContext, type ReactNode } from "react";
import { z } from "zod/v4";
import type { Meta } from "./agent";
import { byTime, failed, flow, levelOf, serviceOf, type Sample } from "./traces";
import { insight, type Insight } from "./insight";
import { facetOf, flatten, layout, metrics, toEdges, toSeries, VIEWS, type QueryResult, type Row, type View } from "./nrql";

export type DashboardData = { meta: Meta | null; samples: Sample[] | null; results: Record<string, QueryResult>; citable: string[]; building: boolean; question: string | null; onHover: (title: string | null) => void };
export const DashboardContext = createContext<DashboardData | null>(null);

// OpenUI's own dashboard charts, drawn here from query rows instead of from model output.
const part = (name: string) => dashboardComponents.find((c) => c.name === name)!.component as React.FC<any>;
const [Shell, Card, TimeSeries, Leaderboard, Table, Stat, Donut, Heatmap] = ["Dashboard", "Card", "TimeSeries", "Leaderboard", "Table", "Stat", "Donut", "Heatmap"].map(part);
const node = (typeName: string, props: object) => ({ type: "element", typeName, props, partial: false });
const asIs = (x: ReactNode) => x;

const clock = (seconds: number, long: boolean) =>
  new Date(seconds * 1000).toLocaleString([], long ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
const text = (v: unknown) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

function ServiceMap({ rows }: { rows: Row[] }) {
  const edges = toEdges(rows);
  const nodes = layout(edges);
  const at = new Map(nodes.map((n) => [n.name, { x: 20 + n.col * 300, y: 20 + n.row * 84 }]));
  const width = Math.max(...nodes.map((n) => n.col)) * 300 + 240;
  const height = Math.max(...nodes.map((n) => n.row)) * 84 + 100;
  const errors = (n: string) => Math.max(0, ...edges.filter((e) => e.to === n).map((e) => e.errors));
  return (
    <div className="scroll">
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width, maxWidth: width }} role="img"
        aria-label={edges.map((e) => `${e.from} calls ${e.to}, ${e.calls} calls, ${e.errors.toFixed(1)}% errors`).join("; ")}>
        <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8z" fill="context-stroke" /></marker></defs>
        {edges.filter((e) => e.from !== e.to).map((e) => {
          const a = at.get(e.from)!, b = at.get(e.to)!;
          // A call back to the same or an earlier column bows underneath, so loops stay visible.
          const d = b.x > a.x ? `M${a.x + 200} ${a.y + 28} L${b.x - 4} ${b.y + 28}` : `M${a.x + 100} ${a.y + 56} Q${(a.x + b.x) / 2 + 100} ${Math.max(a.y, b.y) + 110} ${b.x + 100} ${b.y + 60}`;
          return <path key={`${e.from}>${e.to}`} d={d} fill="none" stroke={e.errors > 0 ? "#c82c37" : "#8a8a8a"} strokeWidth="1.6" markerEnd="url(#arrow)"><title>{`${e.calls} calls, ${e.errors.toFixed(1)}% errors`}</title></path>;
        })}
        {nodes.map((n) => {
          const { x, y } = at.get(n.name)!, bad = errors(n.name);
          return (
            <g key={n.name}>
              <title>{n.name}</title>
              <rect x={x} y={y} width="200" height="56" rx="10" fill="#fff" stroke={bad > 0 ? "#c82c37" : "#c4c4c4"} strokeWidth={bad > 0 ? 2.5 : 1.5} />
              <text x={x + 100} y={y + (bad > 0 ? 24 : 33)} textAnchor="middle" fontSize="14">{n.name.length > 24 ? n.name.slice(0, 23) + "…" : n.name}</text>
              {bad > 0 ? <text x={x + 100} y={y + 43} textAnchor="middle" fontSize="12" fill="#c82c37">{bad.toFixed(1)}% errors</text> : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Chart({ view, rows, format, threshold }: { view: View; rows: Row[]; format?: string; threshold?: number | null }) {
  const names = metrics(rows);
  if (view === "line" || view === "area") {
    const { times, series } = toSeries(rows);
    const long = times.length > 1 && times[times.length - 1] - times[0] > 86_400;
    return <TimeSeries renderNode={asIs} props={{ labels: times.map((t) => clock(t, long)), series: series.map((x) => node("Series", x)), type: view, curve: "linear", format, references: threshold != null ? [node("Reference", { value: threshold, label: "Threshold" })] : [] }} />;
  }
  if (view === "heatmap") return <Heatmap renderNode={asIs} props={{ rows: rows.map((r) => facetOf(r).join(", ")), columns: rows.map((r) => clock(Number(r.beginTimeSeconds), false)), values: rows.map((r) => flatten(r)[names[0]] ?? null), format }} />;
  if (view === "donut") return <Donut renderNode={asIs} props={{ labels: rows.map((r) => facetOf(r).join(", ")), values: rows.map((r) => flatten(r)[names[0]] ?? 0), format }} />;
  if (view === "bars") return <div className="bars" style={{ height: Math.min(440, rows.length * 56 + 60) }}><Leaderboard renderNode={asIs} props={{ labels: rows.map((r) => facetOf(r).join(", ")), values: rows.map((r) => flatten(r)[names[0]] ?? 0), format }} /></div>;
  if (view === "stat") return <Stat renderNode={asIs} props={{ value: flatten(rows[0])[names[0]] ?? null, format }} />;
  if (view === "map") return <ServiceMap rows={rows} />;
  const flat = rows.map(flatten);
  if (view === "logs") return (
    <div className="logs" tabIndex={0} role="region" aria-label="Log lines">
      {flat.map((r, i) => (
        <div key={i}><time>{r.timestamp ? new Date(Number(r.timestamp)).toLocaleTimeString() : ""}</time> <b>{text(r.level ?? r["log.level"] ?? r.severity)}</b> {text(r.message) || text(r)}</div>
      ))}
    </div>
  );
  const keys = [...new Set(flat.flatMap(Object.keys))].filter((k) => k !== "facet" || !flat.some((r) => Object.keys(r).length > names.length + 1));
  return <Table renderNode={asIs} props={{ columns: keys.map((k) => node("Column", {
    label: k,
    values: flat.map((r) => k === "timestamp" ? new Date(Number(r[k])).toLocaleString() : typeof r[k] === "number" ? r[k] : text(r[k])),
    kind: names.includes(k) ? "number" : "text", format: names.includes(k) ? format : undefined,
  })) }} />;
}

const anchor = (title: string) => `panel-${title.replace(/\W+/g, "-")}`;
const shortClock = (seconds: number) => clock(seconds, Date.now() / 1000 - seconds > 86_400);
const explain = (data: DashboardData, view: View, result?: QueryResult, format?: string, threshold?: number | null): Insight | null =>
  !result || result.error ? null : insight(view, result.rows, result.nrql, { opened: data.meta?.opened ?? 0, clock: shortClock, threshold, operator: data.meta?.operator }, format);

type PanelProps = { title: string; why: string; view: View; result?: QueryResult; width?: string; format?: string; threshold?: number | null; finding?: Insight | null; nrql?: string };
function Panel({ title, why, view, result, width, format, threshold, finding, nrql }: PanelProps) {
  const ask = useTriggerAction(), streaming = useIsStreaming(), data = useContext(DashboardContext);
  const body = !result ? <p className="running" role="status">Running this query…</p>
    : result.error ? <p className="bad">This query failed: {result.error}</p>
    : !result.rows.length ? <p className="empty">No data for this period.</p>
    : <Chart view={view} rows={result.rows} format={format} threshold={threshold} />;
  return (
    <div id={anchor(title)} className={width === "full" || view === "map" ? "panel wide" : "panel"} onMouseEnter={() => data?.onHover(title)} onMouseLeave={() => data?.onHover(null)}>
      <Card renderNode={asIs} props={{ title, subtitle: why, width: "full", content: [
        finding ? <p key="finding" className={finding.notable ? "finding notable" : "finding"}>{finding.text}</p> : null,
        <div key="body" className="panel-body">{body}</div>,
        result ? <Nrql key="nrql" result={result} /> : nrql ? <pre key="nrql">{nrql}</pre> : null,
        result?.rows.length ? <button key="ask" className="dig" disabled={streaming || data?.building} onClick={() => ask(`Dig deeper into "${title}". What explains it?`)}>Dig deeper</button> : null,
      ] }} />
    </div>
  );
}

const Nrql = ({ result }: { result: QueryResult }) => (
  <details><summary>NRQL {result.error ? null : <span className="ok">✓ ran, {result.rows.length} {result.rows.length === 1 ? "row" : "rows"}</span>}</summary><pre>{result.nrql}</pre></details>
);

const ms = (r: Row) => new Date(Number(r.timestamp)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 } as Intl.DateTimeFormatOptions);

function Trace({ log, traceId, logs, spans }: Sample) {
  if (!traceId || !logs || !spans) return <p className="empty">This log has no trace ID, so New Relic can&apos;t link it to the rest of its request. Turning on logs in context for this service adds one.</p>;
  const steps = flow(logs.rows, spans.rows);
  const isSample = (r: Row) => r.timestamp === log.timestamp && r.message === log.message;
  return (
    <>
      <p className="hint">Trace <code>{traceId}</code></p>
      {steps.length ? <><h4>Flow</h4><ol className="flow" aria-label="Services in order of first activity">{steps.map((s) => <li key={s.service} className={s.bad ? "bad" : undefined}>{s.service}{s.bad ? " (error)" : ""}</li>)}</ol>
        <p className="hint">Services in the order they first appear in this trace{spans.rows.length ? "." : ", from logs only because no spans were found."}</p></> : null}
      <h4>{logs.rows.length >= 500 ? "Latest 500 logs" : `${logs.rows.length} ${logs.rows.length === 1 ? "log" : "logs"}`} in this trace</h4>
      {logs.error ? <p className="bad">This query failed: {logs.error}</p> : null}
      <div className="logs" tabIndex={0} role="region" aria-label={`Logs in trace ${traceId}`}>
        {byTime(logs.rows).map((r, i) => <div key={i} className={isSample(r) ? "this" : undefined}><time>{ms(r)}</time> <i>{serviceOf(r)}</i> <b className={failed(r) ? undefined : "calm"}>{levelOf(r)}</b> {text(r.message)}{isSample(r) ? <em> ← this error</em> : null}</div>)}
      </div>
      <Nrql result={logs} /><Nrql result={spans} />
    </>
  );
}

function Samples({ samples }: { samples: Sample[] | null }) {
  return (
    <div className="panel wide"><Card renderNode={asIs} props={{ title: "Error samples", subtitle: "Open an error to see every log from the same request.", width: "full", content: [
      samples ? null : <p key="wait" className="running" role="status">Following errors to their traces…</p>,
      samples && !samples.length ? <p key="none" className="empty">No error samples could be read.</p> : null,
      ...(samples ?? []).map((s, i) => (
        <details key={i} className="sample" open={i === 0}>
          <summary><time>{ms(s.log)}</time> <i>{serviceOf(s.log)}</i> {text(s.log.message)}</summary>
          <Trace {...s} />
        </details>
      )),
    ] }} /></div>
  );
}

const panelProps = z.object({
  title: z.string(),
  why: z.string().describe("One sentence: what this tells the reader about the issue"),
  nrql: z.string().describe("Without SINCE or UNTIL"),
  view: z.enum(VIEWS).exclude(["logs"]), // the Logs panel is always added by the app
  width: z.enum(["half", "full"]).optional(),
  format: z.enum(["number", "compact", "percent", "ms", "duration"]).optional().describe("percent: already 0-100. duration: seconds. ms: milliseconds"),
});
const resultOf = (data: DashboardData | null, p: { view: string; nrql: string }): QueryResult | undefined => data?.results[`${p.view}|${p.nrql}`];

const NrqlPanel = defineComponent({
  name: "NrqlPanel",
  description: "One chart and the NRQL query that fills it. The query is run for you; never write its results.",
  props: panelProps,
  component: function NrqlPanelView({ props }) {
    const data = useContext(DashboardContext);
    const result = resultOf(data, props);
    return <Panel {...props} result={result} finding={data && explain(data, props.view, result, props.format)} />;
  },
});

type PanelNode = { props: z.infer<typeof panelProps> };
const hasData = (data: DashboardData, node: PanelNode) => data.building || Boolean(resultOf(data, node.props)?.rows.length && !resultOf(data, node.props)?.error);
const listOf = <T,>(x: unknown): T[] => (Array.isArray(x) ? x.filter(Boolean) : []);

const Section = defineComponent({
  name: "Section",
  description: "One question about the issue, and the panels that answer it.",
  props: z.object({ question: z.string(), panels: z.array(NrqlPanel.ref) }),
  component: function SectionView({ props, renderNode }) {
    const data = useContext(DashboardContext);
    const shown = data ? listOf<PanelNode>(props.panels).filter((n) => hasData(data, n)) : [];
    if (!shown.length && !data?.building) return null;
    return <section className="group"><h3>{props.question}</h3><div className="grid">{renderNode(shown)}</div></section>;
  },
});

const IssueDashboard = defineComponent({
  name: "IssueDashboard",
  description: "The root. Holds the Sections, most important first.",
  props: z.object({ children: z.array(Section.ref) }),
  component: function IssueDashboardView({ props, renderNode }) {
    const data = useContext(DashboardContext);
    if (!data) return null;
    const { meta } = data;
    const nodes = listOf<{ props: { panels: unknown } }>(props.children).flatMap((s) => listOf<PanelNode>(s.props.panels));
    const quiet = data.building ? [] : nodes.filter((n) => !hasData(data, n));
    const alert = meta?.alert && explain(data, "line", meta.alert, undefined, meta.threshold);
    const logs = meta?.logs && explain(data, "logs", meta.logs.result);
    const found = data.building ? [] : [
      ...(alert?.notable ? [{ title: "The alert", text: alert.text }] : []),
      ...nodes.flatMap(({ props: p }) => { const x = explain(data, p.view, resultOf(data, p), p.format); return x?.notable ? [{ title: p.title, text: x.text }] : []; }),
      ...(logs?.notable && meta?.logs?.related ? [{ title: meta.logs.title, text: logs.text }] : []),
    ];
    return (
      <Shell renderNode={asIs} props={{ children: [
        <div key="all">
          {data.building || data.question ? null : (
            <section className="summary" aria-label="Summary">
              <h3>What stands out</h3>
              {meta?.entities.length || meta?.opened ? <p className="hint">{meta.entities.length ? `Affects ${meta.entities.slice(0, 3).join(", ")}. ` : ""}{meta.opened ? `Opened at ${shortClock(meta.opened / 1000)}.` : ""}</p> : null}
              {found.length ? <ol>{found.map((f, i) => <li key={i}><b>{f.title}.</b> {f.text}</li>)}</ol>
                : <p>Nothing unusual shows up in the data we could find for this issue.</p>}
              <p className="hint">Calculated from the query results below. These are leads to check, not a confirmed cause.</p>
            </section>
          )}
          {meta?.alert ? <section className="group"><h3>What triggered it?</h3><div className="grid"><Panel title="The alert" why="The alert's own query." view="line" width="full" result={meta.alert} threshold={meta.threshold} finding={alert} /></div></section> : null}
          {renderNode(props.children)}
          {meta?.logs ? <section className="group"><h3>What do the logs say?</h3><div className="grid"><Panel title={meta.logs.title} why={meta.logs.why} view="logs" width="full" result={meta.logs.result} finding={logs} />{meta.hasErrorLogs ? <Samples samples={data.samples} /> : null}</div></section> : null}
          {quiet.length ? (
            <details className="quiet"><summary>{quiet.length} {quiet.length === 1 ? "check" : "checks"} returned no data or failed</summary>
              {quiet.map(({ props: p }, i) => { const r = resultOf(data, p); return <div key={i}><b>{p.title}</b>: {r?.error ? `failed (${r.error})` : "no data"}{r ? <Nrql result={r} /> : null}</div>; })}
            </details>
          ) : null}
        </div>,
      ] }} />
    );
  },
});

const Diagnosis = defineComponent({
  name: "Diagnosis",
  description: "A plain-language explanation of the issue's likely cause, with the panels that support it.",
  props: z.object({
    headline: z.string().describe("The likely cause in one sentence, or that the data does not show one"),
    cause: z.string().describe("Two or three sentences: how the evidence leads there"),
    confidence: z.enum(["low", "medium", "high"]),
    evidence: z.array(z.object({ panel: z.string(), says: z.string() })),
    nextSteps: z.array(z.string()),
    followUps: z.array(z.string()).describe("Questions the reader could ask next"),
  }),
  component: function DiagnosisView({ props }) {
    const data = useContext(DashboardContext), ask = useTriggerAction(), streaming = useIsStreaming();
    const evidence = (props.evidence ?? []).filter((e) => data?.citable.includes(e?.panel)); // drop citations of panels that don't exist
    return (
      <section className="diagnosis" aria-label="Likely cause">
        <p className="hint">{data?.question ? "Answer" : "Likely cause"}, written by AI · {evidence.length ? props.confidence : "low"} confidence</p>
        <h3>{props.headline}</h3>
        <p>{props.cause}</p>
        <div className="grid">
          <div><h4>Evidence</h4>{evidence.length ? <ul>{evidence.map((e, i) => <li key={i}><a href={`#${anchor(e.panel)}`}>{e.panel}</a>: {e.says}</li>)}</ul> : <p>The AI did not point to a specific chart, so treat this as a guess.</p>}</div>
          <div><h4>What to do next</h4><ol>{(props.nextSteps ?? []).map((s, i) => <li key={i}>{s}</li>)}</ol></div>
        </div>
        {props.followUps?.length ? <div className="chips">{props.followUps.map((q, i) => <button key={i} disabled={streaming || data?.building} onClick={() => ask(q)}>{q}</button>)}</div> : null}
      </section>
    );
  },
});

export const library = createLibrary({ root: "IssueDashboard", components: [IssueDashboard, Section, NrqlPanel, Diagnosis] });
export const diagnosisLibrary = createLibrary({ root: "Diagnosis", components: [Diagnosis] });
