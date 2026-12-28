// Administrative: refund whole jackets from a paid order.
//
// Requires a Supabase Auth session belonging to a registered administrator. The quantity
// is bounded by the database under the reservation row lock, not here: this endpoint
// cannot refund more than was bought however it is called.
import { createServiceDb } from '../_shared/db.ts'
import { json, makeLogger, preflight } from '../_shared/http.ts'
import { refundReservation } from '../_shared/orchestration.ts'
import { StripePaymentProvider } from '../_shared/stripe-provider.ts'

const log = makeLogger('admin-refund')

Deno.serve(async (req) => {
  const pre = preflight(req)
  if (pre) return pre
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  const bearer = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '')
  if (!bearer) return json({ error: 'unauthorized' }, 401)

  const { data: auth, error: authError } = await db.client.auth.getUser(bearer)
  if (authError || !auth.user) return json({ error: 'unauthorized' }, 401)

  const isAdmin = await db.scalar<boolean>('is_admin_user', { p_user_id: auth.user.id })
  if (!isAdmin) return json({ error: 'forbidden' }, 403)

  let body: { reservation_id?: unknown; quantity?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }

  const reservationId = typeof body.reservation_id === 'string' ? body.reservation_id : null
  const quantity = typeof body.quantity === 'number' ? Math.trunc(body.quantity) : 1
  if (!reservationId) return json({ error: 'reservation_id_required' }, 400)
  if (quantity < 1 || quantity > 100) return json({ error: 'quantity_out_of_range' }, 400)

  const provider = new StripePaymentProvider(Deno.env.get('STRIPE_SECRET_KEY')!)
  const outcome = await refundReservation(
    db, provider, reservationId, quantity, `admin:${auth.user.id}`, log,
  )

  // A refusal is the database enforcing a bound, which is the system working.
  const status = outcome.status === 'refused' ? 409 : outcome.status === 'not_found' ? 404 : 200
  return json(
    { outcome: outcome.status, detail: outcome.detail ?? null, refund_id: outcome.refundId ?? null },
    status,
  )
})
