import { deliverPendingNotifications, type NotifyConfig } from './notify.ts'
import {
  armAllocations,
  captureReservation,
  expireReservation,
  reallocate,
  settleRefund,
} from './orchestration.ts'
import type { PaymentProvider } from './provider.ts'
import { handleStripeEvent, type StripeEventLike } from './webhook.ts'
import {
  noopLogger,
  type Db,
  type ExpiryClaim,
  type Logger,
  type RecoveryTask,
  type RefundClaim,
  type StoredStripeEvent,
} from './types.ts'

export interface WorkerConfig extends NotifyConfig {
  purchaseBaseUrl: string
  expiryLimit?: number | undefined
  recoveryLimit?: number | undefined
  eventLimit?: number | undefined
  refundLimit?: number | undefined
  /** How long an event may sit unfinished before a worker reclaims it. */
  eventMinAgeSeconds?: number | undefined
}

export interface WorkerSummary {
  expirations: { claimed: number; expired: number; sold: number; pending: number; quarantined: number }
  recovery: { armed: number; captured: number; cancelled: number; skipped: number }
  events: { replayed: number; abandoned: number }
  refunds: { released: number; pending: number; failed: number }
  reallocated: number
  operationsClosed: number
  notifications: { simulated: number; sent: number; failed: number }
  errors: string[]
}

function emptySummary(): WorkerSummary {
  return {
    expirations: { claimed: 0, expired: 0, sold: 0, pending: 0, quarantined: 0 },
    recovery: { armed: 0, captured: 0, cancelled: 0, skipped: 0 },
    events: { replayed: 0, abandoned: 0 },
    refunds: { released: 0, pending: 0, failed: 0 },
    reallocated: 0,
    operationsClosed: 0,
    notifications: { simulated: 0, sent: 0, failed: 0 },
    errors: [],
  }
}

/**
 * One pass of the expiration and recovery worker.
 *
 * Safe to run concurrently with itself: every unit of work is leased with
 * `FOR UPDATE SKIP LOCKED`, and the authoritative transition is claimed atomically inside
 * the state-machine functions regardless. Two workers racing is wasteful, never wrong.
 *
 * Each stage is isolated: a failure in one does not abandon the rest of the pass, because
 * the stage that releases inventory must still run even if, say, notification delivery is
 * broken.
 */
