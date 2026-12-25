// Public: resolve a private purchase link into the state of its reservation.
//
// Runs as service_role because anon holds no database privileges at all. The response
// contains only what the page needs, and the client secret only while the reservation is
// genuinely payable.
import { createServiceDb } from '../_shared/db.ts'
import { callerKey, json, makeLogger, preflight, validToken, withinRateLimit } from '../_shared/http.ts'
import type { PublicReservation } from '../_shared/types.ts'

const log = makeLogger('checkout')

Deno.serve(async (req) => {
  const pre = preflight(req)
  if (pre) return pre

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  const url = new URL(req.url)
  const token = validToken(url.searchParams.get('token'))
  if (!token) return json({ error: 'invalid_token' }, 400)

  if (!(await withinRateLimit(db, `checkout:${callerKey(req)}`, 120, 60))) {
    return json({ error: 'rate_limited' }, 429)
  }

  const [reservation] = await db.call<PublicReservation>('get_reservation_by_token', { p_token: token })
  if (!reservation) {
    log('checkout.not_found')
    return json({ error: 'not_found' }, 404)
  }

  return json({ reservation })
})
