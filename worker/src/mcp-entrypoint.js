// The service-binding side of the MCP server (docs/adr/0002). McpEntrypoint (index.js) calls serveTrusted for every
// request the mcp-workers front door sends; nothing else does. The front door has already signed the owner in (Google
// sign-in and ALLOWED_EMAIL), so no GitHub token is read from the request: every GitHub check uses the GitHub App's
// installation token, scoped to one TanksterAI repository and to read of its pull requests, and the person who asks
// for a review is MCP_OWNER_LOGIN (mcp.js, ownerLogin).
//
// Kept apart from index.js, with no `cloudflare:workers` import, so the tests can reach it.

import { createEffects } from "./effects.js";
import { handleMcpTrusted } from "./mcp.js";
import { appConfig } from "./setup.js";

const PATH_RE = /^\/repos\/TanksterAI\/([A-Za-z0-9._-]+)(?:\/pulls\/([1-9]\d{0,9}))?$/;
const READ_TIMEOUT_MS = 15_000;

// {get(path), canWrite(repoFull, login)} over the App. get answers only /repos/TanksterAI/<name> and
// /repos/TanksterAI/<name>/pulls/<n> (a GET), with a token for that one repository and pull_requests:read.
export function trustedGithub(effects) {
  const app = effects.app;
  return {
    async get(path) {
      const m = PATH_RE.exec(String(path));
      if (!m || m[1] === "." || m[1] === "..") throw new Error(`not an allowed path: ${String(path).slice(0, 60)}`);
      const token = await app.installationToken([m[1]], { pull_requests: "read" });
      try {
        return await app.call("GET", path, { token, timeoutMs: READ_TIMEOUT_MS });
      } catch (e) {
        if (e?.status === 404) return null;
        throw e;
      }
    },
    canWrite: (repoFull, login) => effects.canWrite(repoFull, login),
  };
}

// POST /mcp only; anything else is a 404 (this is not a website, and it has no other route).
export async function serveTrusted(request, env, ctx, deps) {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || request.method !== "POST") return new Response("Not found", { status: 404 });
  const app = await appConfig(env);
  if (!app?.appId || !app?.pem) return new Response("The reviewer's GitHub App is not set up.", { status: 503 });
  const effects = createEffects(env, { config: app });
  return handleMcpTrusted(request, env, { fetch: (...a) => fetch(...a), slug: app.slug, trusted: trustedGithub(effects), bench: deps.bench, ask: deps.ask });
}
