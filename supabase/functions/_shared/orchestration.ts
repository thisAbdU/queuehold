import {
  ProviderAmbiguousError,
  ProviderDefiniteError,
  toPaymentStatus,
  type PaymentIntentView,
  type PaymentProvider,
} from './provider.ts'
import {
  noopLogger,
  type ActivationResult,
  type Allocation,
  type ArmSpec,
  type CaptureClaim,
  type Db,
  type ExpiryClaim,
  type Logger,
  type PaymentResolution,
  type RefundClaim,
} from './types.ts'

/**
 * Every flow here follows the same shape, and the shape is the point:
 *
 *   tx 1  claim atomically in the database and commit
 *   ----  call Stripe with NO transaction open
 *   tx 2  finalise atomically
 *
 * A crash between tx 1 and tx 2 leaves a committed payment_operations row whose stable
 * idempotency key lets the work be replayed without duplicating anything at Stripe.
 */

export interface ArmOutcome {
  reservationId: string
  status: 'armed' | 'already_active' | 'deferred' | 'quarantined' | 'failed'
  paymentIntentId?: string
  detail?: string
}

/**
 * Creates one PaymentIntent per allocated reservation and arms its private link.
 *
 * The 30 minute clock starts inside activate_reservation, not here, so a slow Stripe call
 * does not eat into the customer's window.
 */
export async function armAllocations(
  db: Db,
  provider: PaymentProvider,
  allocations: ArmSpec[],
  log: Logger = noopLogger,
): Promise<ArmOutcome[]> {
  const outcomes: ArmOutcome[] = []

  for (const allocation of allocations) {
    let intent: PaymentIntentView

    try {
      intent = await provider.createIntent({
        amountMinor: allocation.amount_minor,
        currency: allocation.currency,
        // Stable, derived from the reservation id. A replay returns the SAME intent.
        idempotencyKey: allocation.idempotency_key,
        reservationId: allocation.reservation_id,
        customerId: allocation.customer_id,
      })
    } catch (error) {
      if (error instanceof ProviderAmbiguousError) {
        // The response was lost. An intent may well exist at Stripe. Do NOT create another.
        // Try to find the existing one; if that fails too, leave the reservation in
        // CREATING with its operation pending and let the recovery worker replay the key.
        const recovered = await provider
          .findIntentByReservation(allocation.reservation_id)
          .catch(() => null)
        if (!recovered) {
          await db.scalar('defer_payment_operation', {
            p_reservation_id: allocation.reservation_id,
            p_kind: 'create_payment_intent',
            p_error: error.message,
          })
          log('payment_intent.create_ambiguous', { reservation_id: allocation.reservation_id })
          outcomes.push({ reservationId: allocation.reservation_id, status: 'deferred', detail: error.code })
          continue
        }
        intent = recovered
      } else {
        const message = error instanceof Error ? error.message : String(error)
        const deferred = await db.scalar<string>('defer_payment_operation', {
          p_reservation_id: allocation.reservation_id,
          p_kind: 'create_payment_intent',
          p_error: message,
        })
        if (deferred === 'exhausted') {
          await db.scalar('quarantine_reservation', {
            p_reservation_id: allocation.reservation_id,
            p_reason: 'payment_intent_creation_failed',
          })
          outcomes.push({ reservationId: allocation.reservation_id, status: 'quarantined', detail: message })
        } else {
          outcomes.push({ reservationId: allocation.reservation_id, status: 'failed', detail: message })
        }
        continue
      }
    }

    outcomes.push(await adoptIntent(db, allocation, intent, log))
  }

  return outcomes
}

