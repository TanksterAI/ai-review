// Tankster observability kit for Cloudflare Workers: scrubbing and Sentry options.
// Canonical copy: TanksterAI/mcp-workers shared/observability.ts. Vendored copies stay identical
// to it; change the kit there, then copy it here.
//
// Part 1: the scrubber. Any runtime (Workers, Node, the browser) and any test can use it as is.
// Part 2: Sentry options for a Worker that uses the SDK (@sentry/cloudflare).
// Part 3: strict mode, for a Worker that sends errors without the SDK and from an allowlist only
// (one that reads other people's data, or installs nothing).
//
// Defence in depth, in this order:
//   1. The SDK's own dataCollection settings stop most data at the source (see cloudflare.ts).
//   2. Exact secret values the service hands in (its own tokens, its ntfy topic URL) are replaced
//      wherever they appear.
//   3. Known credential shapes, emails and query-string values are replaced by pattern.
//   4. Fields that should never leave (cookies, request bodies, most headers, user) are dropped.
//
// A scrubber that throws would lose the event that explains the failure, so every function here
// is total: bounded depth, bounded node count, and nothing that can throw on odd input.

export const REDACTED = '[redacted]';

/** Patterns for credential shapes. Order matters: the most specific shapes run first. */
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[private-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]'],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g, '[github-token]'],
  [/\bsntry[su]_[A-Za-z0-9_=+/-]{20,}/g, '[sentry-token]'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, '[api-key]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[google-key]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[aws-key]'],
  [/\btk_(?:live|test)_[A-Za-z0-9_-]{8,}/g, '[tankster-key]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[slack-token]'],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g, '[linear-key]'],
  [/\bcfut_[A-Za-z0-9_-]{20,}/g, '[cloudflare-token]'],
  // A query-string value whose name looks like a credential: keep the name, drop the value.
  [/([?&;][^=&\s#]*(?:token|key|secret|passw|auth|sig|code|session|state)[^=&\s#]*=)[^&\s#]+/gi, '$1[redacted]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  // Long opaque strings (48+ hex or base64url characters). Shorter ones, like a 40-character git
  // SHA or a UUID, stay readable: they are how a release or a request is found.
  [/\b[A-Fa-f0-9]{48,}\b/g, '[hex]'],
  [/\b[A-Za-z0-9_-]{64,}\b/g, '[opaque]'],
  // A random token (32+ characters mixing upper case, lower case and digits, as base64url does).
  // A git SHA (lower-case hex) or an ordinary identifier does not match.
  [/\b(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}\b/g, '[token]'],
];

/** Secrets shorter than this are not matched exactly: a short value would redact ordinary words. */
const MIN_SECRET_LENGTH = 8;

export interface ScrubOptions {
  /** Exact values to remove wherever they appear (the service's own tokens, topic URLs, keys). */
  secrets?: ReadonlyArray<string | undefined | null>;
  /**
   * Path patterns whose variable parts are capabilities (a one-time link's token, an approval id),
   * replaced by a template wherever they appear: request URLs, span names, url.* attributes.
   * Each pattern must be global (/g).
   */
  paths?: ReadonlyArray<readonly [RegExp, string]>;
}

type Paths = ReadonlyArray<readonly [RegExp, string]>;

/** Usable exact secrets, longest first so that a secret containing another is removed whole. */
export function secretList(secrets: ScrubOptions['secrets']): string[] {
  const out = new Set<string>();
  for (const s of secrets ?? []) {
    if (typeof s === 'string' && s.length >= MIN_SECRET_LENGTH) out.add(s);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Replace exact secrets, then capability paths, then credential shapes, in one string. */
export function scrubString(value: string, secrets: readonly string[] = [], paths: Paths = []): string {
  let out = value;
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join(REDACTED);
  }
  for (const [pattern, template] of paths) out = out.replace(pattern, template);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

const MAX_DEPTH = 12;
const MAX_NODES = 5000;

/**
 * Scrub every string in a JSON-like value and return a scrubbed copy. The input is never changed:
 * Sentry passes live objects here (a console.log argument in a breadcrumb, a context set with
 * setContext), and scrubbing them in place would overwrite the application's own data. Object keys
 * are kept (they are names, not values), except that a key which itself looks like a credential
 * name has its value replaced outright. Values are copied the way JSON would send them: toJSON
 * where an object has one (a Date becomes its ISO string), an Error as its name, message and
 * stack, anything else as its own enumerable properties.
 */
export function scrubDeep<T>(value: T, secrets: readonly string[] = [], paths: Paths = []): T {
  let nodes = 0;
  const copies = new WeakMap<object, unknown>();
  const walk = (v: unknown, depth: number): unknown => {
    // Past either limit nothing is sent unread: a string or object there becomes REDACTED (the
    // scrubber is total), and only null, numbers and booleans, which carry no text, are kept.
    const unread = (x: unknown) => (x === null || typeof x === 'number' || typeof x === 'boolean' || x === undefined ? x : REDACTED);
    if (++nodes > MAX_NODES) return unread(v);
    if (typeof v === 'string') return scrubString(v, secrets, paths);
    if (v === null || typeof v !== 'object') return v;
    if (depth > MAX_DEPTH) return unread(v);
    const done = copies.get(v as object);
    if (done !== undefined) return done;
    // Anything odd (a Proxy whose traps throw, a getter that throws) becomes REDACTED: the scrubber
    // never throws, and never sends what it could not read.
    try {
      return copy(v as object, depth);
    } catch {
      return REDACTED;
    }
  };
  const copy = (v: object, depth: number): unknown => {
    // A boxed String, Number or Boolean is its primitive (a String copied key by key would send a
    // token one unscrubbable character at a time).
    if (v instanceof String || v instanceof Number || v instanceof Boolean) return walk(v.valueOf(), depth);
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      copies.set(v, out);
      for (let i = 0; i < v.length; i++) out.push(walk(v[i], depth + 1));
      return out;
    }
    const json = (v as { toJSON?: unknown }).toJSON;
    if (typeof json === 'function') {
      let j: unknown;
      try {
        j = json.call(v);
      } catch {
        return REDACTED;
      }
      if (j !== v) {
        const out = walk(j, depth);
        copies.set(v, out);
        return out;
      }
    }
    const from = (v instanceof Error ? { ...v, name: v.name, message: v.message, stack: v.stack } : v) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    copies.set(v, out);
    for (const key of Object.keys(from)) {
      const x = from[key];
      out[key] = SENSITIVE_KEY.test(key) && x != null && typeof x !== 'boolean' && typeof x !== 'number' ? REDACTED : walk(x, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}

/**
 * Key names whose values are never sent. Sentry's own denylist covers the same ground for the data
 * it collects; this covers what code attaches itself (extra, contexts, breadcrumb data, log
 * attributes).
 */
// Numbers and booleans under these keys are kept (a token count, `secret_set: true`): only strings,
// objects and arrays are replaced.
export const SENSITIVE_KEY = /passw|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|credential|session[_-]?id|signature|^auth$|^sig$/i;

/** Headers worth keeping on an event: none of them carry a person or a credential. */
export const SAFE_HEADERS: readonly string[] = ['accept', 'content-type', 'content-length', 'user-agent', 'cf-ray', 'mcp-protocol-version'];

type Dict = Record<string, unknown>;

/**
 * Scrub a Sentry event (error or message). Drops cookies, request bodies, the query string,
 * unsafe headers and everything about the user except an opaque id, then scrubs every string left.
 */
export function scrubEvent<E extends Dict>(event: E, options: ScrubOptions = {}): E {
  const secrets = secretList(options.secrets);
  const request = event.request as Dict | undefined;
  if (request && typeof request === 'object') {
    delete request.cookies;
    delete request.data;
    delete request.query_string;
    delete request.env;
    if (typeof request.url === 'string') request.url = stripQuery(request.url);
    const headers = request.headers as Dict | undefined;
    if (headers && typeof headers === 'object') {
      for (const name of Object.keys(headers)) {
        if (!SAFE_HEADERS.includes(name.toLowerCase())) delete headers[name];
      }
    }
  }
  const user = event.user as Dict | undefined;
  if (user && typeof user === 'object') {
    (event as Dict).user = typeof user.id === 'string' || typeof user.id === 'number' ? { id: user.id } : {};
  }
  delete (event as Dict).server_name;
  // The visitor's time zone (from where they are) is about a person, not about what broke.
  const contexts = event.contexts as Dict | undefined;
  if (contexts && typeof contexts === 'object') delete contexts.culture;
  return scrubDeep(event, secrets, options.paths ?? []);
}

/**
 * Span attributes that identify a person or carry a store key, which no dataCollection setting
 * covers: a KV key can hold an OAuth grant's subject id; the time zone is where a visitor is.
 */
const DROPPED_SPAN_ATTRIBUTES = ['cache.key', 'culture.timezone', 'culture.locale', 'client.address', 'user.id', 'user.email', 'user.ip_address'];

/** Scrub a streamed span: drop person-shaped attributes, then scrub every string left. */
export function scrubSpan<S>(span: S, options: ScrubOptions = {}): S {
  const attributes = (span as Dict | null)?.attributes as Dict | undefined;
  if (attributes && typeof attributes === 'object') for (const name of DROPPED_SPAN_ATTRIBUTES) delete attributes[name];
  const data = (span as Dict | null)?.data as Dict | undefined;
  if (data && typeof data === 'object') for (const name of DROPPED_SPAN_ATTRIBUTES) delete data[name];
  return scrubDeep(span, secretList(options.secrets), options.paths ?? []);
}

/** Scrub a breadcrumb: its URL loses its query string, and every string in it is scrubbed. */
export function scrubBreadcrumb<B extends Dict>(crumb: B, options: ScrubOptions = {}): B {
  const secrets = secretList(options.secrets);
  // On the scrubbed copy: the SDK copies a breadcrumb only shallowly, so its data is the caller's.
  const out = scrubDeep(crumb, secrets, options.paths ?? []);
  const data = out.data as Dict | undefined;
  if (data && typeof data === 'object' && typeof data.url === 'string') data.url = stripQuery(data.url);
  return out;
}

/** A URL without its query string or fragment; unparseable input is scrubbed as a string. */
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sentry options for Cloudflare Workers.
//
// One call gives every Worker the same posture:
//   - off unless SENTRY_DSN is set (tests, local dev and the test configs send nothing);
//   - release = SENTRY_RELEASE, else the Workers version id (CF_VERSION_METADATA);
//   - environment = SENTRY_ENVIRONMENT, else "production";
//   - nothing about people, no bodies, no cookies, no query values, no MCP or model payloads;
//   - every event, breadcrumb, log and span scrubbed again on the way out;
//   - traces sampled per service, overridable per deploy with SENTRY_TRACES_SAMPLE_RATE;
//   - only traces started inside this Sentry organisation are continued.
//
// This file imports nothing, so it runs as is in Node unit tests and in any Worker. The Worker
// passes in the one SDK function it uses:
//
//   import * as Sentry from '@sentry/cloudflare';
//   import { sentryOptions } from './observability.ts';
//   const observe = (env: Env) => sentryOptions(env, { service: 'mcp-coolify', surface: 'mcp-server',
//     tracesSampleRate: 1, secrets: [env.COOLIFY_ACCESS_TOKEN, env.NTFY_URL] }, Sentry);
//   export default Sentry.withSentry(observe, handler);

/** The SDK functions this kit can use, passed in by the caller (`Sentry` itself will do). */
export interface SdkHooks {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  consoleLoggingIntegration?: (options: { levels: Array<'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace' | 'assert'> }) => any;
}

/** The subset of Sentry's options this kit sets. Structurally assignable to CloudflareOptions. */
export interface SentryOptions {
  dsn: string;
  environment: string;
  release: string | undefined;
  tracesSampleRate: number;
  tracesSampler?: () => number;
  tracePropagationTargets: Array<string | RegExp>;
  traceLifecycle: 'stream';
  debug: false;
  strictTraceContinuation: boolean;
  dataCollection: Record<string, unknown>;
  initialScope: { tags: Record<string, string>; attributes: Record<string, string> };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  integrations: (defaults: any[]) => any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  beforeSend: <T extends Record<string, any>>(event: T) => T;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  beforeBreadcrumb: <T extends Record<string, any>>(crumb: T) => T;
  beforeSendLog: <T>(log: T) => T;
  beforeSendSpan: <T>(span: T) => T;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  beforeSendTransaction: <T extends Record<string, any>>(event: T) => T;
}

export const KIT_VERSION = '1.1.0';

/** What a Worker needs in its env for this kit. All optional; all plain vars (none is a secret). */
export interface ObservabilityEnv {
  /** The project's DSN. Not a secret (it only allows sending events), but kept out of code. */
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  /** "0" to "1"; overrides the service default for one deploy (e.g. a debugging session). */
  SENTRY_TRACES_SAMPLE_RATE?: string;
  /** The version_metadata binding: its id becomes the release when SENTRY_RELEASE is unset. */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
}

export type Surface = 'worker' | 'mcp-server' | 'agent' | 'web' | 'job' | 'bridge';

export interface ServiceProfile {
  /** The service name as the estate knows it, e.g. "mcp-coolify". Becomes the `service` tag. */
  service: string;
  surface: Surface;
  /** Fraction of traces kept when SENTRY_TRACES_SAMPLE_RATE is unset. */
  tracesSampleRate: number;
  /** Exact values to remove from everything sent (the service's own tokens and topic URLs). */
  secrets?: ReadonlyArray<string | undefined | null>;
  /** The tenant, for services that are tenant-ready. */
  tenant?: string;
  /** Console levels that also become Sentry logs. Default: warn and error. */
  consoleLevels?: ReadonlyArray<'log' | 'info' | 'warn' | 'error' | 'debug'>;
  /**
   * Outgoing requests that may carry trace headers (sentry-trace, baggage). Default: none. On a
   * server the SDK would otherwise add them to every fetch, telling third parties (Google, Coolify,
   * Oracle, ntfy) our trace ids, release and environment. List only our own services. Fetches
   * through a service binding or a Durable Object stub always carry them, whatever this says (the
   * SDK's binding wrappers ignore it): those reach only our own code.
   */
  propagateTo?: ReadonlyArray<string | RegExp>;
  /** Capability paths to template everywhere (see ScrubOptions.paths). */
  redactPaths?: ReadonlyArray<readonly [RegExp, string]>;
  /**
   * A service the public reaches directly (the front door, a website). It samples on its own and
   * never inherits a caller's sampling decision, so nobody outside can force 100% tracing on it.
   */
  edge?: boolean;
}

const ENV_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// A release name Sentry accepts: no slash, no whitespace, at most 200 characters, not "." or "..".
const RELEASE_NAME = /^(?!\.{1,2}$)[\w.@+:-]{1,200}$/;

/** SENTRY_RELEASE, else the Workers version id; a value that is not a usable name is skipped. */
export function releaseOf(env: ObservabilityEnv | undefined): string | undefined {
  for (const v of [env?.SENTRY_RELEASE, env?.CF_VERSION_METADATA?.id]) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (RELEASE_NAME.test(t)) return t;
  }
  return undefined;
}

/** SENTRY_ENVIRONMENT when it is a plain name, else production. */
function environmentOf(env: ObservabilityEnv | undefined): string {
  const v = env?.SENTRY_ENVIRONMENT;
  return typeof v === 'string' && ENV_NAME.test(v) ? v : 'production';
}

export function sampleRate(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return clamp(fallback);
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n) : clamp(fallback);
}

function clamp(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/**
 * Sentry options for one Worker, or undefined (Sentry stays off) when there is no DSN. Pass the
 * result's factory to Sentry.withSentry, instrumentDurableObjectWithSentry or
 * instrumentWorkflowWithSentry.
 */
export function sentryOptions(env: ObservabilityEnv, profile: ServiceProfile, sdk: SdkHooks = {}): SentryOptions | undefined {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return undefined;
  const environment = environmentOf(env);
  const release = releaseOf(env);
  const secrets = secretList(profile.secrets);
  const paths = profile.redactPaths ?? [];
  const scrub = { secrets, paths };
  const rate = sampleRate(env.SENTRY_TRACES_SAMPLE_RATE, profile.tracesSampleRate);
  const tags: Record<string, string> = { service: profile.service, surface: profile.surface, 'tankster.kit': KIT_VERSION };
  if (profile.tenant) tags.tenant = profile.tenant;

  return {
    dsn,
    environment,
    release,
    tracesSampleRate: rate,
    // At the edge, the decision is ours alone: a caller's sentry-trace/baggage cannot raise it.
    ...(profile.edge ? { tracesSampler: () => rate } : {}),
    // Trace headers go only where the service says (our own services), never to third parties.
    tracePropagationTargets: [...(profile.propagateTo ?? [])],
    // Pinned, so an env var (SENTRY_TRACE_LIFECYCLE, SENTRY_DEBUG) cannot route spans around
    // beforeSendSpan or print events to the logs.
    traceLifecycle: 'stream',
    debug: false,
    // Only continue traces that our own organisation started: a caller cannot attach our spans to
    // a trace of theirs, or choose our sampling for us.
    strictTraceContinuation: true,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: [...SAFE_HEADERS] }, response: { allow: [...SAFE_HEADERS] } },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    // Tags reach errors; attributes reach streamed spans, logs and metrics, which carry no tags.
    initialScope: { tags, attributes: { ...tags } },
    integrations: (defaults) => {
      const logging = sdk.consoleLoggingIntegration;
      return logging ? [...defaults, logging({ levels: [...(profile.consoleLevels ?? ['warn', 'error'])] })] : defaults;
    },
    beforeSend: (event) => scrubEvent(event, scrub),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb, scrub),
    beforeSendLog: (log) => scrubDeep(log, secrets, paths),
    beforeSendSpan: (span) => scrubSpan(span, scrub),
    // A backstop: only used if spans are ever sent as transactions.
    beforeSendTransaction: (event) => scrubEvent(event, scrub),
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Part 3: strict mode. Errors to Sentry without the SDK.
//
// For a Worker that reads other people's data (ai-review reads private diffs) or installs nothing.
// Instead of scrubbing what the SDK collects, it builds each event from an allowlist:
//   - the error's NAME (built-in names only: a custom name can be built from data);
//   - where it happened (a fixed label the caller chooses, such as "fetch" or "alarm");
//   - its stack FRAMES (function name, file path inside the service's own roots, line, column).
// Never the message (it can echo a diff, a review, a token or a repository name), and no request,
// header, body, user or breadcrumb. Release and environment follow part 2's rules; the tags carry
// the service and the kit version, as part 2's do.
// Off unless SENTRY_DSN is set. Reporting never throws, waits at most two seconds, and sends at
// most ten events a minute per reporter.
//
//   import { createStrictReporter } from './observability.ts';
//   const sentry = createStrictReporter({ service: 'ai-review', roots: ['worker/'] });
//   ctx.waitUntil(sentry.report(env, err, 'fetch'));

export interface StrictProfile {
  /** The service name as the estate knows it. Becomes the `service` tag. */
  service: string;
  /** Relative folders inside the service's repository, ending in "/", e.g. ['worker/']. Other paths are not named; a bad root makes createStrictReporter throw. */
  roots: readonly string[];
}

export interface StrictFrame {
  function: string;
  filename: string;
  lineno: number;
  colno: number;
  in_app: boolean;
}

export interface StrictEvent {
  event_id: string;
  timestamp: number;
  platform: 'javascript';
  level: 'error';
  environment: string;
  release: string | undefined;
  tags: Record<string, string>;
  sdk: { name: string; version: string };
  exception: { values: Array<{ type: string; value: string; stacktrace: { frames: StrictFrame[] } }> };
}

export interface StrictDeps {
  now?: () => number;
  id?: () => string;
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<unknown>;
}

// Only built-in error names go out.
const STRICT_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'DOMException', 'TimeoutError', 'AbortError']);
const STRICT_FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.*?):(\d+):(\d+)\)?\s*$/;
const STRICT_FN = /^[A-Za-z_$][\w$.<>[\] ]{0,80}$/;
const STRICT_WHERE = /^[a-z][a-z0-9:_-]{0,40}$/;
const STRICT_PATH = /^[\w./-]{1,120}$/;
// A root is a relative folder ending in "/", made of plain names: no "", ".", ".." or absolute path.
const STRICT_ROOT = /^(?:(?!\.{1,2}\/)[\w.-]+\/){1,8}$/;

