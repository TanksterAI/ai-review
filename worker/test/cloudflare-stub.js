// The tests run in Node, which has no `cloudflare:workers`. This maps that one specifier to a stand-in for
// WorkerEntrypoint (what the runtime gives it: the constructor's ctx and env). Loaded by `npm test` (--import).
import { registerHooks } from "node:module";

const STUB = "data:text/javascript," + encodeURIComponent("export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: STUB, shortCircuit: true };
    return next(specifier, context);
  },
});