/** tx 2 of allocation: persist the intent and start the countdown. */
async function adoptIntent(
  db: Db,
  allocation: ArmSpec,
  intent: PaymentIntentView,
  log: Logger,
): Promise<ArmOutcome> {
  if (intent.livemode) {
    await db.scalar('quarantine_reservation', {
      p_reservation_id: allocation.reservation_id,
      p_reason: 'live_mode_payment_intent',
    })
    return { reservationId: allocation.reservation_id, status: 'quarantined', detail: 'livemode' }
  }
  if (intent.amountMinor !== allocation.amount_minor || intent.currency !== allocation.currency) {
    await db.scalar('quarantine_reservation', {
      p_reservation_id: allocation.reservation_id,
      p_reason: 'payment_intent_amount_mismatch',
    })
    return { reservationId: allocation.reservation_id, status: 'quarantined', detail: 'amount_mismatch' }
  }

  const [result] = await db.call<ActivationResult>('activate_reservation', {
    p_reservation_id: allocation.reservation_id,
    p_payment_intent_id: intent.id,
    p_client_secret: intent.clientSecret,
    p_status: toPaymentStatus(intent.status),
  })

  if (!result) {
    return { reservationId: allocation.reservation_id, status: 'failed', detail: 'activation_returned_nothing' }
  }

  if (result.outcome === 'payment_intent_mismatch') {
    // Two different intents exist for one reservation. Never silently adopt one: the other
    // could still be captured. A human decides which to cancel.
    await db.scalar('quarantine_reservation', {
      p_reservation_id: allocation.reservation_id,
      p_reason: 'duplicate_payment_intent',
    })
    log('payment_intent.duplicate', { reservation_id: allocation.reservation_id })
    return { reservationId: allocation.reservation_id, status: 'quarantined', detail: 'duplicate_payment_intent' }
  }

  return {
    reservationId: allocation.reservation_id,
    status: result.outcome === 'activated' ? 'armed' : 'already_active',
    paymentIntentId: intent.id,
  }
}

export interface CaptureOutcome {
  reservationId: string
  status:
    | 'sold'
    | 'expired'
    | 'failed'
    | 'pending_reconciliation'
    | 'quarantined'
    | 'not_ready'
    | 'not_found'
  detail?: string
}

/**
 * Claim the right to capture, then capture, then record the sale.
 *
 * Called from three places — the customer's browser after confirmPayment, the webhook on
 * payment_intent.amount_capturable_updated, and the recovery worker — and is safe from all
 * three simultaneously.
 */
export async function captureReservation(
  db: Db,
  provider: PaymentProvider,
  reservationId: string,
  log: Logger = noopLogger,
  eventId: string | null = null,
): Promise<CaptureOutcome> {
  const [claim] = await db.call<CaptureClaim>('claim_payment_capture', {
    p_reservation_id: reservationId,
  })
  if (!claim) return { reservationId, status: 'not_found' }

  switch (claim.outcome) {
    case 'already_sold':
      return { reservationId, status: 'sold', detail: 'already_sold' }
    case 'expired':
      return { reservationId, status: 'expired' }
    case 'quarantined':
      return { reservationId, status: 'quarantined' }
    case 'not_found':
      return { reservationId, status: 'not_found' }
    case 'not_ready':
    case 'no_payment_intent':
      return { reservationId, status: 'not_ready', detail: claim.outcome }
    case 'claimed':
    case 'already_claimed':
      break
  }

  const intentId = claim.payment_intent_id
  const idempotencyKey = claim.idempotency_key
  if (!intentId || !idempotencyKey) {
    return { reservationId, status: 'not_ready', detail: 'missing_payment_intent' }
  }

  // 'already_claimed' means someone else is mid-capture, or a previous attempt died after
  // capturing but before recording the sale. Find out what actually happened before acting.
  if (claim.outcome === 'already_claimed') {
    let current: PaymentIntentView
    try {
      current = await provider.retrieveIntent(intentId)
    } catch {
      return { reservationId, status: 'pending_reconciliation', detail: 'retrieve_failed' }
    }
    if (current.status === 'succeeded') {
      return finalize(db, reservationId, current, eventId, log)
    }
    if (current.status === 'canceled') {
      await db.scalar('release_capture_claim', {
        p_reservation_id: reservationId,
        p_reason: 'payment_intent_canceled',
      })
      return { reservationId, status: 'failed', detail: 'payment_intent_canceled' }
    }
    if (current.status !== 'requires_capture') {
      return { reservationId, status: 'pending_reconciliation', detail: current.status }
    }
    // Still capturable: fall through and capture with the shared idempotency key, which
    // makes a concurrent duplicate capture a no-op at Stripe.
  }

  let captured: PaymentIntentView
  try {
    captured = await provider.captureIntent(intentId, {
      idempotencyKey,
      amountMinor: claim.amount_minor ?? 0,
    })
  } catch (error) {
    if (error instanceof ProviderDefiniteError) {
      // Definitely did not capture — but find out why before giving the jacket back.
      const current = await provider.retrieveIntent(intentId).catch(() => null)
      if (current?.status === 'succeeded') {
        return finalize(db, reservationId, current, eventId, log)
      }
      await db.scalar('release_capture_claim', {
        p_reservation_id: reservationId,
        p_reason: error.code,
      })
      log('capture.failed', { reservation_id: reservationId, code: error.code })
      return { reservationId, status: 'failed', detail: error.code }
    }

    // Ambiguous: the capture may have succeeded. The reservation stays in CAPTURING, which
    // holds the jacket, and reconciliation resolves it. Releasing here could double-sell.
    const deferred = await db.scalar<string>('defer_payment_operation', {
      p_reservation_id: reservationId,
      p_kind: 'capture',
      p_error: error instanceof Error ? error.message : String(error),
    })
    if (deferred === 'exhausted') {
      await db.scalar('quarantine_reservation', {
        p_reservation_id: reservationId,
        p_reason: 'capture_outcome_unknown',
      })
      return { reservationId, status: 'quarantined', detail: 'capture_outcome_unknown' }
    }
    log('capture.ambiguous', { reservation_id: reservationId })
    return { reservationId, status: 'pending_reconciliation', detail: 'capture_ambiguous' }
  }

  if (captured.status === 'succeeded') {
    return finalize(db, reservationId, captured, eventId, log)
  }

  await db.scalar('release_capture_claim', {
    p_reservation_id: reservationId,
    p_reason: `unexpected_status_${captured.status}`,
  })
  return { reservationId, status: 'failed', detail: captured.status }
}