/** True when a root can only match a whole folder inside the service. */
export function strictRootOk(root: unknown): boolean {
  return typeof root === 'string' && root.length <= 120 && STRICT_ROOT.test(root);
}
const STRICT_MAX_FRAMES = 40;
const STRICT_PER_MINUTE = 10;
const STRICT_TIMEOUT_MS = 2000;

/** An https DSN with a public key and a numeric project, or null. */
export function parseDsn(dsn: unknown): { key: string; host: string; project: string } | null {
  try {
    const u = new URL(String(dsn ?? '').trim());
    const project = u.pathname.split('/').filter(Boolean).pop();
    if (u.protocol !== 'https:' || !u.username || !/^\d+$/.test(project ?? '')) return null;
    return { key: u.username, host: u.host, project: project as string };
  } catch {
    return null;
  }
}

// A file as the bundle names it, cut to the part inside one of the service's roots.
function strictPath(file: string, roots: readonly string[]): string {
  const clean = String(file).replace(/^file:\/\//, '').split(/[?#]/)[0];
  let best = -1;
  for (const root of roots) {
    if (!strictRootOk(root)) continue;
    const at = clean.lastIndexOf(root);
    if (at >= 0 && (at === 0 || clean[at - 1] === '/') && at > best) best = at;
  }
  const tail = best >= 0 ? clean.slice(best) : '';
  return STRICT_PATH.test(tail) ? tail : '<unknown>';
}

/** The stack frames of an error, oldest call first, with nothing taken from its message. */
export function strictFrames(e: unknown, roots: readonly string[]): StrictFrame[] {
  // V8 starts the stack with "Name: message", which can span lines and can imitate frames. Skip
  // exactly that header; if the stack does not begin with it, parse nothing rather than guess.
  let stack: string[] = [];
  if (e instanceof Error && typeof e.stack === 'string') {
    const header = e.message ? `${e.name}: ${e.message}` : String(e.name);
    if (e.stack.startsWith(header)) stack = e.stack.slice(header.length).split('\n');
  }
  const frames: StrictFrame[] = [];
  for (const line of stack) {
    const m = STRICT_FRAME.exec(line);
    if (!m) continue;
    frames.push({ function: m[1] && STRICT_FN.test(m[1]) ? m[1] : '?', filename: strictPath(m[2], roots), lineno: Number(m[3]), colno: Number(m[4]), in_app: !m[2].includes('node_modules') });
  }
  return frames.slice(0, STRICT_MAX_FRAMES).reverse();
}

/** One event built from the allowlist. */
export function strictEvent(env: ObservabilityEnv, e: unknown, where: string, profile: StrictProfile, deps: StrictDeps = {}): StrictEvent {
  const name = e instanceof Error && STRICT_NAMES.has(e.name) ? e.name : 'Error';
  const label = STRICT_WHERE.test(where) ? where : 'worker';
  const now = deps.now ?? Date.now;
  const id = deps.id ?? (() => crypto.randomUUID().replaceAll('-', ''));
  return {
    event_id: id(),
    timestamp: now() / 1000,
    platform: 'javascript',
    level: 'error',
    environment: environmentOf(env),
    release: releaseOf(env),
    tags: { service: profile.service, where: label, 'tankster.kit': KIT_VERSION },
    sdk: { name: 'tankster.kit.strict', version: KIT_VERSION },
    exception: { values: [{ type: name, value: `${name} in ${label}`, stacktrace: { frames: strictFrames(e, profile.roots) } }] },
  };
}

/** A reporter with its own rate window. Keep one per isolate (module scope). */
export function createStrictReporter(profile: StrictProfile) {
  // A bad root is a configuration mistake: fail where it is made, not by sending less (or more).
  const bad = (profile?.roots ?? []).filter((r) => !strictRootOk(r));
  if (!profile?.roots?.length || bad.length) throw new TypeError('strict reporter roots must be relative folders ending in "/", such as "worker/"');
  let windowStart = 0;
  let sentInWindow = 0;
  return {
    /** Send one error. Resolves whatever happens; with no DSN it does nothing at all. */
    async report(env: ObservabilityEnv, e: unknown, where: string, deps: StrictDeps = {}): Promise<void> {
      try {
        const dsn = parseDsn(env?.SENTRY_DSN);
        if (!dsn) return;
        const now = deps.now ?? Date.now;
        if (now() - windowStart > 60_000) {
          windowStart = now();
          sentInWindow = 0;
        }
        if (++sentInWindow > STRICT_PER_MINUTE) return;
        const event = strictEvent(env, e, where, profile, deps);
        const body = `${JSON.stringify({ event_id: event.event_id, sent_at: new Date(now()).toISOString() })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
        const send = deps.fetch ?? ((url, init) => fetch(url, init));
        await send(`https://${dsn.host}/api/${dsn.project}/envelope/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=tankster.kit.strict/${KIT_VERSION}, sentry_key=${dsn.key}` },
          body,
          signal: AbortSignal.timeout(STRICT_TIMEOUT_MS),
        });
      } catch {
        // Reporting a failure must never become one.
      }
    },
  };
}