export async function runWorker(
  db: Db,
  provider: PaymentProvider,
  config: WorkerConfig,
  log: Logger = noopLogger,
): Promise<WorkerSummary> {
  const summary = emptySummary()

  const stage = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn()
    } catch (error) {
      const message = `${name}: ${error instanceof Error ? error.message : String(error)}`
      summary.errors.push(message)
      log('worker.stage_failed', { stage: name })
    }
  }

  // 1. Reservations whose deadline has passed. Claiming only moves them to CLOSING;
  //    the jacket is not released until Stripe confirms the authorisation is dead.
  await stage('expirations', async () => {
    const claims = await db.call<ExpiryClaim>('claim_due_expirations', {
      p_limit: config.expiryLimit ?? 50,
    })
    for (const claim of claims) {
      if (claim.outcome !== 'claimed') continue
      summary.expirations.claimed += 1
      const outcome = await expireReservation(db, provider, claim.reservation_id, log)
      switch (outcome.status) {
        case 'expired':
          summary.expirations.expired += 1
          break
        case 'sold':
          // The capture won after all. Logged as an alert by expireReservation.
          summary.expirations.sold += 1
          break
        case 'quarantined':
          summary.expirations.quarantined += 1
          break
        default:
          summary.expirations.pending += 1
      }
    }
  })

  // 2. External calls that were started and never confirmed.
  await stage('recovery', async () => {
    const tasks = await db.call<RecoveryTask>('claim_recovery_tasks', {
      p_limit: config.recoveryLimit ?? 25,
    })
    for (const task of tasks) {
      switch (task.kind) {
        case 'create_payment_intent': {
          if (task.reservation_state !== 'CREATING') {
            summary.recovery.skipped += 1
            break
          }
          // Replays the stable idempotency key, so Stripe returns the intent it already
          // made rather than making a second one.
          const [armed] = await armAllocations(db, provider, [task], log)
          if (armed?.status === 'armed' || armed?.status === 'already_active') {
            summary.recovery.armed += 1
          } else {
            summary.recovery.skipped += 1
          }
          break
        }
        case 'capture': {
          if (task.reservation_state !== 'CAPTURING') {
            summary.recovery.skipped += 1
            break
          }
          const outcome = await captureReservation(db, provider, task.reservation_id, log)
          if (outcome.status === 'sold') summary.recovery.captured += 1
          else summary.recovery.skipped += 1
          break
        }
        case 'cancel': {
          if (task.reservation_state !== 'CLOSING') {
            summary.recovery.skipped += 1
            break
          }
          const outcome = await expireReservation(db, provider, task.reservation_id, log)
          if (outcome.status === 'expired' || outcome.status === 'sold') {
            summary.recovery.cancelled += 1
          } else {
            summary.recovery.skipped += 1
          }
          break
        }
      }
    }
  })

  // 3. Webhook events claimed by a handler that died before finishing.
  await stage('events', async () => {
    const stuck = await db.call<StoredStripeEvent>('claim_stuck_events', {
      p_limit: config.eventLimit ?? 25,
      p_min_age_seconds: config.eventMinAgeSeconds ?? 120,
    })
    for (const event of stuck) {
      try {
        await handleStripeEvent(db, provider, event.payload as StripeEventLike, log)
        summary.events.replayed += 1
      } catch {
        // handleStripeEvent has already recorded the failure against the event.
        log('worker.event_replay_failed', { event_id: event.id })
      }
    }
    summary.events.abandoned = await db.scalar<number>('flag_abandoned_events', {})
  })

  // 3b. Refunds whose Stripe outcome was never confirmed. Leased the same way, replayed
  //     under the same key, and releasing nothing until Stripe says succeeded.
  await stage('refunds', async () => {
    const claims = await db.call<RefundClaim>('claim_pending_refunds', {
      p_limit: config.refundLimit ?? 25,
    })
    for (const claim of claims) {
      if (!claim.refund_id) continue
      const outcome = await settleRefund(
        db,
        provider,
        {
          refundId: claim.refund_id,
          paymentIntentId: claim.payment_intent_id,
          idempotencyKey: claim.idempotency_key,
          amountMinor: claim.amount_minor,
        },
        claim.reservation_id,
        log,
      )
      if (outcome.status === 'released') summary.refunds.released += 1
      else if (outcome.status === 'failed' || outcome.status === 'needs_review') summary.refunds.failed += 1
      else summary.refunds.pending += 1
    }
  })

  // 4. Jackets confirmed released go to the next people in line, with links armed.
  await stage('reallocation', async () => {
    const products = await db.call<string>('products_with_available_inventory', {})
    for (const row of products) {
      // A set-returning scalar function arrives as a bare value or a single-key object
      // depending on the transport; normalise rather than assume.
      const productId = typeof row === 'string' ? row : (row as { products_with_available_inventory: string })
        .products_with_available_inventory
      const armed = await reallocate(db, provider, productId, config.purchaseBaseUrl, log)
      summary.reallocated += armed.filter((a) => a.status === 'armed').length
    }
  })

  await stage('housekeeping', async () => {
    summary.operationsClosed = await db.scalar<number>('close_settled_operations', {})
    await db.scalar<number>('prune_rate_limits', {})
  })

  await stage('notifications', async () => {
    summary.notifications = await deliverPendingNotifications(db, config, log)
  })

  log('worker.pass_complete', {
    expired: summary.expirations.expired,
    reallocated: summary.reallocated,
    errors: summary.errors.length,
  })
  return summary
}