/** tx 2 of capture. finalize_sale re-verifies intent, amount and currency against our own row. */
async function finalize(
  db: Db,
  reservationId: string,
  intent: PaymentIntentView,
  eventId: string | null,
  log: Logger,
): Promise<CaptureOutcome> {
  const result = await db.scalar<string>('finalize_sale', {
    p_reservation_id: reservationId,
    p_payment_intent_id: intent.id,
    p_amount_captured_minor: intent.amountReceivedMinor,
    p_currency: intent.currency,
    p_event_id: eventId,
  })

  if (result === 'sold' || result === 'already_sold') {
    return { reservationId, status: 'sold', detail: result }
  }
  if (result === 'sold_after_expiry_claim') {
    log('ALERT.sale_after_expiry_claim', { reservation_id: reservationId })
    return { reservationId, status: 'sold', detail: result }
  }
  log('ALERT.finalize_rejected', { reservation_id: reservationId, result })
  return { reservationId, status: 'quarantined', detail: result }
}

export interface ExpiryOutcome {
  reservationId: string
  status: 'expired' | 'sold' | 'not_due' | 'not_expirable' | 'pending_reconciliation' | 'quarantined' | 'not_found'
  detail?: string | undefined
}

/**
 * Claim the expiry, cancel the authorisation, and only then release the jacket.
 *
 * A timer reaching zero is never sufficient. Until Stripe confirms the PaymentIntent is
 * dead, the jacket stays attached to this reservation.
 */
export async function expireReservation(
  db: Db,
  provider: PaymentProvider,
  reservationId: string,
  log: Logger = noopLogger,
): Promise<ExpiryOutcome> {
  const [claim] = await db.call<ExpiryClaim>('claim_reservation_expiry', {
    p_reservation_id: reservationId,
  })
  if (!claim) return { reservationId, status: 'not_found' }

  switch (claim.outcome) {
    case 'not_due':
      return { reservationId, status: 'not_due' }
    case 'not_expirable':
      return { reservationId, status: 'not_expirable' }
    case 'already_expired':
      return { reservationId, status: 'expired', detail: 'already_expired' }
    case 'not_found':
      return { reservationId, status: 'not_found' }
    case 'claimed':
    case 'already_claimed':
      break
  }

  return cancelAndFinalize(db, provider, reservationId, claim, log)
}

/**
 * Cancel the authorisation and release, shared by expiry and by a customer passing.
 *
 * Everything that keeps a release safe lives here and is therefore identical on both
 * paths: a definite rejection is interrogated rather than believed, a capture that won
 * anyway is honoured, and an ambiguous cancellation leaves the jackets in CLOSING and
 * retries instead of freeing them.
 *
 * `finalize_cancellation` decides what the ending means -- MISSED and a new round for an
 * expiry, back to WAITING at the original position for a pass -- from `declined_at`.
 */
