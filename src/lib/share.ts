// What the AI may see of the query results. Raw log lines never leave this app.
import { insight } from "./insight.ts";
import { facetOf, flatten, isTimed, toEdges, toSeries, type QueryResult, type Row, type View } from "./nrql.ts";

export type Shared = { title: string; view: View; nrql: string; format?: string; result: QueryResult; threshold?: number | null; operator?: string };

const readsLogs = (nrql: string) => /\bFROM\b[^;]*?\bLog(_\w+)?\b/i.test(nrql.replace(/'(?:\\.|[^'\\])*'/g, "''"));
const clean = (v: unknown): unknown =>
  typeof v === "number" ? Number(v.toPrecision(5))
  : typeof v === "string" ? v.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]").slice(0, 200)
  : Array.isArray(v) ? v.slice(0, 10).map(clean) : v && typeof v === "object" ? "[object]" : v;
const cleanRow = (r: Row) => Object.fromEntries(Object.entries(flatten(r)).map(([k, v]) => [k, clean(v)]));

export function shareable(p: Shared, opened: number | null) {
  if (p.result.error || !p.result.rows.length || p.view === "logs") return null;
  // Counting logs is fine; anything else built from logs could contain their text.
  if (readsLogs(p.nrql)) {
    const facet = /\bFACET\s+([\s\S]*?)(?:\s+(?:LIMIT|TIMESERIES|ORDER)\b|$)/i.exec(p.nrql)?.[1];
    const counts = /\bSELECT\s+(count|percentage|rate)\s*\(/i.test(p.nrql);
    if (!counts || p.result.rows.some((r) => "message" in r) || (facet && !/^(level|log\.level|severity|hostname|service\.name|entity\.name)$/i.test(facet.replace(/`|\s+SINCE[\s\S]*$/gi, "").trim()))) return null;
  }
  const rows = p.result.rows;
  let data: unknown;
  if (isTimed(p.view)) {
    const { times, series } = toSeries(rows), start = (opened ?? times[0] * 1000) / 1000, step = Math.ceil(times.length / 40);
    const thin = <T,>(xs: T[]) => xs.filter((_, i) => i % step === 0);
    data = { minutesFromOpening: thin(times).map((t) => Math.round((t - start) / 60)), series: series.slice(0, 8).map((s) => ({ name: clean(s.name), values: thin(s.values).map(clean) })) };
  } else if (p.view === "map") data = toEdges(rows).slice(0, 30).map((e) => ({ from: clean(e.from), to: clean(e.to), calls: e.calls, errorPercent: clean(e.errors) }));
  else if (p.view === "bars" || p.view === "donut") data = rows.slice(0, 15).map((r) => ({ name: clean(facetOf(r).join(", ")), ...cleanRow(r) }));
  else data = rows.slice(0, 15).map(cleanRow);
  // Times are given relative to the opening, since the reader's time zone is unknown here.
  const clock = (s: number) => {
    const m = Math.round((s - (opened ?? s * 1000) / 1000) / 60);
    return m === 0 ? "about the time the issue opened" : `about ${Math.abs(m)} minutes ${m > 0 ? "after" : "before"} the issue opened`;
  };
  const found = insight(p.view, rows, p.nrql, { opened: opened ?? 0, clock, threshold: p.threshold, operator: p.operator }, p.format)?.text;
  return { panel: p.title, query: clean(p.nrql), unit: p.format, calculated: found && clean(found), data };
}
