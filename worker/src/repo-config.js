// Per-repository settings: `.ai-review.yml`, in the shape CodeRabbit's V2 file has
// (top-level tone_instructions, language and inheritance; reviews.profile).
//
// Layers, nearest first:
//   1. the repository's own `.ai-review.yml`, read from the pull request's BASE
//      commit (never the head: a pull request cannot configure its own review);
//   2. the organisation's central file, `ai-review.yml` in TanksterAI/.github,
//      read from that repository's default branch; it applies to every
//      repository that has no file of its own;
//   3. the Worker's variables (REVIEW_PROFILE), which are today's behaviour.
// A repository file REPLACES the central file, unless it sets `inheritance: true`:
// then the two merge, key by key, and the repository wins.
//
// The file is untrusted data. It is parsed as plain YAML 1.2 with the core schema
// (no custom tags, no merge keys, no aliases), after a byte cap and before a
// depth cap; the only values taken from it are two small, checked strings and a
// boolean. A problem is a warning in the review's About block, never a failure:
// the offending value is ignored, as if the key were absent from that layer.

import { parseAllDocuments } from "yaml";
import { redact, wellFormed } from "./context.js";
import { PROFILES } from "./review.js";

export const CONFIG_FILE = ".ai-review.yml";
export const CENTRAL_REPO = "TanksterAI/.github";
export const CENTRAL_FILE = "ai-review.yml";
// Bytes of a file read at all; a bigger one is not fetched whole.
export const CONFIG_MAX_BYTES = 32_768;
// Characters of tone_instructions (CodeRabbit allows 250; this organisation's tone needs detail).
export const TONE_MAX_CHARS = 1000;
// Nesting a settings file may have (the real file is two deep).
const MAX_DEPTH = 6;
const MAX_WARNINGS = 8;
// The kinds of warning there are, which is all /healthz ever counts.
export const WARNING_KINDS = ["oversized", "invalid_yaml", "forbidden_yaml", "too_deep", "unknown_key", "tone_invalid", "tone_too_long", "profile_invalid", "inheritance_invalid", "language_ignored", "unreadable", "central_stale"];

const KNOWN_TOP = new Set(["tone_instructions", "language", "inheritance", "reviews"]);
const KNOWN_REVIEWS = new Set(["profile"]);

// What a name in a warning may show: a key is the file author's text, so it is cut to a plain, short name.
const plainName = (k) => {
  const s = String(k);
  return /^[\w.-]{1,40}$/.test(s) ? s : "(a key with an unusual name)";
};
// Warnings are fixed sentences with the names above; this is the last guard before they reach a pull request.
const clean = (t) => String(t).replace(/[`\r\n<>@]/g, "'").slice(0, 240);

/**
 * The tone text, made safe: whitespace and control characters become single
 * spaces, invisible format characters (zero-width, bidi) go, a half of a
 * surrogate pair is replaced, and anything shaped like a secret is blanked as
 * everywhere else a repository's text reaches a model. Too long is refused whole,
 * never cut. {value, problem}: value null with no problem means "nothing set".
 */
export function cleanTone(raw) {
  if (typeof raw !== "string") return { value: null, problem: "must be text" };
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, problem: null };
  if (trimmed.length > TONE_MAX_CHARS) return { value: null, problem: `is ${trimmed.length} characters; the limit is ${TONE_MAX_CHARS}` };
  const flat = wellFormed(trimmed)
    .replace(/[\p{Cf}]/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  const value = redact(flat).trim();
  return value ? { value, problem: null } : { value: null, problem: null };
}

const depthOf = (v) => {
  // Iterative, so a deep value cannot take the stack with it.
  let max = 0;
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x && typeof x === "object") {
      if (d > max) max = d;
      if (max > MAX_DEPTH) return max;
      for (const y of Array.isArray(x) ? x : Object.values(x)) stack.push([y, d + 1]);
    }
  }
  return max;
};

/**
 * One settings file's text. {values, warnings}: values holds only what passed
 * (tone, profile, inheritance); `where` names the file in warnings; `central`
 * marks the organisation's file, where `inheritance` means nothing.
 */
export function parseConfigText(text, where, { central = false } = {}) {
  const warnings = [];
  const kinds = [];
  // kind: one of WARNING_KINDS, for the counters (never any of the file's text).
  const warn = (kind, t) => {
    if (kinds.length < MAX_WARNINGS) kinds.push(kind);
    if (warnings.length < MAX_WARNINGS) warnings.push(clean(`${where}: ${t}`));
  };
  const out = { values: {}, warnings, kinds };
  const source = String(text ?? "").replace(/^﻿/, "");
  if (new TextEncoder().encode(source).length > CONFIG_MAX_BYTES) {
    warn("oversized", `it is over ${CONFIG_MAX_BYTES} bytes, so none of it was read`);
    return out;
  }
  let js;
  try {
    // core: the YAML 1.2 core schema, no custom tags. maxAliasCount 0: no alias at all, so no expansion.
    const docs = parseAllDocuments(source, { schema: "core", version: "1.2", merge: false, customTags: [], maxAliasCount: 0, uniqueKeys: true, prettyErrors: false, logLevel: "silent" });
    if (docs.length > 1) { warn("invalid_yaml", "it holds more than one YAML document; none of it was read"); return out; }
    const doc = docs[0];
    if (!doc) return out;
    if (doc.errors.length) { warn("invalid_yaml", `it is not valid YAML (${plainName(doc.errors[0].code ?? "error")}); none of it was read`); return out; }
    if (doc.warnings.length) { warn("forbidden_yaml", `it uses a YAML tag (${plainName(doc.warnings[0].code ?? "tag")}); tags are not allowed, so none of it was read`); return out; }
    js = doc.toJS({ maxAliasCount: 0 });
  } catch (e) {
    { const alias = /alias/i.test(String(e?.message)); warn(alias ? "forbidden_yaml" : "invalid_yaml", alias ? "it uses a YAML alias; aliases are not allowed, so none of it was read" : "it could not be parsed; none of it was read"); }
    return out;
  }
  if (js === null || js === undefined) return out; // an empty file, or only comments
  if (typeof js !== "object" || Array.isArray(js)) { warn("invalid_yaml", "the top level must be a mapping of keys; none of it was read"); return out; }
  if (depthOf(js) > MAX_DEPTH) { warn("too_deep", `it nests deeper than ${MAX_DEPTH} levels; none of it was read`); return out; }
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  for (const k of Object.keys(js)) if (!KNOWN_TOP.has(k)) warn("unknown_key", `unknown key \`${plainName(k)}\` ignored`);
  if (has(js, "tone_instructions")) {
    const t = cleanTone(js.tone_instructions);
    if (t.problem) warn(t.value === null && /characters; the limit/.test(t.problem) ? "tone_too_long" : "tone_invalid", `tone_instructions ${t.problem}; no tone is used from it`);
    else if (t.value) out.values.tone = t.value;
  }
  if (has(js, "language")) warn("language_ignored", "language is accepted for CodeRabbit's file format but not applied yet");
  if (has(js, "inheritance")) {
    if (typeof js.inheritance !== "boolean") warn("inheritance_invalid", "inheritance must be true or false; it is treated as false");
    else if (central) warn("inheritance_invalid", "inheritance has no meaning in the central file; ignored");
    else out.values.inheritance = js.inheritance;
  }
  if (has(js, "reviews")) {
    const r = js.reviews;
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      warn("unknown_key", "reviews must be a mapping; ignored");
    } else {
      for (const k of Object.keys(r)) if (!KNOWN_REVIEWS.has(k)) warn("unknown_key", `unknown key \`reviews.${plainName(k)}\` ignored`);
      if (has(r, "profile")) {
        if (typeof r.profile === "string" && PROFILES.includes(r.profile)) out.values.profile = r.profile;
        else warn("profile_invalid", `reviews.profile must be one of ${PROFILES.join(", ")}; ignored`);
      }
    }
  }
  return out;
}

