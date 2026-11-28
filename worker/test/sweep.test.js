import { test } from "node:test";
import assert from "node:assert/strict";
import { sweep, lastSweep, replayEvent, MAX_REPLAYS, REPOS_PER_TICK } from "../src/sweep.js";
import { memoryKv, OWNER_ID } from "./helpers.js";

const NOW = 1_794_500_000_000;
const SHA = (n) => String(n).padStart(40, "0");
const pull = (number, sha, over = {}) => ({
  number, draft: false, head: { sha, ref: "b", repo: "TanksterAI/r" }, baseSha: SHA(9), baseRef: "main",
  author: { login: "rishitank", association: "OWNER", bot: false }, ...over,
});
const repo = (name) => ({ full: `TanksterAI/${name}`, name, private: true });

function rig({ repos = [repo("r")], pulls = {}, peeks = {}, fail = {} } = {}) {
  const asked = [];
  return {
    asked,
    env: { OWNER_ID, LEDGER: memoryKv() },
    deps: {
      now: () => NOW,
      effects: {
        async installedRepos() { if (fail.repos) throw new Error("boom"); return repos; },
        async openPulls(full) { if (fail[full]) throw new Error("no access"); return pulls[full] ?? []; },
      },
      async ask(key, msg) {
        asked.push([key, msg]);
        if (msg.op === "peek") return peeks[key] ?? { known: true, reviewed: null, attempted: null, closed: false, paused: false, busy: false };
        return { action: "review" };
      },
    },
  };
}

