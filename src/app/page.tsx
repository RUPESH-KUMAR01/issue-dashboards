"use client";
import { ThemeProvider } from "@openuidev/dashboard-library";
import { Renderer } from "@openuidev/react-lang";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BuildEvent, Meta } from "@/lib/agent";
import { DashboardContext, diagnosisLibrary, library } from "@/lib/library";
import type { Issue, QueryResult } from "@/lib/nrql";
import type { Sample } from "@/lib/traces";

type Account = { id: number; name: string };
/** One generated dashboard: the first for an issue, or the answer to a follow-up question. */
type Turn = { id: number; question: string | null; phase: "building" | "explaining" | "done" | "error"; status: string; error: string; lang: string; results: Record<string, QueryResult>; meta: Meta | null; samples: Sample[] | null; diagnosis: string | null; citable: string[] };

function apply(turn: Turn, e: BuildEvent): Turn {
  switch (e.t) {
    case "status": return { ...turn, status: e.text };
    case "lang": return { ...turn, lang: e.text };
    case "result": return { ...turn, results: { ...turn.results, [e.key]: e.result } };
    case "meta": return { ...turn, meta: e.meta };
    case "samples": return { ...turn, samples: e.samples };
    case "built": return { ...turn, phase: "explaining" };
    case "diagnosis": return { ...turn, diagnosis: e.text, citable: e.citable };
    case "done": return { ...turn, phase: "done" };
    case "error": return { ...turn, phase: "error", error: e.message };
  }
}

async function readEvents(body: object, on: (e: BuildEvent) => void) {
  const res = await fetch("/api/dashboard", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? `Request failed (${res.status})`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "", ended = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop()!;
    for (const l of lines) { const e: BuildEvent = JSON.parse(l); on(e); ended ||= e.t === "done" || e.t === "error"; }
  }
  if (!ended) throw new Error("The connection was lost while building");
}

/** The program the AI wrote, line by line as it arrives. Hovering a panel marks its line. */
function Source({ turns, hover }: { turns: Turn[]; hover: string | null }) {
  const box = useRef<HTMLPreElement>(null);
  const lines = turns.flatMap((t) => [...(t.question ? [`# ${t.question}`] : []), ...`${t.lang}\n${t.diagnosis ?? ""}`.split("\n").filter(Boolean)]);
  const live = turns.some((t) => t.phase === "building" || t.phase === "explaining");
  useEffect(() => { if (live && box.current) box.current.scrollTop = box.current.scrollHeight; }, [live, lines.join("").length]);
  useEffect(() => { if (hover && !live) box.current?.querySelector(".hit")?.scrollIntoView({ block: "nearest" }); }, [hover, live]);
  return (
    <aside className="source" aria-label="OpenUI code">
      <h2>OpenUI code {live ? <span className="live">writing live</span> : null}</h2>
      <p className="hint">The AI wrote this page in OpenUI Lang. Hover a chart to find its line.</p>
      <pre ref={box} tabIndex={0}>{lines.map((l, i) => <span key={i} className={hover && l.includes(JSON.stringify(hover)) ? "hit" : undefined}>{l}{"\n"}</span>)}</pre>
    </aside>
  );
}

async function api<T>(url: string, body?: object): Promise<T> {
  const res = await fetch(url, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({ error: `Request failed (${res.status})` }));
  if (!res.ok) throw new Error(json.error);
  return json;
}

