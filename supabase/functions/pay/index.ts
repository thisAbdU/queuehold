// Public: the customer's browser calls this immediately after Stripe.js reports a
// successful authorisation.
//
// This endpoint cannot mark anything paid. It asks the database whether the reservation
// may still be captured; the database decides, under lock, against its own clock.
import { createServiceDb } from '../_shared/db.ts'
import { captureReservation, expireReservation } from '../_shared/orchestration.ts'
import { callerKey, json, makeLogger, preflight, validToken, withinRateLimit } from '../_shared/http.ts'
import { StripePaymentProvider } from '../_shared/stripe-provider.ts'
import type { PublicReservation } from '../_shared/types.ts'

const log = makeLogger('pay')

Deno.serve(async (req) => {
  const pre = preflight(req)
  if (pre) return pre
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  let body: { token?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }

  const token = validToken(body.token)
  if (!token) return json({ error: 'invalid_token' }, 400)

  if (!(await withinRateLimit(db, `pay:${callerKey(req)}`, 30, 60))) {
    return json({ error: 'rate_limited' }, 429)
  }

  const [reservation] = await db.call<PublicReservation>('get_reservation_by_token', { p_token: token })
  if (!reservation) return json({ error: 'not_found' }, 404)

  const provider = new StripePaymentProvider(Deno.env.get('STRIPE_SECRET_KEY')!)
  const outcome = await captureReservation(db, provider, reservation.reservation_id, log)

  // Expiration enforcement does not depend on the scheduler running. If this request found
  // the reservation past its deadline, close it here and now.
  if (outcome.status === 'expired') {
    await expireReservation(db, provider, reservation.reservation_id, log)
  }

  const [refreshed] = await db.call<PublicReservation>('get_reservation_by_token', { p_token: token })
  return json({ outcome: outcome.status, detail: outcome.detail ?? null, reservation: refreshed ?? null })
})
