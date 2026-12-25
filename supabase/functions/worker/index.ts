// The scheduled expiration and recovery worker.
//
// Invoked every minute by pg_cron via pg_net (see the worker migration), and manually
// during demonstrations. Protected by a shared secret rather than a user session: there is
// no user here, and the anon key is not an authorisation control.
import { createServiceDb } from '../_shared/db.ts'
import { json, makeLogger } from '../_shared/http.ts'
import { StripePaymentProvider } from '../_shared/stripe-provider.ts'
import { runWorker } from '../_shared/worker.ts'

const log = makeLogger('worker')

/** Length-safe, non-short-circuiting comparison. */
function secretsMatch(presented: string, expected: string): boolean {
  if (presented.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < presented.length; i += 1) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i)
  }
  return diff === 0
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  const expected = Deno.env.get('WORKER_SECRET')
  if (!expected) {
    log('worker.secret_not_configured')
    return json({ error: 'worker_not_configured' }, 503)
  }
  if (!secretsMatch(req.headers.get('x-worker-secret') ?? '', expected)) {
    log('worker.unauthorized')
    return json({ error: 'unauthorized' }, 401)
  }

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const provider = new StripePaymentProvider(Deno.env.get('STRIPE_SECRET_KEY')!)

  const summary = await runWorker(
    db,
    provider,
    {
      purchaseBaseUrl: Deno.env.get('PUBLIC_APP_URL') ?? 'http://localhost:5173',
      resendApiKey: Deno.env.get('RESEND_API_KEY') ?? undefined,
      fromAddress: Deno.env.get('RESEND_FROM') ?? undefined,
    },
    log,
  )

  // A pass that hit errors still returns 200: the work it did complete is committed, and
  // the next pass picks up the rest. A non-2xx would only make pg_cron noisier.
  return json(summary)
})
