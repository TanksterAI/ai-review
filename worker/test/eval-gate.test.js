// The promotion gate (PR D, L5): a model may sit in the chains only with a
// record of its measured precision, so a change to wrangler.jsonc that adds
// one without the nightly evaluation's numbers fails here, before it merges.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PRECISION_GATE, MIN_JUDGED } from "../src/eval-core.js";
import { parseChain } from "../src/providers.js";

const models = JSON.parse(readFileSync(new URL("../eval/models.json", import.meta.url), "utf8"));

// wrangler.jsonc: JSON with comments (inside strings, // is text).
function jsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') { inString = true; out += c; }
    else if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; }
    else if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; }
    else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}
const wrangler = jsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const ids = (name) => parseChain(wrangler.vars[name]).map((x) => `${x.kind}:${x.model}`);

// The models that were already in the chains when the evaluation began. This
// list only ever shrinks: a model leaves it by being measured. Adding to it
// is adding a model with no measurement, which is what this test is against.
const GRANDFATHERED = {
  drafters: [
    "gemini:gemini-3.5-flash-lite", "gemini:gemini-3.1-flash-lite", "gemini:gemma-4-31b-it", "gemini:gemma-4-26b-a4b-it",
    "workers-ai:@cf/zai-org/glm-4.7-flash", "workers-ai:@cf/google/gemma-4-26b-a4b-it", "workers-ai:@cf/openai/gpt-oss-120b", "anthropic:claude-haiku-5-5",
  ],
  verifiers: [
    "anthropic:claude-haiku-5-5", "gemini:gemini-3.5-flash-lite", "gemini:gemini-3.1-flash-lite",
    "workers-ai:@cf/openai/gpt-oss-120b", "workers-ai:@cf/zai-org/glm-4.7-flash", "anthropic:claude-sonnet-5-5",
  ],
};
const inChains = {
  drafters: ids("DRAFT_CHAIN"),
  verifiers: [...new Set([...ids("VERIFY_CHAIN"), ...ids("VERIFY_FALLBACK"), ...ids("ESCALATE_CHAIN")])],
};

test("the record's gate is the evaluation's gate", () => {
  assert.equal(models.gate, PRECISION_GATE);
  assert.equal(models.minJudged, MIN_JUDGED);
});

// Whether a model may sit in the chain of a role, given its record: "ok", or why not.
function judge(role, id, rec) {
  if (!rec) return "no record";
  if (rec.status === "grandfathered") return GRANDFATHERED[role].includes(id) ? "ok" : "new, grandfathered";
  if (rec.status !== "measured") return "unknown status";
  if (!(rec.judged >= MIN_JUDGED)) return "too few";
  if (!(rec.precision >= PRECISION_GATE)) return "below the gate";
  return /^\d{4}-\d{2}-\d{2}$/.test(String(rec.at)) ? "ok" : "no date";
}

test("every model in the chains has a record: measured at the gate, or one of the models that were here first", () => {
  for (const role of ["drafters", "verifiers"]) {
    assert.ok(inChains[role].length > 0, `${role} chain is not empty`);
    for (const id of inChains[role]) {
      assert.equal(judge(role, id, models[role][id]), "ok", `${id} (${role}): add its measured precision to eval/models.json (README.md, "Measuring precision")`);
    }
  }
});

test("the gate has teeth: a new model without a measurement, or measured below the gate, fails", () => {
  const id = "gemini:brand-new";
  assert.equal(judge("drafters", id, undefined), "no record");
  assert.equal(judge("drafters", id, { status: "grandfathered" }), "new, grandfathered");
  assert.equal(judge("drafters", id, { status: "measured", judged: 12, precision: 1, at: "2026-12-01" }), "too few");
  assert.equal(judge("drafters", id, { status: "measured", judged: 40, precision: 0.9, at: "2026-12-01" }), "below the gate");
  assert.equal(judge("drafters", id, { status: "measured", judged: 40, precision: 0.96 }), "no date");
  assert.equal(judge("drafters", id, { status: "measured", judged: 40, precision: 0.96, at: "2026-12-01" }), "ok");
  assert.equal(judge("drafters", "gemini:gemma-4-31b-it", { status: "grandfathered" }), "ok");
  assert.equal(judge("verifiers", "gemini:gemma-4-31b-it", { status: "grandfathered" }), "new, grandfathered", "grandfathered per role");
});

test("the record has nothing for a model that is no longer in a chain", () => {
  for (const role of ["drafters", "verifiers"]) {
    for (const id of Object.keys(models[role])) assert.ok(inChains[role].includes(id), `${id} is in eval/models.json but not in the ${role} chains: remove it`);
  }
});

test("the evaluation is wired in the Worker's configuration: the object, its migration, the cron and its limits", () => {
  assert.ok(wrangler.durable_objects.bindings.some((b) => b.name === "EVAL_STATE" && b.class_name === "EvalState"));
  assert.ok(wrangler.migrations.some((m) => m.new_sqlite_classes?.includes("EvalState")), "SQLite-backed (the Free plan)");
  assert.deepEqual(wrangler.triggers.crons, ["23 * * * *", "53 * * * *"], "Workers Free allows 5 Cron Triggers an account and this account uses all 5: the evaluation rides the benchmark's");
  const total = Number(wrangler.vars.DAILY_NEURON_CAP) + Number(wrangler.vars.EVAL_NEURON_CAP);
  assert.ok(total <= 10_000, `live ${wrangler.vars.DAILY_NEURON_CAP} + eval ${wrangler.vars.EVAL_NEURON_CAP} neurons must fit the 10,000 free a day`);
  // 0.25 a night. The 1.00 Rishi approved on 12 Dec for the one Opus night holds only while a candidate is
  // set AND the paid window ends by 13 Dec: another candidate, or a later window, needs a new approval (and
  // an edit here), and the cap goes back with the candidate.
  const approvedNight = String(wrangler.vars.EVAL_CANDIDATES ?? "").trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(wrangler.vars.EVAL_PAID_UNTIL ?? "")) && wrangler.vars.EVAL_PAID_UNTIL <= "2026-12-13";
  const usdCeiling = approvedNight ? 1.0 : 0.25;
  assert.ok(Number(wrangler.vars.EVAL_USD_CAP) <= usdCeiling, "the eval's own dollar limit stays small");
  // A moved start hour is part of that night only: with no candidate the evaluation starts at 01:53 again.
  if (!String(wrangler.vars.EVAL_CANDIDATES ?? "").trim()) assert.equal(wrangler.vars.EVAL_HOUR_UTC, undefined, "the start hour goes back with the candidate");
  if (wrangler.vars.EVAL_HOUR_UTC !== undefined) assert.ok(/^\d{1,2}$/.test(String(wrangler.vars.EVAL_HOUR_UTC)) && Number(wrangler.vars.EVAL_HOUR_UTC) <= 23, "EVAL_HOUR_UTC is an hour, 0 to 23");
});