async function cancelAndFinalize(
  db: Db,
  provider: PaymentProvider,
  reservationId: string,
  claim: ExpiryClaim,
  log: Logger,
): Promise<ExpiryOutcome> {
  const intentId = claim.payment_intent_id
  const idempotencyKey = claim.idempotency_key ?? `cancel:${reservationId}`

  if (!intentId) {
    // Never activated, so no authorisation can exist. Safe to release immediately.
    const result = await db.scalar<string>('finalize_cancellation', {
      p_reservation_id: reservationId,
      p_result: 'canceled',
      p_detail: 'no_payment_intent',
    })
    // finalize_cancellation reports 'expired' for a lapsed hold and 'declined' for a pass.
    // Both are the release succeeding; only an unrecognised result is a quarantine.
    return {
      reservationId,
      status: result === 'expired' || result === 'declined' ? 'expired' : 'quarantined',
      detail: result,
    }
  }

  let canceled: PaymentIntentView
  try {
    canceled = await provider.cancelIntent(intentId, { idempotencyKey })
  } catch (error) {
    if (error instanceof ProviderDefiniteError) {
      // Usually "already in a terminal state". Ask Stripe what that state actually is.
      const current = await provider.retrieveIntent(intentId).catch(() => null)
      if (current?.status === 'canceled') {
        canceled = current
      } else if (current?.status === 'succeeded') {
        // The capture won after all. The jacket was never released, so honour the sale.
        log('ALERT.capture_won_after_expiry_claim', { reservation_id: reservationId })
        const outcome = await finalize(db, reservationId, current, null, log)
        return { reservationId, status: outcome.status === 'sold' ? 'sold' : 'quarantined', detail: outcome.detail }
      } else {
        await db.scalar('quarantine_reservation', {
          p_reservation_id: reservationId,
          p_reason: `cancel_rejected_${error.code}`,
        })
        return { reservationId, status: 'quarantined', detail: error.code }
      }
    } else {
      // Ambiguous cancellation. The jacket stays held in CLOSING and we retry with backoff.
      // Releasing it now could hand out a jacket whose authorisation still captures.
      const deferred = await db.scalar<string>('defer_payment_operation', {
        p_reservation_id: reservationId,
        p_kind: 'cancel',
        p_error: error instanceof Error ? error.message : String(error),
      })
      if (deferred === 'exhausted') {
        await db.scalar('finalize_cancellation', {
          p_reservation_id: reservationId,
          p_result: 'ambiguous',
          p_detail: 'stripe_cancel_unresolved',
        })
        return { reservationId, status: 'quarantined', detail: 'stripe_cancel_unresolved' }
      }
      log('cancel.ambiguous', { reservation_id: reservationId })
      return { reservationId, status: 'pending_reconciliation', detail: 'cancel_ambiguous' }
    }
  }

  if (canceled.status !== 'canceled') {
    await db.scalar('quarantine_reservation', {
      p_reservation_id: reservationId,
      p_reason: `cancel_returned_${canceled.status}`,
    })
    return { reservationId, status: 'quarantined', detail: canceled.status }
  }

  const result = await db.scalar<string>('finalize_cancellation', {
    p_reservation_id: reservationId,
    p_result: 'canceled',
    p_detail: null,
  })
  // finalize_cancellation reports 'expired' for a lapsed hold and 'declined' for a pass.
  // Both are the release succeeding; only an unrecognised result is a quarantine.
  return {
    reservationId,
    status: result === 'expired' || result === 'declined' ? 'expired' : 'quarantined',
    detail: result,
  }
}

export interface DeclineOutcome {
  reservationId: string
  status: 'declined' | 'not_declinable' | 'not_partial' | 'expired' | 'pending_reconciliation' | 'quarantined' | 'not_found'
  detail?: string | undefined
}

/**
 * The customer passes on a partial offer.
 *
 * Deliberately the expiry path with a different claim in front of it: claim under the row
 * lock, cancel the authorisation, release only on Stripe's confirmation. Nothing about
 * "ambiguity never releases inventory" is re-implemented here, because none of it is
 * re-implemented at all -- cancelAndFinalize is the same code expiry runs.
 */
export async function declineOffer(
  db: Db,
  provider: PaymentProvider,
  reservationId: string,
  log: Logger = noopLogger,
): Promise<DeclineOutcome> {
  const [claim] = await db.call<ExpiryClaim>('claim_offer_decline', {
    p_reservation_id: reservationId,
  })
  if (!claim) return { reservationId, status: 'not_found' }

  switch (claim.outcome) {
    case 'not_found':
      return { reservationId, status: 'not_found' }
    case 'not_partial':
      return { reservationId, status: 'not_partial' }
    case 'not_due':
      // Past the deadline: expiry owns this reservation, not the customer.
      return { reservationId, status: 'expired' }
    case 'already_expired':
      return { reservationId, status: 'declined', detail: 'already_expired' }
    case 'not_expirable':
      return { reservationId, status: 'not_declinable', detail: claim.outcome }
    case 'claimed':
    case 'already_claimed':
      break
  }

  const outcome = await cancelAndFinalize(db, provider, reservationId, claim, log)
  if (outcome.status === 'expired') {
    log('offer.declined', { reservation_id: reservationId })
    return { reservationId, status: 'declined', detail: outcome.detail }
  }
  return { reservationId, status: outcome.status as DeclineOutcome['status'], detail: outcome.detail }
}

