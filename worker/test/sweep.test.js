import { test } from "node:test";
import assert from "node:assert/strict";
import { sweep, lastSweep, replayEvent, MAX_REPLAYS, MAX_PEEKS, REPOS_PER_TICK } from "../src/sweep.js";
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

test("an object held as closed while the pull request is open is replayed even at a reviewed head", async () => {
  const r = rig({
    pulls: { "TanksterAI/r": [pull(1, SHA(1))] },
    peeks: { "TanksterAI/r#1": { known: true, reviewed: SHA(1), attempted: SHA(1), closed: true, paused: false, busy: false } },
  });
  const out = await sweep(r.env, r.deps);
  assert.equal(out.replayed.length, 1);
  assert.equal(r.asked.find(([, m]) => m.op === "event")[1].ev.action, "reopened");
});

test("a pull request the object never saw is replayed as opened, not as a push", async () => {
  const r = rig({
    pulls: { "TanksterAI/r": [pull(1, SHA(1))] },
    peeks: { "TanksterAI/r#1": { known: false, reviewed: null, attempted: null, closed: false, paused: false, busy: false } },
  });
  await sweep(r.env, r.deps);
  assert.equal(r.asked.find(([, m]) => m.op === "event")[1].ev.action, "opened");
  assert.equal(replayEvent(repo("r"), pull(1, SHA(1)), OWNER_ID, false, true).action, "synchronize", "a known open one stays a push");
});

test("a failed peek, event or mark write marks the tick incomplete", async () => {
  const peekFails = rig({ pulls: { "TanksterAI/r": [pull(1, SHA(1))] } });
  const ask = peekFails.deps.ask;
  peekFails.deps.ask = async (k, m) => { if (m.op === "peek") throw new Error("do down"); return ask(k, m); };
  let out = await sweep(peekFails.env, peekFails.deps);
  assert.equal(out.complete, false);
  assert.equal(out.errors.length, 1);

  const eventFails = rig({ pulls: { "TanksterAI/r": [pull(1, SHA(1))] } });
  const ask2 = eventFails.deps.ask;
  eventFails.deps.ask = async (k, m) => { if (m.op === "event") throw new Error("rejected"); return ask2(k, m); };
  out = await sweep(eventFails.env, eventFails.deps);
  assert.equal(out.complete, false);
  assert.deepEqual(out.replayed, []);

  const markFails = rig({ pulls: { "TanksterAI/r": [pull(1, SHA(1))] } });
  const put = markFails.env.LEDGER.put;
  markFails.env.LEDGER.put = async (k, v, o) => { if (k.startsWith("sweep:seen:")) throw new Error("kv down"); return put(k, v, o); };
  out = await sweep(markFails.env, markFails.deps);
  assert.equal(out.complete, false);
  assert.equal(out.replayed.length, 1, "the accepted event is counted although its mark failed");
  assert.equal(out.errors.length, 1);
});

test("mark write failures cannot let one tick deliver more than MAX_REPLAYS events", async () => {
  const many = Array.from({ length: MAX_REPLAYS + 5 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ pulls: { "TanksterAI/r": many } });
  const put = r.env.LEDGER.put;
  r.env.LEDGER.put = async (k, v, o) => { if (k.startsWith("sweep:seen:")) throw new Error("kv down"); return put(k, v, o); };
  await sweep(r.env, r.deps);
  assert.equal(r.asked.filter(([, m]) => m.op === "event").length, MAX_REPLAYS);
});

test("when the peeks run out, the next tick starts after the last pull request handled", async () => {
  const reviewed = (n) => [`TanksterAI/r#${n}`, { known: true, reviewed: SHA(n), attempted: SHA(n), closed: false, paused: false, busy: false }];
  const many = Array.from({ length: MAX_PEEKS + 1 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ pulls: { "TanksterAI/r": many }, peeks: Object.fromEntries(many.slice(0, MAX_PEEKS).map((p) => reviewed(p.number))) });
  let out = await sweep(r.env, r.deps);
  assert.equal(out.complete, false);
  assert.equal(r.asked.filter(([, m]) => m.op === "peek").length, MAX_PEEKS);
  assert.deepEqual(out.replayed, [], "the last pull request had no peek left");
  // Next tick: the hundred reviewed ones are not looked at again, the one behind them is.
  r.asked.length = 0;
  out = await sweep(r.env, r.deps);
  assert.deepEqual(out.replayed, [`TanksterAI/r#${MAX_PEEKS + 1}@${SHA(MAX_PEEKS + 1).slice(0, 7)}`]);
  assert.equal(r.asked.filter(([, m]) => m.op === "peek").length, 1);
  assert.equal(out.complete, true);
  assert.equal(await r.env.LEDGER.get("sweep:resume"), null, "the pointer is cleared once the walk finishes");
});

test("when the replays run out, the next tick resumes at the same repository", async () => {
  const many = Array.from({ length: MAX_REPLAYS + 2 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ repos: [repo("a"), repo("b")], pulls: { "TanksterAI/a": many.map((p) => ({ ...p, head: { ...p.head, repo: "TanksterAI/a" } })), "TanksterAI/b": [pull(1, SHA(1), { head: { sha: SHA(1), ref: "b", repo: "TanksterAI/b" } })] } });
  let out = await sweep(r.env, r.deps);
  assert.equal(out.replayed.length, MAX_REPLAYS);
  assert.equal(out.repos, 1, "stopped inside the first repository");
  out = await sweep(r.env, r.deps);
  assert.ok(out.replayed[0].startsWith("TanksterAI/a#"), "the second tick carries on in the same repository");
  assert.ok(out.replayed.some((x) => x.startsWith("TanksterAI/b#")), "and reaches the next one");
});

test("a pull request whose peek failed is tried again after a limit stop, not skipped past", async () => {
  const many = Array.from({ length: MAX_PEEKS + 2 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ pulls: { "TanksterAI/r": many } });
  const ask = r.deps.ask;
  let failOnce = true;
  r.deps.ask = async (k, m) => { if (m.op === "peek" && k.endsWith("#2") && failOnce) { failOnce = false; throw new Error("do down"); } return ask(k, m); };
  await sweep(r.env, r.deps);
  assert.equal(await r.env.LEDGER.get("sweep:resume"), "TanksterAI/r#1", "resumes just before the failed one");
});

test("a failing resume write still saves the summary", async () => {
  const many = Array.from({ length: MAX_REPLAYS + 2 }, (_, i) => pull(i + 1, SHA(i + 1)));
  const r = rig({ pulls: { "TanksterAI/r": many } });
  const put = r.env.LEDGER.put;
  r.env.LEDGER.put = async (k, v, o) => { if (k === "sweep:resume") throw new Error("kv down"); return put(k, v, o); };
  const out = await sweep(r.env, r.deps);
  assert.equal(out.complete, false);
  assert.ok(out.errors.some((e) => e.startsWith("resume:")));
  assert.ok(await lastSweep(r.env), "the tick is still shown on /healthz");
});
