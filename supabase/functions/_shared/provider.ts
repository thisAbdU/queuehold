import type { PaymentStatus } from './types.ts'

export type IntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'succeeded'
  | 'canceled'

export interface PaymentIntentView {
  id: string
  status: IntentStatus
  amountMinor: number
  amountReceivedMinor: number
  currency: string
  clientSecret: string | null
  livemode: boolean
  metadata: Record<string, string>
}

/**
 * The call definitely did not take effect, and it is safe to decide on that basis.
 * Card declined, intent in an unexpected state, bad parameters.
 */
export class ProviderDefiniteError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = 'ProviderDefiniteError'
  }
}

/**
 * The outcome is UNKNOWN: timeout, connection reset, 5xx. The call may or may not have
 * taken effect at Stripe.
 *
 * This is the error that must never cause inventory to be released or a replacement
 * PaymentIntent to be created. Callers leave the reservation in its in-flight state and
 * let reconciliation determine what actually happened.
 */
export class ProviderAmbiguousError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = 'ProviderAmbiguousError'
  }
}

export type RefundStatus = 'pending' | 'succeeded' | 'failed' | 'canceled'

export interface RefundView {
  id: string
  status: RefundStatus
  amountMinor: number
  currency: string
  paymentIntentId: string | null
}

export interface CreateIntentArgs {
  amountMinor: number
  currency: string
  idempotencyKey: string
  reservationId: string
  customerId: string
}

export interface PaymentProvider {
  createIntent(args: CreateIntentArgs): Promise<PaymentIntentView>
  retrieveIntent(id: string): Promise<PaymentIntentView>
  /** Recovery only: find an intent we may have created but failed to persist. */
  findIntentByReservation(reservationId: string): Promise<PaymentIntentView | null>
  captureIntent(id: string, args: { idempotencyKey: string; amountMinor: number }): Promise<PaymentIntentView>
  cancelIntent(id: string, args: { idempotencyKey: string }): Promise<PaymentIntentView>
  /** Partial refund of a captured intent. amountMinor is always a whole number of jackets. */
  refundIntent(
    paymentIntentId: string,
    args: { idempotencyKey: string; amountMinor: number },
  ): Promise<RefundView>
}

/** How a Stripe intent status maps onto our payments.status enum. */
export function toPaymentStatus(status: IntentStatus): PaymentStatus {
  switch (status) {
    case 'requires_capture':
      return 'requires_capture'
    case 'succeeded':
      return 'succeeded'
    case 'canceled':
      return 'canceled'
    default:
      return 'requires_payment_method'
  }
}
