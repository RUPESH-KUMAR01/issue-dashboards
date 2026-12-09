import assert from "node:assert/strict";
import { test } from "node:test";
import { flow, pickSamples, traceIdOf, traceQueries } from "./traces.ts";

test("trace IDs come from attributes or the message", () => {
  assert.equal(traceIdOf({ "trace.id": "a1" }), "a1");
  assert.equal(traceIdOf({ trace_id: "b2" }), "b2");
  assert.equal(traceIdOf({ message: 'failed {"trace_id": "4bf92f3577b34da6a3ce929d0e0e4736"}' }), "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(traceIdOf({ message: "no ids here" }), null);
  assert.equal(traceIdOf({ "trace.id": "00000000000000000000000000000000" }), null);
});

test("samples are distinct traces, different messages first, traced first", () => {
  const rows = [{ message: "x" }, { message: "timeout 1", "trace.id": "a" }, { message: "timeout 2", "trace.id": "b" }, { message: "again", "trace.id": "a" }, { message: "reset", "trace.id": "c" }];
  assert.deepEqual(pickSamples(rows, 3).map((s) => s.traceId), ["a", "c", "b"]);
  assert.deepEqual(pickSamples(rows).map((s) => s.traceId), ["a", "c", "b", null]);
});

test("queries escape the ID and only search messages for long IDs", () => {
  assert.match(traceQueries("Log", "a'b").logs, /trace\.id = 'a\\'b'/);
  assert.doesNotMatch(traceQueries("Log", "7").logs, /LIKE/);
});

test("flow lists services by first activity and marks failures", () => {
  assert.deepEqual(flow([{ timestamp: 3, "service.name": "pay", level: "ERROR" }, { timestamp: 2, "service.name": "cart", level: "INFO" }], [{ timestamp: 1, "entity.name": "web" }, { timestamp: 4, "entity.name": "cart" }]),
    [{ service: "web", bad: false }, { service: "cart", bad: false }, { service: "pay", bad: true }]);
});
