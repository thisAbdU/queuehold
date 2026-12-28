// Administrative: add physical jackets and offer them down the queue.
//
// Requires a Supabase Auth session belonging to a registered administrator. The restock
// itself and the FIFO allocation happen in one database transaction; the PaymentIntents
// are created afterwards, outside it.
import { createServiceDb } from '../_shared/db.ts'
import { json, makeLogger, preflight } from '../_shared/http.ts'
import { armAllocations } from '../_shared/orchestration.ts'
import { deliverPendingNotifications } from '../_shared/notify.ts'
import { StripePaymentProvider } from '../_shared/stripe-provider.ts'
import type { Allocation } from '../_shared/types.ts'

const log = makeLogger('admin-restock')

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

  let body: { product_id?: unknown; quantity?: unknown; request_id?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'invalid_body' }, 400)
  }

  const productId = typeof body.product_id === 'string' ? body.product_id : null
  const quantity = typeof body.quantity === 'number' ? Math.trunc(body.quantity) : 3
  // Identifies the administrator's intent, not this HTTP attempt: the browser keeps it
  // across retries, so a restock whose response was lost is recognised rather than redone.
  const requestId = typeof body.request_id === 'string' && body.request_id.length <= 100
    ? body.request_id
    : null
  if (!productId) return json({ error: 'product_id_required' }, 400)
  if (quantity < 1 || quantity > 100) return json({ error: 'quantity_out_of_range' }, 400)

  let allocations: Allocation[]
  try {
    allocations = await db.call<Allocation>('restock_inventory', {
      p_product_id: productId,
      p_quantity: quantity,
      p_purchase_base_url: Deno.env.get('PUBLIC_APP_URL') ?? 'http://localhost:5173',
      p_actor: `admin:${auth.user.id}`,
      p_request_id: requestId,
    })
  } catch (error) {
    // Both of these are the database refusing deliberately, which is the system working.
    const code = (error as { code?: string }).code
    if (code === 'QH001') {
      log('restock.refused', { reason: 'stock_cap_reached' })
      return json({ error: 'stock_cap_reached' }, 409)
    }
    if (code === 'QH002') {
      log('restock.refused', { reason: 'already_applied' })
      return json({ error: 'already_applied' }, 409)
    }
    throw error
  }

  const provider = new StripePaymentProvider(Deno.env.get('STRIPE_SECRET_KEY')!)
  const armed = await armAllocations(db, provider, allocations, log)

  const delivery = await deliverPendingNotifications(db, {
    resendApiKey: Deno.env.get('RESEND_API_KEY') ?? undefined,
    fromAddress: Deno.env.get('RESEND_FROM') ?? undefined,
  }, log)

  log('restock.complete', { quantity, allocated: allocations.length })
  // Purchase tokens are deliberately absent from this response.
  return json({
    restocked: quantity,
    allocated: allocations.length,
    armed: armed.map((a) => ({ reservation_id: a.reservationId, status: a.status })),
    notifications: delivery,
  })
})