/**
 * The settings this review runs with, and where each came from.
 * repo, central: {found, values, warnings} (found false: no such file; a layer
 * that was not read at all is passed as null). worker: the Worker's own profile.
 * {tone, profile, from: {tone, profile}, warnings, read: {repo, central}}.
 */
export function resolveSettings({ repo = null, central = null, worker }) {
  const warnings = [...(repo?.warnings ?? []), ...(central?.warnings ?? [])];
  const kinds = [...(repo?.kinds ?? []), ...(central?.kinds ?? [])];
  const repoFound = Boolean(repo?.found);
  const centralFound = Boolean(central?.found);
  const inherit = repoFound && repo.values?.inheritance === true;
  // Layers in order of authority: a repository file first, then the central file when it applies.
  const layers = [];
  if (repoFound) layers.push(["repository", repo.values ?? {}]);
  if (centralFound && (!repoFound || inherit)) layers.push(["central", central.values ?? {}]);
  const pick = (key) => {
    for (const [name, values] of layers) if (values[key] !== undefined) return { value: values[key], from: name };
    return { value: null, from: null };
  };
  const tone = pick("tone");
  const profile = pick("profile");
  return {
    tone: tone.value,
    profile: profile.value ?? worker,
    from: { tone: tone.from, profile: profile.from ?? "worker" },
    warnings,
    kinds,
    read: { repo: repoFound, central: centralFound, inheritance: inherit },
  };
}

const LAYER_NAME = { repository: `the repository's \`${CONFIG_FILE}\``, central: `${CENTRAL_REPO} \`${CENTRAL_FILE}\``, worker: "the Worker's setting" };

/**
 * One About line saying what was configured and from where, or null when no
 * file exists and nothing is wrong (a repository that uses no file sees no change).
 */
export function configurationLine(s) {
  if (!s || (!s.read.repo && !s.read.central && !s.warnings.length)) return null;
  const bits = [`profile \`${s.profile}\` from ${LAYER_NAME[s.from.profile]}`, s.tone ? `tone instructions from ${LAYER_NAME[s.from.tone]}` : "no tone instructions"];
  if (s.read.repo && s.read.central && s.read.inheritance) bits.push("the repository file inherits the central one");
  else if (s.read.repo) bits.push("the repository file replaces the central one");
  const warn = s.warnings.length ? ` (${s.warnings.slice(0, 4).join("; ")}${s.warnings.length > 4 ? `; ${s.warnings.length - 4} more` : ""})` : "";
  return `- Configuration: ${bits.join("; ")}${warn}.`;
}
