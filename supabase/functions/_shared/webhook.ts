import Stripe from 'stripe'
import { captureReservation } from './orchestration.ts'
import type { PaymentProvider } from './provider.ts'
import { noopLogger, type Db, type Logger, type PaymentResolution } from './types.ts'

/** The subset of a Stripe event this application is willing to act on. */
export interface StripeEventLike {
  id: string
  type: string
  livemode: boolean
  data: {
    object: {
      id: string
      object: string
      amount?: number
      amount_received?: number
      currency?: string
      status?: string
      last_payment_error?: { code?: string; message?: string } | null
      /** refund objects carry the intent they belong to. */
      payment_intent?: string | { id: string } | null
    }
  }
}

export class InvalidSignatureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidSignatureError'
  }
}

/**
 * Verifies the Stripe-Signature header against the UNMODIFIED raw body.
 *
 * constructEventAsync plus an explicit SubtleCrypto provider is required rather than the
 * synchronous constructEvent: WebCrypto is async on Deno, and the sync path silently has
 * no usable implementation there.
 */
export async function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
): Promise<StripeEventLike> {
  if (!signatureHeader) throw new InvalidSignatureError('missing Stripe-Signature header')
  if (!webhookSecret) throw new Error('STRIPE_WEBHOOK_SECRET is not set')

  try {
    const event = await Stripe.webhooks.constructEventAsync(
      rawBody,
      signatureHeader,
      webhookSecret,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    )
    return event as unknown as StripeEventLike
  } catch (error) {
    throw new InvalidSignatureError(error instanceof Error ? error.message : String(error))
  }
}

export interface WebhookOutcome {
  status: 'processed' | 'duplicate' | 'ignored' | 'quarantined'
  detail?: string
}

/**
 * Applies one verified Stripe event.
 *
 * Order matters: the event is claimed, the PaymentIntent is resolved against OUR payments
 * table (never against event metadata), amount and currency are re-verified, and only then
 * is any state moved. The event is marked processed last, once its effects are committed.
 *
 * Throwing from here is deliberate — the HTTP layer turns it into a non-2xx so Stripe
 * retries, and the event is left claimable rather than silently marked done.
 */
export async function handleStripeEvent(
  db: Db,
  provider: PaymentProvider,
  event: StripeEventLike,
  log: Logger = noopLogger,
): Promise<WebhookOutcome> {
  if (event.livemode) {
    throw new Error('live mode events are refused by this application')
  }

  const object = event.data.object
  const isRefund = object.object === 'refund'
  // A refund names the intent it refunds; a payment_intent event IS the intent. Either
  // way the id below is resolved against our own payments table, never trusted as given.
  const intentId = isRefund
    ? (typeof object.payment_intent === 'string' ? object.payment_intent : (object.payment_intent?.id ?? null))
    : object.object === 'payment_intent'
      ? object.id
      : null

  const claim = await db.scalar<string>('claim_stripe_event', {
    p_event_id: event.id,
    p_type: event.type,
    p_payment_intent_id: intentId,
    p_livemode: false,
    p_payload: event,
  })
  if (claim === 'duplicate') {
    return { status: 'duplicate' }
  }

  try {
    if (!intentId) {
      await db.scalar('mark_stripe_event', { p_event_id: event.id, p_status: 'ignored' })
      return { status: 'ignored', detail: 'not_a_payment_intent' }
    }

    // A PaymentIntent id only becomes a reservation by matching our own records.
    const [resolved] = await db.call<PaymentResolution>('resolve_payment_intent', {
      p_payment_intent_id: intentId,
    })
    if (!resolved) {
      await db.scalar('mark_stripe_event', { p_event_id: event.id, p_status: 'ignored' })
      log('webhook.unknown_payment_intent', { event_id: event.id })
      return { status: 'ignored', detail: 'unknown_payment_intent' }
    }

    // Refund amounts are a fraction of the order by design, so the whole-order amount
    // check below does not apply to them. finalize_refund bounds them instead, against
    // the captured total and the jackets the reservation still holds.
    if (isRefund) {
      const outcome = await applyRefund(db, event, intentId, log)
      await db.scalar('mark_stripe_event', {
        p_event_id: event.id,
        p_status: outcome.status === 'ignored' ? 'ignored' : 'processed',
        p_error: outcome.status === 'quarantined' ? (outcome.detail ?? null) : null,
      })
      return outcome
    }

    // Financial authority is our price, not the event's.
    if (object.amount !== undefined && object.amount !== resolved.amount_minor) {
      return quarantine(db, event, resolved, 'webhook_amount_mismatch', log)
    }
    if (object.currency !== undefined && object.currency !== resolved.currency) {
      return quarantine(db, event, resolved, 'webhook_currency_mismatch', log)
    }

    const outcome = await apply(db, provider, event, resolved, log)
    await db.scalar('mark_stripe_event', {
      p_event_id: event.id,
      p_status: outcome.status === 'ignored' ? 'ignored' : 'processed',
      p_error: outcome.status === 'quarantined' ? (outcome.detail ?? null) : null,
    })
    return outcome
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await db.scalar('mark_stripe_event', {
      p_event_id: event.id,
      p_status: 'failed',
      p_error: message,
    })
    throw error
  }
}

