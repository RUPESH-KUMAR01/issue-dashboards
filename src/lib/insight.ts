// Turns query rows into one plain sentence. Pure arithmetic: no AI, so it cannot invent a number.
import { facetOf, flatten, metrics, toEdges, toSeries, type Row, type View } from "./nrql.ts";

export type Insight = { text: string; notable: boolean };
export type Context = { opened: number; clock: (seconds: number) => string; threshold?: number | null; operator?: string };

export function fmt(v: number, format?: string): string {
  const n = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: Math.abs(x) < 10 ? 2 : Math.abs(x) < 1000 ? 1 : 0 });
  return format === "percent" ? `${n(v)}%` : format === "ms" ? `${n(v)} ms` : format === "duration" ? (Math.abs(v) < 1 ? `${n(v * 1000)} ms` : `${n(v)} s`) : n(v);
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function line(rows: Row[], c: Context, format?: string): Insight | null {
  const { times, series } = toSeries(rows);
  if (c.threshold != null) {
    const below = /<|below/i.test(c.operator ?? "");
    const limit = c.threshold;
    const breaches = (v: number | null) => v != null && (below ? v < limit : v > limit);
    const breached = series.filter((s) => s.values.some(breaches));
    if (!breached.length) return { text: `No reading passed the alert threshold of ${fmt(limit, format)} at this chart's resolution.`, notable: false };
    const extreme = (s: (typeof series)[number]) => { const v = s.values.filter((x) => x != null); return below ? Math.min(...v) : Math.max(...v); };
    const s = breached.sort((a, b) => (below ? extreme(a) - extreme(b) : extreme(b) - extreme(a)))[0];
    const latest = s.values.findLast((v) => v != null)!;
    return { notable: true, text: `${series.length > 1 ? `${s.name}: ` : ""}Went ${below ? "below" : "above"} the alert threshold of ${fmt(limit, format)} at ${c.clock(times[s.values.findIndex(breaches)])}, reaching ${fmt(extreme(s), format)}. The latest reading is ${fmt(latest, format)}, ${breaches(latest) ? "still past the threshold" : "back within the threshold"}.` };
  }
  const changes = series.flatMap((s) => {
    const pick = (after: boolean) => s.values.filter((v, i): v is number => v != null && times[i] * 1000 >= c.opened === after);
    const before = pick(false), after = pick(true);
    if (before.length < 3 || after.length < 3) return [];
    const a = median(before), b = median(after);
    return [{ name: s.name, a, b, size: a === b ? 1 : Math.min(a, b) <= 0 ? Infinity : Math.max(a / b, b / a) }];
  }).sort((x, y) => y.size - x.size);
  if (!changes.length) return null;
  const { name, a, b, size } = changes[0];
  const who = series.length > 1 ? `${name}: ` : "";
  if (size < 1.3) return { text: series.length > 1 ? "No line changed much after the issue opened." : `Steady at about ${fmt(b, format)}; it did not change much after the issue opened.`, notable: false };
  return { notable: size >= 1.5, text: `${who}${b > a ? "Rose" : "Fell"} from about ${fmt(a, format)} to ${fmt(b, format)} after the issue opened${size !== Infinity && b > a && size >= 2 ? ` (${fmt(size)}×)` : ""}.` };
}

function bars(rows: Row[], nrql: string, format?: string): Insight | null {
  const key = metrics(rows)[0];
  const items = rows.map((r) => ({ name: facetOf(r).join(", "), v: Number(flatten(r)[key] ?? 0) })).sort((a, b) => b.v - a.v);
  const [top, next] = items;
  if (!top || top.v <= 0) return null;
  if (!next) return { text: `${top.name} is the only result, at ${fmt(top.v, format)}.`, notable: true };
  // Shares only make sense for things that add up, unlike averages or percentages.
  if (/SELECT\s+(count|sum)\s*\(/i.test(nrql)) {
    const total = items.reduce((t, i) => t + i.v, 0), share = (top.v / total) * 100;
    return { text: `${top.name} accounts for ${share.toFixed(0)}% of the results shown (${fmt(top.v, format)} of ${fmt(total, format)}).`, notable: share >= 50 };
  }
  const ratio = next.v > 0 ? top.v / next.v : Infinity;
  return { text: `${top.name} is highest at ${fmt(top.v, format)}${ratio >= 2 && ratio !== Infinity ? `, ${fmt(ratio)}× the next` : ""}.`, notable: ratio >= 2 };
}

function map(rows: Row[]): Insight | null {
  const worst = toEdges(rows).sort((a, b) => b.errors - a.errors)[0];
  if (!worst || !metrics(rows).some((n) => /err/i.test(n))) return null; // errors weren't measured, so say nothing about them
  return worst.errors >= 1
    ? { text: `${fmt(worst.errors)}% of calls from ${worst.from} to ${worst.to} are failing (${fmt(worst.calls)} calls seen).`, notable: true }
    : { text: "None of the service calls seen are failing at a notable rate.", notable: false };
}

/** Groups log lines that differ only in ids and numbers. */
function logs(rows: Row[]): Insight | null {
  const groups = new Map<string, { n: number; sample: string }>();
  for (const r of rows) {
    if (typeof r.message !== "string" || !r.message.trim()) continue;
    const sample = r.message.trim().split("\n")[0].slice(0, 140);
    const key = sample.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|0x[0-9a-f]+|[0-9a-f]{16,}|\d+/gi, "#");
    const g = groups.get(key) ?? { n: 0, sample };
    g.n++; groups.set(key, g);
  }
  const top = [...groups.values()].sort((a, b) => b.n - a.n)[0];
  if (!top || top.n < 3) return null;
  return { text: `Most repeated message, ${top.n} of the latest ${rows.length} lines: “${top.sample}”`, notable: top.n / rows.length >= 0.2 };
}

export function insight(view: View, rows: Row[], nrql: string, c: Context, format?: string): Insight | null {
  if (!rows.length) return null;
  return view === "line" || view === "area" ? line(rows, c, format) : view === "bars" || view === "donut" ? bars(rows, nrql, format) : view === "map" ? map(rows) : view === "logs" ? logs(rows) : null;
}
