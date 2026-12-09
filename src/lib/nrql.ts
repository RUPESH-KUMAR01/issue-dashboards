// Pure NRQL logic: what may run, and how result rows become charts.
export type Row = Record<string, unknown>;
export const VIEWS = ["stat", "line", "area", "bars", "donut", "heatmap", "table", "logs", "map"] as const;
export type View = (typeof VIEWS)[number];
export const isTimed = (view: View) => view === "line" || view === "area" || view === "heatmap";
export type QueryResult = { nrql: string; rows: Row[]; error?: string };

export const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** The server owns the time range, so every panel covers the same period. */
export function withWindow(nrql: string, begin: number, end: number): string {
  const q = nrql.trim().replace(/;$/, "");
  const bare = q.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`/g, "''");
  if (q.length > 4000) throw new Error("Query is too long");
  if (!/^(SELECT|FROM)\b/i.test(bare)) throw new Error("Query must start with SELECT or FROM");
  if (/\b(SINCE|UNTIL|COMPARE\s+WITH)\b/i.test(bare)) throw new Error("Remove SINCE, UNTIL and COMPARE WITH; the time range is added for you");
  if (/(^SELECT|,)\s*'?-?[\d.]+'?\s+AS\b/i.test(bare) || /\bSELECT\s+-?[\d.]+\s+AS\b/i.test(bare)) throw new Error("Select real data, not a made-up constant");
  return `${q} SINCE ${begin} UNTIL ${end}`;
}

/** One entry per issue, newest event first. */
export function groupIssues(rows: Row[]) {
  const seen = new Map<string, Row>();
  for (const r of [...rows].sort((a, b) => Number(b.timestamp) - Number(a.timestamp))) {
    if (typeof r.issueId === "string" && !seen.has(r.issueId)) seen.set(r.issueId, r);
  }
  return [...seen.values()].map((r) => ({
    issueId: String(r.issueId),
    title: String(r.title ?? r.conditionName ?? "Untitled issue"),
    condition: r.conditionName ? String(r.conditionName) : "",
    link: /^https:\/\//.test(String(r.issueLink)) ? String(r.issueLink) : "",
    closed: /^clos/i.test(String(r.event)),
  }));
}
export type Issue = ReturnType<typeof groupIssues>[number];

/** NRQL nests percentiles ({"percentile.duration": {"95": 1.2}}); lift them to plain columns. */
export function flatten(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (v && typeof v === "object" && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) out[`${k} ${k2}`] = v2;
    else out[k] = v;
  }
  return out;
}

const META = ["beginTimeSeconds", "endTimeSeconds", "timestamp"];
export const facetOf = (r: Row): string[] => (r.facet == null ? [] : Array.isArray(r.facet) ? r.facet : [r.facet]).map((f) => String(f ?? "unknown"));
export function metrics(rows: Row[]): string[] {
  const keys = new Set<string>();
  for (const r of rows) for (const [k, v] of Object.entries(flatten(r))) if (typeof v === "number" && !META.includes(k)) keys.add(k);
  return [...keys];
}

/** Why these rows can't be drawn as this view, or null. No rows is a valid answer. */
export function checkView(view: View, rows: Row[]): string | null {
  if (!rows.length) return null;
  if (view === "table" || view === "logs") return null;
  if (!metrics(rows).length && rows.some((r) => Object.values(flatten(r)).some((v) => v !== null && !Object.is(v, r.facet)))) return `"${view}" needs a numeric result`;
  if (isTimed(view) && rows[0].beginTimeSeconds === undefined) return `"${view}" needs TIMESERIES in the query`;
  if (view === "heatmap" && !facetOf(rows[0]).length) return '"heatmap" needs FACET';
  if (!isTimed(view) && rows[0].beginTimeSeconds !== undefined) return `"${view}" must not use TIMESERIES`;
  if (view === "stat" && rows.length !== 1) return '"stat" needs a single row: remove FACET';
  if ((view === "bars" || view === "donut") && !facetOf(rows[0]).length) return `"${view}" needs FACET`;
  if (view === "map" && facetOf(rows[0]).length !== 2) return '"map" needs FACET caller, callee (exactly two attributes)';
  return null;
}

export function toSeries(rows: Row[]) {
  const names = metrics(rows);
  const times = [...new Set(rows.map((r) => Number(r.beginTimeSeconds)))].sort((a, b) => a - b);
  const at = new Map(times.map((t, i) => [t, i]));
  const series = new Map<string, (number | null)[]>();
  for (const raw of rows) {
    const r = flatten(raw);
    const facet = facetOf(raw).join(", ");
    for (const m of names) {
      const name = !facet ? m : names.length > 1 ? `${facet} ${m}` : facet;
      if (!series.has(name)) series.set(name, times.map(() => null));
      if (typeof r[m] === "number") series.get(name)![at.get(Number(raw.beginTimeSeconds))!] = r[m];
    }
  }
  return { times, series: [...series].map(([name, values]) => ({ name, values })) };
}

/** Service map edges. The first metric is call volume; one named like "error" is the failure rate. */
export function toEdges(rows: Row[]) {
  const names = metrics(rows);
  const err = names.find((n) => /err/i.test(n));
  const calls = names.find((n) => n !== err);
  return rows.map((raw) => {
    const r = flatten(raw);
    const [from, to] = facetOf(raw);
    return { from, to, calls: calls ? Number(r[calls] ?? 0) : 0, errors: err ? Number(r[err] ?? 0) : 0 };
  });
}

/** Columns left to right by distance from the callers. Safe when services call each other in loops. */
export function layout(edges: { from: string; to: string }[]) {
  const nodes = [...new Set(edges.flatMap((e) => [e.from, e.to]))];
  const called = new Set(edges.filter((e) => e.from !== e.to).map((e) => e.to));
  const col = new Map<string, number>();
  const visit = (start: string) => {
    if (col.has(start)) return;
    col.set(start, 0);
    for (const queue = [start]; queue.length; ) {
      const n = queue.shift()!;
      for (const e of edges) if (e.from === n && !col.has(e.to)) { col.set(e.to, col.get(n)! + 1); queue.push(e.to); }
    }
  };
  nodes.filter((n) => !called.has(n)).forEach(visit);
  nodes.forEach(visit); // only reached by pure loops
  const used = new Map<number, number>();
  return nodes.map((name) => {
    const c = col.get(name)!, row = used.get(c) ?? 0;
    used.set(c, row + 1);
    return { name, col: c, row };
  });
}
