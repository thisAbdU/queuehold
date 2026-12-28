// Public: join the waiting list for a product, asking for 1-3 jackets.
//
// The only write a member of the public can cause. Rate limited, and every field is
// re-validated inside join_waitlist -- the browser's selector is a convenience, the
// database's CHECK constraint is the guarantee.
import { createServiceDb } from '../_shared/db.ts'
import { callerKey, json, makeLogger, preflight, withinRateLimit } from '../_shared/http.ts'

const log = makeLogger('join')

interface JoinResult {
  outcome: string
  position: number | null
  quantity_requested: number
}

Deno.serve(async (req) => {
  const pre = preflight(req)
  if (pre) return pre

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

  // What the page needs to name what it is queueing for. Nothing about stock, nothing
  // about anyone already in line.
  if (req.method === 'GET') {
    if (!(await withinRateLimit(db, `join:${callerKey(req)}`, 60, 60))) {
      return json({ error: 'rate_limited' }, 429)
    }
    return json({ products: await db.call('public_products') })
  }

  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  let body: { product_id?: unknown; email?: unknown; full_name?: unknown; quantity?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }

  const productId = typeof body.product_id === 'string' ? body.product_id : null
  const email = typeof body.email === 'string' ? body.email.slice(0, 254) : ''
  const fullName = typeof body.full_name === 'string' ? body.full_name.slice(0, 80) : ''
  const quantity = typeof body.quantity === 'number' ? Math.trunc(body.quantity) : 1
  if (!productId) return json({ error: 'product_id_required' }, 400)

  if (!(await withinRateLimit(db, `join:${callerKey(req)}`, 10, 60))) {
    return json({ error: 'rate_limited' }, 429)
  }

  const [result] = await db.call<JoinResult>('join_waitlist', {
    p_product_id: productId,
    p_email: email,
    p_full_name: fullName,
    p_quantity: quantity,
  })
  if (!result) return json({ error: 'join_failed' }, 500)

  if (result.outcome.startsWith('invalid_') || result.outcome === 'unknown_product') {
    return json({ error: result.outcome }, 400)
  }

  // The address is deliberately absent from this log line.
  log('waitlist.join', { outcome: result.outcome, quantity: result.quantity_requested })
  return json({ outcome: result.outcome, position: result.position, quantity: result.quantity_requested })
})
