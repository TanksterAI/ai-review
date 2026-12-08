// Errors to Sentry through the Tankster observability kit's strict mode (observability.ts, a
// byte-for-byte copy of TanksterAI/mcp-workers shared/observability.ts: change it there, then copy
// it here). This Worker reads other people's diffs, so what leaves is built from an allowlist: the
// error's built-in name, a fixed label and its stack frames, never its message. Off without
// SENTRY_DSN; never throws; ten events a minute per isolate.
import { createStrictReporter } from "./observability.ts";

const reporter = createStrictReporter({ service: "ai-review", roots: ["worker/"] });

// The platform resets a Durable Object when a new version is deployed; the alarm runs again on
// the new code. Expected on every deploy, so not an error worth an event. (The message is read
// here, inside the Worker, and never sent.)
const DEPLOY_RESET = "Durable Object reset because its code was updated.";

export function report(env, e, where, deps) {
  if (e instanceof Error && e.message === DEPLOY_RESET) return Promise.resolve();
  return reporter.report(env, e, where, deps);
}
