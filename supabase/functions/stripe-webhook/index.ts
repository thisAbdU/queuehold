// Stripe webhook receiver.
//
// Signature is verified against the raw, unmodified body before anything else happens.
// A 2xx is returned only once the event's effects are committed, or the event is a
// confirmed duplicate. Anything else returns 5xx so Stripe retries.
import { createServiceDb } from '../_shared/db.ts'
import { json, makeLogger } from '../_shared/http.ts'
import { StripePaymentProvider } from '../_shared/stripe-provider.ts'
import { handleStripeEvent, InvalidSignatureError, verifyStripeSignature } from '../_shared/webhook.ts'

const log = makeLogger('stripe-webhook')

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  // .text(), not .json(): verification depends on the exact bytes Stripe signed.
  const rawBody = await req.text()
  const signature = req.headers.get('stripe-signature')

  let event
  try {
    event = await verifyStripeSignature(rawBody, signature, Deno.env.get('STRIPE_WEBHOOK_SECRET')!)
  } catch (error) {
    if (error instanceof InvalidSignatureError) {
      log('webhook.invalid_signature')
      return json({ error: 'invalid_signature' }, 400)
    }
    throw error
  }

  if (event.livemode) {
    log('webhook.livemode_refused', { event_id: event.id })
    return json({ error: 'livemode_refused' }, 400)
  }

  const db = createServiceDb(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const provider = new StripePaymentProvider(Deno.env.get('STRIPE_SECRET_KEY')!)

  try {
    const outcome = await handleStripeEvent(db, provider, event, log)
    log('webhook.handled', { event_id: event.id, type: event.type, status: outcome.status })
    return json({ received: true, ...outcome })
  } catch (error) {
    // Do not acknowledge work that is not durably recorded. Stripe will redeliver.
    log('webhook.failed', { event_id: event.id, type: event.type })
    return json({ error: 'processing_failed', message: String(error) }, 500)
  }
})