test("sweep replays an open pull request whose head was never seen, once", async () => {
  const r = rig({ pulls: { "TanksterAI/r": [pull(1, SHA(1))] } });
  const out = await sweep(r.env, r.deps);
  assert.deepEqual(out.replayed, ["TanksterAI/r#1@0000000"]);
  const ev = r.asked.find(([, m]) => m.op === "event")[1];
  assert.equal(ev.ev.kind, "review");
  assert.equal(ev.ev.action, "synchronize");
  assert.match(ev.delivery, /^sweep:TanksterAI\/r#1:0{39}1:/);
  assert.equal(ev.ev.repo.ownerId, String(OWNER_ID));
  const shown = await lastSweep(r.env);
  assert.equal(shown.replayed, 1, "kept for /healthz");
  assert.equal(JSON.stringify(shown).includes("TanksterAI"), false, "no repository name on the public health page");
});

test("sweep leaves alone what is reviewed, attempted, busy or a draft", async () => {
  const key = (n) => `TanksterAI/r#${n}`;
  const r = rig({
    pulls: { "TanksterAI/r": [pull(1, SHA(1)), pull(2, SHA(2)), pull(3, SHA(3)), pull(4, SHA(4), { draft: true })] },
    peeks: {
      [key(1)]: { reviewed: SHA(1), attempted: SHA(1), closed: false, paused: false, busy: false },
      [key(2)]: { reviewed: null, attempted: SHA(2), closed: false, paused: false, busy: false },
      [key(3)]: { reviewed: null, attempted: null, closed: false, paused: false, busy: true },
    },
  });
  const out = await sweep(r.env, r.deps);
  assert.deepEqual(out.replayed, []);
  assert.equal(out.skipped, 4);
  assert.equal(r.asked.some(([, m]) => m.op === "event"), false);
});

test("a pull request open again after the object saw it closed is replayed as reopened", async () => {
  const r = rig({
    pulls: { "TanksterAI/r": [pull(1, SHA(1))] },
    peeks: { "TanksterAI/r#1": { reviewed: SHA(7), attempted: SHA(7), closed: true, paused: false, busy: true } },
  });
  const out = await sweep(r.env, r.deps);
  assert.equal(out.replayed.length, 1);
  assert.equal(r.asked.find(([, m]) => m.op === "event")[1].ev.action, "reopened");
});

test("at most MAX_REPLAYS a tick, and the summary says it did not finish", async () => {
  const many = Array.from({ length: MAX_REPLAYS + 3 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ pulls: { "TanksterAI/r": many } });
  const out = await sweep(r.env, r.deps);
  assert.equal(out.replayed.length, MAX_REPLAYS);
  assert.equal(out.complete, false);
});

test("one repository failing does not stop the others, and is reported", async () => {
  const r = rig({ repos: [repo("a"), repo("b")], pulls: { "TanksterAI/b": [pull(1, SHA(1))] }, fail: { "TanksterAI/a": true } });
  const out = await sweep(r.env, r.deps);
  assert.equal(out.replayed.length, 1);
  assert.match(out.errors[0], /TanksterAI\/a: no access/);
});

test("a repository list that cannot be read is reported, not thrown", async () => {
  const r = rig({ fail: { repos: true } });
  const out = await sweep(r.env, r.deps);
  assert.equal(out.complete, false);
  assert.match(out.errors[0], /repositories: boom/);
});

test("with more repositories than a tick takes, the next tick carries on from the cursor", async () => {
  const repos = Array.from({ length: REPOS_PER_TICK + 5 }, (_, i) => repo(`r${String(i).padStart(2, "0")}`));
  const r = rig({ repos });
  const first = await sweep(r.env, r.deps);
  assert.equal(first.repos, REPOS_PER_TICK);
  assert.equal(first.complete, false);
  const seen = [];
  r.deps.effects.openPulls = async (full) => { seen.push(full); return []; };
  await sweep(r.env, r.deps);
  assert.equal(seen[0], `TanksterAI/r${String(REPOS_PER_TICK).padStart(2, "0")}`, "starts where the last tick stopped");
  assert.equal(seen.length, REPOS_PER_TICK);
});

test("replayEvent has the shape the webhook normaliser makes, and marks a fork", () => {
  const ev = replayEvent(repo("r"), pull(3, SHA(3), { head: { sha: SHA(3), ref: "x", repo: "someone/r" } }), OWNER_ID, false);
  assert.equal(ev.fork, true);
  assert.deepEqual(Object.keys(ev).sort(), ["action", "author", "baseRef", "baseSha", "before", "draft", "fork", "head", "kind", "pr", "repo", "sender"]);
});

test("a paused pull request is replayed so its object can set the pending status", async () => {
  const r = rig({
    pulls: { "TanksterAI/r": [pull(1, SHA(1))] },
    peeks: { "TanksterAI/r#1": { reviewed: null, attempted: null, closed: false, paused: true, busy: false } },
  });
  assert.equal((await sweep(r.env, r.deps)).replayed.length, 1);
});

test("a head replayed in the last day is not replayed again, and does not use a replay slot", async () => {
  const r = rig({ pulls: { "TanksterAI/r": [pull(1, SHA(1))] } });
  assert.equal((await sweep(r.env, r.deps)).replayed.length, 1);
  const again = await sweep(r.env, { ...r.deps, now: () => NOW + 7 * 3600_000 });
  assert.equal(again.replayed.length, 0);
  assert.equal(again.skipped, 1);
});

test("the cursor moves on before the work, so a tick that dies cannot pin the same repositories", async () => {
  const repos = Array.from({ length: REPOS_PER_TICK + 5 }, (_, i) => repo(`r${String(i).padStart(2, "0")}`));
  const r = rig({ repos });
  r.deps.effects.openPulls = async () => { throw Object.assign(new Error("die"), { fatal: true }); };
  r.deps.ask = async () => { throw new Error("die"); };
  await sweep(r.env, r.deps);
  assert.equal(await r.env.LEDGER.get("sweep:cursor"), String(REPOS_PER_TICK));
});

test("an incomplete repository or pull request list marks the tick incomplete", async () => {
  const repos = Object.assign([repo("r")], { complete: false });
  const r = rig({ repos });
  assert.equal((await sweep(r.env, r.deps)).complete, false);
});
