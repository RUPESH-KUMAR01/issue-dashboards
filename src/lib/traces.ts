// Pure logic for error samples: which trace each belongs to, and the path that request took.
import { quote, type QueryResult, type Row } from "./nrql.ts";

/** One error log, with every log and span that shares its trace. */
export type Sample = { log: Row; traceId: string | null; logs: QueryResult | null; spans: QueryResult | null };

export const LOG_FIELDS = "timestamp, level, log.level, severity, message, trace.id, traceId, trace_id, service.name, entity.name, appName, container_name, hostname";
export const HAS_TRACE = "(trace.id IS NOT NULL OR traceId IS NOT NULL OR trace_id IS NOT NULL OR message LIKE '%trace%id%')";

export const levelOf = (r: Row) => String(r.level ?? r["log.level"] ?? r.severity ?? "");
export const serviceOf = (r: Row) => String(r["service.name"] ?? r["entity.name"] ?? r.appName ?? r.container_name ?? r.hostname ?? "unknown");
export const failed = (r: Row) => /^(err|error|critical|fatal|severe)$/i.test(levelOf(r)) || Boolean(r["error.message"]) || String(r["otel.status_code"]).toUpperCase() === "ERROR" || (!levelOf(r) && /ERROR|Exception/.test(String(r.message ?? "")));

/** The trace ID attribute, or one written inside an unparsed message. */
export function traceIdOf(r: Row): string | null {
  const id = r["trace.id"] ?? r.traceId ?? r.trace_id ?? /trace[._-]?id\W{1,5}([0-9a-f-]{16,36})\b/i.exec(String(r.message ?? ""))?.[1];
  return id == null || /^[0-]*$/.test(String(id)) ? null : String(id);
}

/** Up to n errors from different traces, showing as many different messages as possible. */
export function pickSamples(rows: Row[], n = 5) {
  const ids = new Set<string>(), messages = new Set<string>();
  const fresh: { log: Row; traceId: string | null }[] = [], repeats: typeof fresh = [];
  for (const log of rows) {
    const traceId = traceIdOf(log);
    if (traceId && ids.has(traceId)) continue;
    if (traceId) ids.add(traceId);
    const message = String(log.message ?? "").replace(/[0-9a-f-]{8,}|\d+/gi, "#");
    (messages.has(message) ? repeats : fresh).push({ log, traceId });
    messages.add(message);
  }
  const hasTrace = (x: { traceId: string | null }) => Number(x.traceId !== null);
  return [...fresh, ...repeats].sort((a, b) => hasTrace(b) - hasTrace(a)).slice(0, n);
}

/** Not limited to the affected entity: the other services in the trace are the point. */
export function traceQueries(from: string, id: string) {
  const q = quote(id);
  return {
    logs: `SELECT ${LOG_FIELDS} FROM ${from} WHERE trace.id = ${q} OR traceId = ${q} OR trace_id = ${q}${id.length >= 16 ? ` OR message LIKE ${quote(`%${id}%`)}` : ""} LIMIT 500`,
    spans: `SELECT timestamp, name, entity.name, service.name, appName, duration.ms, error.message, otel.status_code FROM Span WHERE trace.id = ${q} LIMIT 500`,
  };
}

export const byTime = (rows: Row[]) => [...rows].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

/** Services in the order they first did something in this trace. */
export function flow(logs: Row[], spans: Row[]) {
  const steps = new Map<string, boolean>();
  for (const r of byTime([...logs, ...spans])) steps.set(serviceOf(r), (steps.get(serviceOf(r)) ?? false) || failed(r));
  return [...steps].map(([service, bad]) => ({ service, bad }));
}