export default function Page() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [account, setAccount] = useState<number>();
  const [issues, setIssues] = useState<Issue[]>();
  const [selected, setSelected] = useState<string>();
  const [tabs, setTabs] = useState<Record<string, Turn[]>>({});
  const [source, setSource] = useState(true);
  const [hover, setHover] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const current = useRef<number>(undefined); // ignores answers for an account the user has left

  const keyInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);

  useEffect(() => {
    // Wipe a key that an earlier version of this form could put in the address bar.
    if (new URLSearchParams(location.search).has("key")) history.replaceState(null, "", location.pathname);
    setReady(true);
  }, []);

  async function build(account: number, issueId: string, question: string | null) {
    const id = nextId.current++;
    const blank: Turn = { id, question, phase: "building", status: "Starting", error: "", lang: "", results: {}, meta: null, samples: null, diagnosis: null, citable: [] };
    setTabs((all) => ({ ...all, [issueId]: question ? [...(all[issueId] ?? []), blank] : [blank] }));
    const on = (e: BuildEvent) => { if (current.current === account) setTabs((all) => ({ ...all, [issueId]: (all[issueId] ?? []).map((t) => (t.id === id ? apply(t, e) : t)) })); };
    try { await readEvents({ account, issueId, question }, on); }
    catch (e) { on({ t: "error", message: (e as Error).message }); }
  }

  function open(id: number, issueId: string) {
    setSelected(issueId);
    if (!tabs[issueId] || current.current !== id) void build(id, issueId, null);
  }

  async function load(id: number) {
    if (current.current !== id) { setTabs({}); setIssues(undefined); setSelected(undefined); }
    const fresh = current.current !== id;
    current.current = id;
    setAccount(id); setBusy(true); setError("");
    try {
      const found = await api<Issue[]>(`/api/issues?account=${id}`);
      if (current.current !== id) return;
      setIssues(found);
      const keep = !fresh && found.some((i) => i.issueId === selected);
      if (!keep) { if (found[0]) { setSelected(found[0].issueId); if (fresh || !tabs[found[0].issueId]) void build(id, found[0].issueId, null); } else setSelected(undefined); }
    } catch (e) { if (current.current === id) setError((e as Error).message); }
    finally { if (current.current === id) setBusy(false); }
  }

  async function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const key = keyInput.current!.value.trim();
    setBusy(true); setError("");
    try {
      const { accounts } = await api<{ accounts: Account[] }>("/api/connect", { key });
      setAccounts(accounts); setBusy(false);
      if (accounts.length === 1) void load(accounts[0].id);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }

  if (!accounts.length) return (
    <main className="connect">
      <h1>Sherlog</h1>
      <p>A dashboard for every issue. Connect New Relic to see issues from the last 30 minutes, each with a dashboard built for it.</p>
      {/* Until scripts load, the browser would submit this itself and put the key in the URL. So: no
          name on the input (nothing to submit), POST rather than GET, and disabled until ready. */}
      <form method="post" onSubmit={connect}>
        <label htmlFor="key">New Relic User API key</label>
        <input id="key" ref={keyInput} disabled={!ready} type="password" autoComplete="off" required placeholder="NRAK-…" />
        <button disabled={busy || !ready}>{!ready ? "Loading…" : busy ? "Connecting…" : "Connect"}</button>
      </form>
      {error ? <p role="alert" className="bad">{error}</p> : null}
      <p className="hint">The key stays in this app&apos;s local server memory. It is never saved or sent to the AI.</p>
    </main>
  );

  const issue = issues?.find((i) => i.issueId === selected);
  const turns = (selected && tabs[selected]) || [];
  const busyBuilding = turns.some((t) => t.phase === "building" || t.phase === "explaining");
  const ask = (question: string) => {
    if (!issue || !account || busyBuilding) return;
    void build(account, issue.issueId, question);
    setTimeout(() => document.querySelector(".turn:last-of-type")?.scrollIntoView({ behavior: "smooth" }), 100);
  };
  return (
    <main>
      <header>
        <h1>Issues</h1>
        {accounts.length > 1 ? (
          <select aria-label="Account" value={account ?? ""} onChange={(e) => load(Number(e.target.value))}>
            <option value="" disabled>Choose an account</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        ) : <span>{accounts[0].name}</span>}
        {account ? <button disabled={busy} onClick={() => load(account)}>{busy ? "Checking…" : "Refresh"}</button> : null}
      </header>
      {error ? <p role="alert" className="bad">{error} <button onClick={() => setAccounts([])}>Reconnect</button></p> : null}
      {issues && !issues.length ? <p className="empty">No issues in the last 30 minutes.</p> : null}
      <nav aria-label="Issues">
        {issues?.map((i) => (
          <button key={i.issueId} aria-current={i.issueId === selected ? "page" : undefined} title={i.title} onClick={() => open(account!, i.issueId)}>
            <span>{i.title}</span><small>{i.closed ? "Closed" : "Open"}</small>
          </button>
        ))}
      </nav>
      {issue ? (
        <div className={source ? "split" : undefined}>
          <section aria-busy={busyBuilding}>
            <button className="toggle" aria-pressed={source} onClick={() => setSource(!source)}>{source ? "Hide" : "Show"} OpenUI code</button>
            <h2>{issue.title}</h2>
            <p className="hint">{issue.condition}{issue.link ? <> <a href={issue.link} target="_blank" rel="noreferrer">Open in New Relic</a></> : null}</p>
            <ThemeProvider mode="light">
              {turns.map((t) => (
                <div key={t.id} className="turn">
                  {t.question ? <h2 className="question">{t.question}</h2> : null}
                  {t.phase === "building" || t.phase === "explaining" ? <p role="status" className="live">{t.status}…</p> : null}
                  {t.meta?.notes.map((n) => <p key={n} className="note">{n}</p>)}
                  <DashboardContext.Provider value={{ meta: t.meta, samples: t.samples, results: t.results, citable: t.citable, question: t.question, building: t.phase === "building", onHover: setHover }}>
                    {t.diagnosis ? <Renderer response={t.diagnosis} library={diagnosisLibrary} isStreaming={busyBuilding} onAction={(e) => ask(e.humanFriendlyMessage)} />
                      : t.phase === "done" ? <p className="note">There wasn't enough data for the AI to explain this. Anything it found is below.</p> : null}
                    {t.lang ? <Renderer response={t.lang} library={library} isStreaming={busyBuilding} onAction={(e) => ask(e.humanFriendlyMessage)} /> : null}
                  </DashboardContext.Provider>
                  {t.phase === "error" ? <p role="alert" className="bad">{t.error} {t.question ? null : <button onClick={() => build(account!, issue.issueId, null)}>Try again</button>}</p> : null}
                </div>
              ))}
            </ThemeProvider>
            <form className="ask" method="post" onSubmit={(e) => { e.preventDefault(); const q = String(new FormData(e.currentTarget).get("q")).trim(); if (q) { ask(q); e.currentTarget.reset(); } }}>
              <input name="q" aria-label="Ask about this issue" maxLength={500} autoComplete="off" placeholder="Ask about this issue, and OpenUI will build the answer" />
              <button disabled={busyBuilding}>Ask</button>
            </form>
          </section>
          {source ? <Source turns={turns} hover={hover} /> : null}
        </div>
      ) : null}
    </main>
  );
}
