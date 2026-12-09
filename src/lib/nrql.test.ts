import assert from "node:assert/strict";
import test from "node:test";
import { checkView, groupIssues, layout, metrics, quote, toEdges, toSeries, withWindow } from "./nrql.ts";

test("window is appended, and the model cannot override it", () => {
  assert.equal(withWindow("SELECT count(*) FROM Log;", 1, 2), "SELECT count(*) FROM Log SINCE 1 UNTIL 2");
  assert.throws(() => withWindow("SELECT count(*) FROM Log since 1 day ago", 1, 2));
  assert.throws(() => withWindow("SELECT count(*) FROM Log COMPARE WITH 1 day ago", 1, 2));
  assert.throws(() => withWindow("DROP TABLE x", 1, 2));
  assert.ok(withWindow("SELECT * FROM Log WHERE message LIKE '%it\\'s down since noon%'", 1, 2));
});

test("made-up constants are rejected", () => {
  assert.throws(() => withWindow("SELECT count(*) AS calls, 0 AS errorRate FROM Span", 1, 2), /constant/);
  assert.throws(() => withWindow("FROM Span SELECT 5 AS x", 1, 2), /constant/);
  assert.ok(withWindow("SELECT percentile(duration, 95) AS p95, count(*) AS n FROM Transaction", 1, 2));
});

test("quote escapes string literals", () => assert.equal(quote("a'b\\"), "'a\\'b\\\\'"));

test("one tab per issue, showing its latest event", () => {
  const out = groupIssues([
    { issueId: "a", event: "activate", timestamp: 1, title: "A", issueLink: "javascript:alert(1)" },
    { issueId: "a", event: "close", timestamp: 3, title: "A", issueLink: "https://one.newrelic.com/x" },
    { issueId: "b", event: "activate", timestamp: 2, title: "B" },
  ]);
  assert.deepEqual(out.map((i) => [i.issueId, i.closed, i.link]), [["a", true, "https://one.newrelic.com/x"], ["b", false, ""]]);
});

test("views are checked against the result shape", () => {
  assert.match(checkView("line", [{ count: 1 }])!, /TIMESERIES/);
  assert.match(checkView("bars", [{ count: 1 }])!, /FACET/);
  assert.match(checkView("map", [{ facet: "a", count: 1 }])!, /two/);
  assert.match(checkView("stat", [{ facet: "a", count: 1 }, { facet: "b", count: 1 }])!, /single/);
  assert.equal(checkView("map", [{ facet: ["a", "b"], calls: 1 }]), null);
  assert.equal(checkView("line", []), null);
  assert.equal(checkView("stat", [{ "average.duration": null }]), null);
});

test("faceted time series line up, with gaps as null", () => {
  const { times, series } = toSeries([
    { facet: "x", beginTimeSeconds: 10, endTimeSeconds: 20, count: 1 },
    { facet: "x", beginTimeSeconds: 20, endTimeSeconds: 30, count: 2 },
    { facet: "y", beginTimeSeconds: 20, endTimeSeconds: 30, count: 9 },
  ]);
  assert.deepEqual(times, [10, 20]);
  assert.deepEqual(series, [{ name: "x", values: [1, 2] }, { name: "y", values: [null, 9] }]);
});

test("percentiles count as metrics", () => assert.deepEqual(metrics([{ "percentile.duration": { "95": 1.2 } }]), ["percentile.duration 95"]));

test("service map survives call loops", () => {
  const edges = toEdges([{ facet: ["a", "b"], calls: 5, errorRate: 2 }, { facet: ["b", "a"], calls: 1, errorRate: 0 }, { facet: ["a", "a"], calls: 1, errorRate: 0 }]);
  assert.deepEqual(edges[0], { from: "a", to: "b", calls: 5, errors: 2 });
  assert.deepEqual(layout(edges), [{ name: "a", col: 0, row: 0 }, { name: "b", col: 1, row: 0 }]);
});
