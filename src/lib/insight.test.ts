import assert from "node:assert/strict";
import test from "node:test";
import { insight, type Context } from "./insight.ts";

const c: Context = { opened: 100_000, clock: (s) => `t${s}` };
const ts = (vals: (number | null)[]) => vals.map((v, i) => ({ beginTimeSeconds: 70 + i * 10, v }));

test("a line is compared before and after the issue opened", () => {
  assert.deepEqual(insight("line", ts([1, 1, 1, 14, 14, 14]), "", c, "percent"), { notable: true, text: "Rose from about 1% to 14% after the issue opened (14×)." });
  assert.equal(insight("line", ts([10, 10, 10, 10, 11, 10]), "", c)!.notable, false);
  assert.match(insight("line", ts([9, 9, 9, 0, 0, 0]), "", c)!.text, /^Fell from about 9 to 0/);
  assert.equal(insight("line", ts([1, 9]), "", c), null); // too little data to compare
});

test("the alert line reports when the threshold was crossed, in either direction", () => {
  const up = insight("line", ts([1, 1, 1, 8, 14, 3]), "", { ...c, threshold: 5, operator: ">" })!;
  assert.match(up.text, /above the alert threshold of 5 at t100, reaching 14\. The latest reading is 3, back within/);
  assert.match(insight("line", ts([9, 2, 2, null]), "", { ...c, threshold: 5, operator: "below" })!.text, /below .* still past/);
  assert.equal(insight("line", ts([1, 1]), "", { ...c, threshold: 5 })!.notable, false);
});

test("shares are only given for values that add up", () => {
  const rows = [{ facet: "A", x: 90 }, { facet: "B", x: 10 }];
  assert.match(insight("bars", rows, "SELECT count(*) FROM T FACET x", c)!.text, /^A accounts for 90%/);
  assert.match(insight("bars", rows, "SELECT average(x) FROM T FACET x", c)!.text, /^A is highest at 90, 9× the next/);
});

test("the worst service call is named", () => {
  assert.match(insight("map", [{ facet: ["a", "b"], calls: 10, errorRate: 0 }, { facet: ["a", "c"], calls: 40, errorRate: 31 }], "", c)!.text, /^31% of calls from a to c are failing/);
  assert.equal(insight("map", [{ facet: ["a", "b"], calls: 10, errorRate: 0 }], "", c)!.notable, false);
});

test("log lines differing only by number are grouped", () => {
  const rows = [1, 2, 3].map((n) => ({ message: `timeout after ${n}ms` }));
  assert.match(insight("logs", [...rows, { message: "other" }], "", c)!.text, /3 of the latest 4 lines: “timeout after 1ms”/);
  assert.equal(insight("logs", [{ message: "a" }], "", c), null);
});
