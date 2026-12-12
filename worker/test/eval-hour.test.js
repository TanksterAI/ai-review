import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

test("EVAL_HOUR_UTC moves the evaluation's start to one other hour of the benchmark's cron, and a value that is not an hour changes nothing", async () => {
  const mk = (started) => ({ EVAL_STATE: { idFromName: (n) => n, get: () => ({ fetch: async (_u, init) => { started.push(JSON.parse(init.body)); return new Response(JSON.stringify({ started: true })); } }) } });
  const run = async (event, e) => { const waits = []; await worker.scheduled(event, e, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits); };
  const at = (h) => ({ cron: "53 * * * *", scheduledTime: Date.UTC(2026, 11, 12, h, 53) });
  const moved = [];
  const e14 = { ...mk(moved), EVAL_HOUR_UTC: "14" };
  await run(at(14), e14);
  assert.equal(moved.length, 1, "starts at 14:53");
  await run(at(1), e14);
  await run(at(15), e14);
  assert.equal(moved.length, 1, "and at no other hour, 01:53 included");
  const bad = [];
  await run(at(1), { ...mk(bad), EVAL_HOUR_UTC: "late" });
  await run(at(14), { ...mk(bad), EVAL_HOUR_UTC: "late" });
  assert.equal(bad.length, 1, "an unreadable hour is 01:53 again");
});
