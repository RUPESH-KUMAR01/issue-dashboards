import assert from "node:assert/strict";
import test from "node:test";
import { shareable } from "./share.ts";

const p = (view: any, nrql: string, rows: any[]) => shareable({ title: "T", view, nrql, result: { nrql, rows } }, null);

test("log text is never shared", () => {
  const rows = [{ facet: "secret text", count: 1 }];
  assert.equal(p("logs", "SELECT message FROM Log", [{ message: "secret" }]), null);
  assert.equal(p("bars", "SELECT count(*) FROM Log FACET message", rows), null);
  assert.equal(p("bars", "FROM Log_app SELECT count(*) FACET message", rows), null);
  assert.equal(p("table", "SELECT * FROM Span, Log", rows), null);
  assert.equal(p("line", "SELECT count(*) FROM Log FACET message TIMESERIES", [{ ...rows[0], beginTimeSeconds: 1 }]), null);
  assert.ok(p("donut", "SELECT count(*) FROM Log FACET level LIMIT 10 SINCE 1 UNTIL 2", rows));
  assert.ok(p("donut", "SELECT count(*) FROM Log FACET level SINCE 1 UNTIL 2", rows));
  assert.equal(p("bars", "SELECT count(*) FROM Log FACET level, message LIMIT 10", rows), null);
  assert.equal(p("table", "SELECT count(*) FROM Log FACET level", [{ level: "ERROR", message: "secret" }]), null);
  assert.equal(p("stat", "SELECT latest(message) FROM Log", [{ x: "secret" }]), null);
  assert.ok(p("line", "SELECT count(*) FROM Log TIMESERIES", [{ beginTimeSeconds: 1, count: 2 }]));
  assert.ok(p("bars", "SELECT count(*) FROM Transaction WHERE x = 'Log' FACET name", rows));
});

test("email addresses are masked", () => {
  const out = JSON.stringify(p("table", "SELECT user FROM Transaction", [{ user: "jo@example.com" }]));
  assert.ok(!out.includes("jo@") && out.includes("[email]"));
});

test("failed and empty results are not shared", () => assert.equal(p("stat", "SELECT 1", []), null));