/**
 * Refund events, ours and the dashboard's alike.
 *
 * record_external_refund is the single entry point: it recognises a refund we already
 * know by its Stripe id, adopts one we issued but had not yet learned the id of, and
 * records a genuinely external one. Inventory moves only inside finalize_refund, only on
 * `succeeded`, and only once -- so twenty deliveries of the same event release one jacket.
 */
async function applyRefund(
  db: Db,
  event: StripeEventLike,
  intentId: string,
  log: Logger,
): Promise<WebhookOutcome> {
  const object = event.data.object
  if (typeof object.amount !== 'number') {
    log('ALERT.refund_event_without_amount', { event_id: event.id })
    return { status: 'quarantined', detail: 'refund_without_amount' }
  }

  const result = await db.scalar<string>('record_external_refund', {
    p_payment_intent_id: intentId,
    p_stripe_refund_id: object.id,
    p_amount_minor: object.amount,
    // Anything Stripe has not settled releases nothing.
    p_status: ['succeeded', 'failed', 'canceled'].includes(object.status ?? '')
      ? object.status
      : 'pending',
    p_event_id: event.id,
  })

  if (result === 'needs_review') {
    log('ALERT.refund_needs_reconciliation', { event_id: event.id, refund_id: object.id })
    return { status: 'quarantined', detail: 'refund_needs_reconciliation' }
  }
  if (result === 'unknown_payment_intent') {
    return { status: 'ignored', detail: result }
  }
  return { status: 'processed', detail: `refund:${result}` }
}

async function quarantine(
  db: Db,
  event: StripeEventLike,
  resolved: PaymentResolution,
  reason: string,
  log: Logger,
): Promise<WebhookOutcome> {
  await db.scalar('quarantine_reservation', {
    p_reservation_id: resolved.reservation_id,
    p_reason: reason,
  })
  await db.scalar('mark_stripe_event', { p_event_id: event.id, p_status: 'processed', p_error: reason })
  log('ALERT.webhook_mismatch', { event_id: event.id, reason })
  return { status: 'quarantined', detail: reason }
}

async function apply(
  db: Db,
  provider: PaymentProvider,
  event: StripeEventLike,
  resolved: PaymentResolution,
  log: Logger,
): Promise<WebhookOutcome> {
  const object = event.data.object
  const reservationId = resolved.reservation_id

  switch (event.type) {
    // The card has been authorised. This is the webhook's primary job and the backup for
    // the customer's own browser call: claim capture while the reservation is still valid.
    case 'payment_intent.amount_capturable_updated': {
      await db.scalar('record_payment_status', {
        p_reservation_id: reservationId,
        p_payment_intent_id: object.id,
        p_status: 'requires_capture',
        p_event_id: event.id,
      })
      const result = await captureReservation(db, provider, reservationId, log, event.id)
      return { status: 'processed', detail: `capture:${result.status}` }
    }

    // Capture completed. Record the sale; finalize_sale re-verifies everything and is
    // idempotent, so a redelivery or an out-of-order arrival changes nothing.
    case 'payment_intent.succeeded': {
      // Never substitute the expected amount for a missing one. The fallback would assert
      // exactly the thing this call exists to verify, so an event without amount_received
      // would record a full sale for what might have been a partial capture.
      if (typeof object.amount_received !== 'number') {
        await db.scalar('quarantine_reservation', {
          p_reservation_id: reservationId,
          p_reason: 'succeeded_event_without_amount_received',
        })
        log('ALERT.webhook_missing_amount', { event_id: event.id })
        return { status: 'quarantined', detail: 'missing_amount_received' }
      }

      const result = await db.scalar<string>('finalize_sale', {
        p_reservation_id: reservationId,
        p_payment_intent_id: object.id,
        p_amount_captured_minor: object.amount_received,
        p_currency: object.currency ?? resolved.currency,
        p_event_id: event.id,
      })
      if (result === 'unexpected_success' || result.endsWith('_mismatch')) {
        log('ALERT.webhook_unexpected_success', { event_id: event.id, result })
        return { status: 'quarantined', detail: result }
      }
      return { status: 'processed', detail: `sale:${result}` }
    }

    // Authorisation failed. The reservation stays HELD so the customer can retry on the
    // SAME PaymentIntent for whatever time remains. No second intent is ever created.
    case 'payment_intent.payment_failed': {
      await db.scalar('record_payment_status', {
        p_reservation_id: reservationId,
        p_payment_intent_id: object.id,
        p_status: 'failed',
        p_event_id: event.id,
        p_error: object.last_payment_error?.code ?? 'payment_failed',
      })
      return { status: 'processed', detail: 'payment_failed' }
    }

    case 'payment_intent.canceled': {
      if (resolved.reservation_state === 'CLOSING') {
        const result = await db.scalar<string>('finalize_cancellation', {
          p_reservation_id: reservationId,
          p_result: 'canceled',
          p_detail: 'stripe_webhook',
        })
        return { status: 'processed', detail: `cancel:${result}` }
      }
      await db.scalar('record_payment_status', {
        p_reservation_id: reservationId,
        p_payment_intent_id: object.id,
        p_status: 'canceled',
        p_event_id: event.id,
      })
      return { status: 'processed', detail: 'canceled' }
    }

    // charge.refunded is deliberately not acted on: it reports a running total rather
    // than one refund, so it cannot be made idempotent per refund. The refund.* events
    // above carry the refund id we key on, and they are what move inventory.
    default:
      return { status: 'ignored', detail: event.type }
  }
}
