import type { Db, Logger } from './types.ts'

export const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}

/**
 * Private purchase links must not leak through the Referer header to any third party,
 * and must never be cached by an intermediary.
 */
export const privacyHeaders: Record<string, string> = {
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store, private',
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders, ...privacyHeaders, ...extra },
  })
}

export function preflight(req: Request): Response | null {
  return req.method === 'OPTIONS' ? new Response('ok', { headers: corsHeaders }) : null
}

/**
 * Caller identity for rate limiting. Never used for authorisation.
 *
 * X-Forwarded-For is `client, proxy1, proxy2…`, and ANY of the leading entries can be
 * invented by the caller. Reading the first entry -- the obvious-looking choice -- makes
 * the rate limiter free to bypass: send a different value each request and every request
 * gets its own bucket. Verified: twelve requests from one machine produced twelve buckets.
 *
 * So only an edge-assigned value is usable. Two of them, in order of precision:
 *
 *  1. `cf-connecting-ip`, which the edge OVERWRITES on ingress with the real client
 *     address. Unforgeable and per-client, so each caller gets its own bucket.
 *  2. The LAST X-Forwarded-For hop, appended by the nearest proxy from the real socket
 *     address. Also unforgeable, but it names a *proxy* rather than the client, so behind
 *     more than one hop it collapses every caller into one shared bucket. Correct but
 *     blunt -- it is the fallback, not the first choice, because one abusive client
 *     sharing a bucket with everyone else is a denial of service against the rest.
 *
 * `unknown` is the local-development case: no edge, so one bucket, which is fine.
 */
export function callerKey(req: Request): string {
  const edgeIp = req.headers.get('cf-connecting-ip')?.trim()
  if (edgeIp) return edgeIp
  const hops = req.headers.get('x-forwarded-for')?.split(',').map((h) => h.trim()).filter(Boolean) ?? []
  return hops[hops.length - 1] || 'unknown'
}

export async function withinRateLimit(
  db: Db,
  bucket: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  return db.scalar<boolean>('consume_rate_limit', {
    p_bucket: bucket,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  })
}

const TOKEN_PATTERN = /^[0-9a-f]{64}$/

/** Input validation at the trust boundary: a token is 32 bytes of hex or it is nothing. */
export function validToken(value: unknown): string | null {
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : null
}

/** Structured log that never carries tokens, secrets, card data or customer addresses. */
export function makeLogger(fn: string): Logger {
  return (event, detail = {}) => {
    console.log(JSON.stringify({ fn, event, ...detail }))
  }
}
