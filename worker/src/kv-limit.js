// Whether an error is Cloudflare's "daily KV limit reached" (free plan; "KV get() limit exceeded for the day.").
// It lives here, not in index.js, so the readers behind /healthz can pass it on without importing the entry point.
export function isKvDailyLimit(e) {
  return /^KV (get|put|delete|list)\(\) limit exceeded for the day/i.test(String(e?.message ?? ""));
}