export interface RefundOutcome {
  reservationId: string
  refundId?: string | undefined
  status: 'released' | 'pending' | 'failed' | 'refused' | 'pending_reconciliation' | 'needs_review' | 'not_found'
  detail?: string | undefined
}

/**
 * Refund whole jackets from a paid order and put them back on the shelf.
 *
 * claim -> Stripe -> finalise, like everything else. The claim decides what is refundable
 * under the reservation row lock, so two administrators pressing Refund at the same
 * instant cannot both succeed. Inventory moves only inside finalize_refund, and only for
 * a Stripe `succeeded`.
 */
export async function refundReservation(
  db: Db,
  provider: PaymentProvider,
  reservationId: string,
  quantity = 1,
  actor = 'admin',
  log: Logger = noopLogger,
): Promise<RefundOutcome> {
  const [claim] = await db.call<RefundClaim>('claim_refund', {
    p_reservation_id: reservationId,
    p_quantity: quantity,
    p_actor: actor,
  })
  if (!claim) return { reservationId, status: 'not_found' }
  if (claim.outcome !== 'claimed') {
    return {
      reservationId,
      status: claim.outcome === 'not_found' ? 'not_found' : 'refused',
      detail: claim.outcome,
    }
  }

  const refundId = claim.refund_id!
  return settleRefund(
    db,
    provider,
    { refundId, paymentIntentId: claim.payment_intent_id, idempotencyKey: claim.idempotency_key, amountMinor: claim.amount_minor },
    reservationId,
    log,
  )
}

/** The Stripe call plus tx 2, shared by the admin path and the worker's retry stage. */
export async function settleRefund(
  db: Db,
  provider: PaymentProvider,
  task: {
    refundId: string
    paymentIntentId: string | null
    idempotencyKey: string | null
    amountMinor: number | null
  },
  reservationId: string,
  log: Logger = noopLogger,
): Promise<RefundOutcome> {
  if (!task.paymentIntentId || !task.idempotencyKey || !task.amountMinor) {
    return { reservationId, refundId: task.refundId, status: 'refused', detail: 'incomplete_claim' }
  }

  let refund
  try {
    refund = await provider.refundIntent(task.paymentIntentId, {
      idempotencyKey: task.idempotencyKey,
      amountMinor: task.amountMinor,
    })
  } catch (error) {
    if (error instanceof ProviderDefiniteError) {
      await db.scalar('finalize_refund', { p_refund_id: task.refundId, p_status: 'failed' })
      log('refund.failed', { refund_id: task.refundId, code: error.code })
      return { reservationId, refundId: task.refundId, status: 'failed', detail: error.code }
    }
    // Unknown: the refund may exist at Stripe. Release nothing, replay the same key.
    const deferred = await db.scalar<string>('defer_refund', {
      p_refund_id: task.refundId,
      p_error: error instanceof Error ? error.message : String(error),
    })
    log('refund.ambiguous', { refund_id: task.refundId })
    return {
      reservationId,
      refundId: task.refundId,
      status: deferred === 'exhausted' ? 'needs_review' : 'pending_reconciliation',
      detail: 'refund_outcome_unknown',
    }
  }

  const result = await db.scalar<string>('finalize_refund', {
    p_refund_id: task.refundId,
    p_status: refund.status,
    p_stripe_refund_id: refund.id,
  })

  if (result === 'released' || result === 'already_released') {
    return { reservationId, refundId: task.refundId, status: 'released', detail: result }
  }
  if (result === 'needs_review') {
    log('ALERT.refund_needs_review', { refund_id: task.refundId })
    return { reservationId, refundId: task.refundId, status: 'needs_review', detail: result }
  }
  return {
    reservationId,
    refundId: task.refundId,
    status: result === 'failed' || result === 'canceled' ? 'failed' : 'pending',
    detail: result,
  }
}

/** Offers every released jacket to the next eligible person and arms their links. */
export async function reallocate(
  db: Db,
  provider: PaymentProvider,
  productId: string,
  purchaseBaseUrl: string,
  log: Logger = noopLogger,
): Promise<ArmOutcome[]> {
  const allocations = await db.call<Allocation>('allocate_available_inventory', {
    p_product_id: productId,
    p_limit: null,
    p_purchase_base_url: purchaseBaseUrl,
    p_actor: 'system:allocator',
  })
  if (allocations.length === 0) return []
  return armAllocations(db, provider, allocations, log)
}

export type { PaymentResolution }
