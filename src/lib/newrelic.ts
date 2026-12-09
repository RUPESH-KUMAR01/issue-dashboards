import { HAS_TRACE, LOG_FIELDS } from "./traces";
import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";
import { groupIssues, quote, type Row } from "./nrql";

export class AppError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export const handle = (fn: (req: Request) => Promise<unknown>) => async (req: Request) => {
  try { return Response.json(await fn(req)); }
  catch (e) {
    if (!(e instanceof AppError)) console.error(e);
    return Response.json({ error: e instanceof AppError ? e.message : "Something went wrong on the server" }, { status: e instanceof AppError ? e.status : 500 });
  }
};

type Session = { key: string; url: string; accounts: { id: number; name: string }[]; seen: Map<string, { ctx: Awaited<ReturnType<typeof investigate>>; lang: string }> };
// shortcut: keys live in this process's memory, so a restart means reconnecting; use a real session store before hosting this.
const sessions: Map<string, Session> = ((globalThis as any).__nrSessions ??= new Map());
// NERDGRAPH_URL lets a test point at a fake New Relic.
const REGIONS = process.env.NERDGRAPH_URL ? [process.env.NERDGRAPH_URL] : ["https://api.newrelic.com/graphql", "https://api.eu.newrelic.com/graphql"];

async function graphql(s: Pick<Session, "key" | "url">, query: string, variables: object = {}): Promise<any> {
  let res: Response;
  try {
    res = await fetch(s.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "API-Key": s.key, "Nerd-Graph-Unsafe-Experimental-Opt-In": "AiIssues" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch { throw new AppError("Could not reach New Relic", 502); }
  if (res.status === 401 || res.status === 403) throw new AppError("New Relic rejected this API key", 401);
  const body = await res.json().catch(() => null);
  if (!body) throw new AppError(`New Relic returned status ${res.status}`, 502);
  if (body.errors?.length) throw new AppError(String(body.errors[0].message), 400);
  return body.data;
}

export async function connect(key: string) {
  let last: unknown;
  for (const url of REGIONS) {
    try {
      const accounts = (await graphql({ key, url }, "{ actor { accounts { id name } } }"))?.actor?.accounts;
      if (!accounts?.length) throw new AppError("This key can't see any accounts. Use a User key (it starts with NRAK-).", 401);
      const id = randomUUID();
      sessions.set(id, { key, url, accounts, seen: new Map() });
      (await cookies()).set("nr_session", id, { httpOnly: true, sameSite: "strict", path: "/" });
      return { accounts };
    } catch (e) { last = e; }
  }
  throw last;
}

export async function session(accountId: number): Promise<Session> {
  const s = sessions.get((await cookies()).get("nr_session")?.value ?? "");
  if (!s) throw new AppError("Connect New Relic again", 401);
  if (!s.accounts.some((a) => a.id === accountId)) throw new AppError("This key can't see that account", 403);
  return s;
}

export async function runNrql(s: Pick<Session, "key" | "url">, accountId: number, nrql: string): Promise<Row[]> {
  const d = await graphql(s, "query($id: Int!, $q: Nrql!) { actor { account(id: $id) { nrql(query: $q, timeout: 30) { results } } } }", { id: accountId, q: nrql });
  return d?.actor?.account?.nrql?.results ?? [];
}

export const listIssues = async (s: Session, accountId: number) =>
  groupIssues(await runNrql(s, accountId, "SELECT timestamp, issueId, event, title, issueLink, conditionName FROM NrAiIssue SINCE 30 minutes ago LIMIT MAX"));

const EVENTS = ["Transaction", "TransactionError", "Span", "SystemSample", "ProcessSample", "StorageSample", "NetworkSample", "ContainerSample", "K8sContainerSample", "K8sPodSample", "PageView", "JavaScriptError", "AjaxRequest", "SyntheticCheck"];

// Apps spell levels differently, and unparsed logs have none at all.
const IS_ERROR = `(lower(level) IN ('error', 'err', 'critical', 'fatal', 'severe') OR lower(log.level) IN ('error', 'err', 'critical', 'fatal', 'severe') OR lower(severity) IN ('error', 'err', 'critical', 'fatal', 'severe') OR message LIKE '%ERROR%' OR message LIKE '%Exception%')`;
const NAME_ATTRIBUTES = ["entity.name", "service.name", "appName", "app.name", "hostname", "host", "container_name", "k8s.deployment.name"];

/** Finds the issue's logs, from the closest match outwards. Many accounts ship logs that aren't linked to an entity. */
async function findLogs(s: Pick<Session, "key" | "url">, accountId: number, guids: string[], names: string[], window: string) {
  const types = await runNrql(s, accountId, `SHOW EVENT TYPES${window}`).catch((e) => { if (e.status === 401) throw e; return [] as Row[]; });
  const from = ["Log", ...types.map((t) => String(t.eventType)).filter((t) => /^Log_\w+$/.test(t))].join(", ");
  const scopes: [string, string][] = [];
  if (guids.length) scopes.push(["Logs New Relic links to the affected entity.", `(entity.guid IN (${guids.map(quote).join(", ")}) OR ${guids.map((g) => `entity.guids LIKE ${quote(`%${g}%`)}`).join(" OR ")})`]);
  if (names.length) {
    scopes.push(["Not linked to the entity in New Relic, so matched by its name.", `(${NAME_ATTRIBUTES.map((a) => `${a} IN (${names.map(quote).join(", ")})`).join(" OR ")})`]);
    scopes.push(["Not linked to the entity in New Relic, so these are logs that mention its name.", `(${names.map((n) => `message LIKE ${quote(`%${n}%`)}`).join(" OR ")})`]);
  }
  scopes.push(["No logs match the affected entity, so these are from the whole account and may be unrelated.", ""]);

  const query = (filter: string) => `SELECT timestamp, level, log.level, severity, hostname, message FROM ${from}${filter ? ` WHERE ${filter}` : ""} LIMIT 100`;
  for (const [why, filter] of scopes) {
    const count = (await runNrql(s, accountId, `SELECT count(*) AS total, filter(count(*), WHERE ${IS_ERROR}) AS errors FROM ${from}${filter ? ` WHERE ${filter}` : ""}${window}`))[0];
    if (!count?.total) continue;
    const keys = (await runNrql(s, accountId, `SELECT keyset() FROM ${from}${filter ? ` WHERE ${filter}` : ""}${window}`).catch(() => []))[0]?.allKeys as string[] | undefined;
    return {
      title: count.errors ? "Error logs" : "Logs", why, related: filter !== "",
      nrql: query([filter, count.errors ? IS_ERROR : ""].filter(Boolean).join(" AND ")),
      // Errors that can be followed to the rest of their request.
      traced: count.errors ? `SELECT ${LOG_FIELDS} FROM ${from} WHERE ${[filter, IS_ERROR, HAS_TRACE].filter(Boolean).join(" AND ")} LIMIT 200` : null, from,
      available: { from, filter: filter && `WHERE ${filter}`, attributes: keys?.slice(0, 120) ?? ["timestamp", "message"] },
    };
  }
  return { title: "Logs", why: "New Relic has no logs anywhere in this account for this period.", related: false, nrql: query(""), traced: null, from, available: null };
}

/** Everything the agent needs to choose panels: what broke, when, and which data exists. */
export async function investigate(s: Pick<Session, "key" | "url">, accountId: number, issueId: string) {
  const notes: string[] = [];
  const d = await graphql(s, `query($id: Int!, $ids: [ID!]) { actor { account(id: $id) { aiIssues { issues(filter: {ids: $ids}) { issues {
    title priority state createdAt closedAt entityGuids entityNames entityTypes incidentIds } } } } } }`, { id: accountId, ids: [issueId] })
    .catch((e) => { if (e.status === 401) throw e; console.error("aiIssues:", e.message); return null; });
  const issue = d?.actor?.account?.aiIssues?.issues?.issues?.[0];
  if (!issue) notes.push("New Relic returned no details for this issue, so this covers the whole account for the last hour.");

  const now = Date.now();
  const begin = (issue?.createdAt ?? now - 30 * 60_000) - 30 * 60_000;
  const end = Math.min(now, issue?.closedAt ? issue.closedAt + 10 * 60_000 : now);
  const window = ` SINCE ${begin} UNTIL ${end}`;

  const incidentIds: string[] = (issue?.incidentIds ?? []).slice(0, 50);
  const incidents = !incidentIds.length ? [] : await runNrql(s, accountId,
    `SELECT timestamp, title, conditionName, nrqlQuery, operator, threshold, entity.guid, entity.name, entity.type FROM NrAiIncident WHERE incidentId IN (${incidentIds.map(quote).join(", ")})${window} LIMIT 50`)
    .catch((e) => { console.error("NrAiIncident:", e.message); notes.push("The alert's incidents could not be read."); return [] as Row[]; });

  const guids = [...new Set([...(issue?.entityGuids ?? []), ...incidents.map((i) => i["entity.guid"])].filter(Boolean).map(String))].slice(0, 5);
  if (issue && !guids.length) notes.push("This issue names no entity, so panels cover the whole account.");
  const list = guids.map(quote).join(", ");
  const scope = (event: string) => !guids.length ? "" : event === "Span" ? ` WHERE entity.guid IN (${list})` : ` WHERE entityGuid IN (${list})`;

  const available: Record<string, unknown> = {};
  const failed: string[] = [];
  await Promise.all([
    ...EVENTS.map(async (e) => {
      const keys = (await runNrql(s, accountId, `SELECT keyset() FROM ${e}${scope(e)}${window}`))[0]?.allKeys as string[] | undefined;
      if (keys?.length) available[e] = { filter: scope(e).trim(), attributes: keys.slice(0, 120) };
    }),
    (async () => {
      const filter = guids.length ? ` WHERE entity.guid IN (${list})` : "";
      const names = (await runNrql(s, accountId, `SELECT uniques(metricName, 100) AS names FROM Metric${filter}${window}`))[0]?.names as string[] | undefined;
      if (names?.length) available.Metric = { filter: filter.trim(), metricNames: names };
    })(),
  ].map((p, i) => p.catch((e) => { if (e.status === 401) throw e; failed.push(EVENTS[i] ?? "Metric"); })));
  const names = [...new Set([...(issue?.entityNames ?? []), ...incidents.map((i) => i["entity.name"])].filter(Boolean).map(String))].slice(0, 5);
  const logs = await findLogs(s, accountId, guids, names, window).catch((e) => {
    if (e.status === 401) throw e;
    return { title: "Logs", why: `The log search failed: ${e.message}`, related: false, nrql: "SELECT timestamp, level, message FROM Log LIMIT 100", traced: null, from: "Log", available: null };
  });
  if (logs.available) available.Log = logs.available;
  if (failed.length) notes.push(`Could not check for data in: ${failed.join(", ")}.`);

  const alert = incidents.find((i) => i.nrqlQuery);
  return {
    begin, end, notes, available, logs, opened: issue?.createdAt ?? null as number | null,
    alertNrql: alert ? String(alert.nrqlQuery) : null,
    threshold: typeof alert?.threshold === "number" ? alert.threshold : null,
    issue: {
      titles: (issue?.title ?? []).slice(0, 5), priority: issue?.priority, state: issue?.state,
      entities: { guids, names: issue?.entityNames, types: issue?.entityTypes },
      conditions: [...new Set(incidents.map((i) => i.conditionName))], operator: alert?.operator,
    },
  };
}
