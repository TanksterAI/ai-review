import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { memoryKv } from "./helpers.js";

test("the scheduled handler exists, and without a set-up App it does nothing and does not throw", async () => {
  assert.equal(typeof worker.scheduled, "function");
  const waits = [];
  const env = { LEDGER: memoryKv(), APP_SECRETS: undefined };
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
});
