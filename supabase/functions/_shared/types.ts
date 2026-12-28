/**
 * Shapes returned by the database RPC layer. These mirror the composite types in
 * supabase/migrations/20261225120000_schema.sql exactly.
 *
 * Nothing in _shared/ may reference Deno or Node globals: the same modules run inside
 * Supabase Edge Functions and inside the Vitest integration suite, so that the code
 * being tested is the code being shipped.
 */

export type ReservationState =
  | 'CREATING'
  | 'HELD'
  | 'CAPTURING'
  | 'SOLD'
  | 'CLOSING'
  | 'EXPIRED'
  | 'QUARANTINED'

export type PaymentStatus =
  | 'requires_payment_method'
  | 'requires_capture'
  | 'succeeded'
  | 'failed'
  | 'canceled'

/** The minimum needed to create and adopt a PaymentIntent for a reservation. */
export interface ArmSpec {
  reservation_id: string
  customer_id: string
  amount_minor: number
  currency: string
  idempotency_key: string
}

export interface Allocation extends ArmSpec {
  purchase_token: string
  customer_email: string
  customer_name: string
  /** Jackets actually offered. Less than quantity_requested means a partial offer. */
  quantity: number
  quantity_requested: number
}

export interface RefundClaim {
  outcome:
    | 'claimed'
    | 'not_found'
    | 'not_sold'
    | 'not_captured'
    | 'exceeds_quantity'
    | 'exceeds_refundable'
  refund_id: string | null
  reservation_id: string
  payment_intent_id: string | null
  idempotency_key: string | null
  amount_minor: number | null
  currency: string | null
  quantity: number | null
}

/** A unit of interrupted work handed out by claim_recovery_tasks. */
export interface RecoveryTask extends ArmSpec {
  kind: 'create_payment_intent' | 'capture' | 'cancel'
  reservation_state: ReservationState
  payment_intent_id: string | null
  attempts: number
}

export interface StoredStripeEvent {
  id: string
  type: string
  payment_intent_id: string | null
  status: 'received' | 'processed' | 'ignored' | 'failed'
  attempts: number
  payload: unknown
}

export interface CaptureClaim {
  outcome:
    | 'claimed'
    | 'already_claimed'
    | 'already_sold'
    | 'expired'
    | 'quarantined'
    | 'not_ready'
    | 'no_payment_intent'
    | 'not_found'
  reservation_id: string
  payment_intent_id: string | null
  amount_minor: number | null
  currency: string | null
  idempotency_key: string | null
  expires_at: string | null
  server_now: string
}

export interface ExpiryClaim {
  outcome:
    | 'claimed'
    | 'already_claimed'
    | 'already_expired'
    | 'not_expirable'
    | 'not_due'
    | 'not_found'
    /** claim_offer_decline only: a full offer cannot be passed, only taken or left. */
    | 'not_partial'
  reservation_id: string
  payment_intent_id: string | null
  idempotency_key: string | null
}

export interface ActivationResult {
  outcome: 'activated' | 'already_active' | 'payment_intent_mismatch' | 'not_activatable' | 'not_found'
  reservation_id: string
  expires_at: string | null
  server_now: string
}

export interface PaymentResolution {
  reservation_id: string
  reservation_state: ReservationState
  customer_id: string
  amount_minor: number
  currency: string
  expires_at: string | null
  payment_status: PaymentStatus
  server_now: string
}

export interface PublicReservation {
  reservation_id: string
  state: ReservationState
  effective_state: ReservationState
  product_name: string
  product_blurb: string
  /** Offered. Less than quantity_requested means this is a partial offer. */
  quantity: number
  quantity_requested: number
  unit_amount_minor: number
  amount_minor: number
  currency: string
  expires_at: string | null
  server_now: string
  client_secret: string | null
  payment_status: PaymentStatus | null
  customer_name: string
}

export interface NotificationRecord {
  id: string
  customer_id: string
  reservation_id: string | null
  kind: string
  to_address: string
  subject: string
  body: string
  purchase_url: string | null
  delivery: 'simulated' | 'live'
  status: 'pending' | 'simulated' | 'sent' | 'failed'
}

/**
 * The database surface, as two shapes: set-returning functions and scalar functions.
 * Implemented over supabase-js in production and over `pg` in the integration tests,
 * so one orchestration codebase serves both.
 */
export interface Db {
  call<T>(fn: string, args?: Record<string, unknown>): Promise<T[]>
  scalar<T>(fn: string, args?: Record<string, unknown>): Promise<T>
}

/** Structured, redacted logging. Never carries tokens, secrets or card data. */
export type Logger = (event: string, detail?: Record<string, unknown>) => void

export const noopLogger: Logger = () => {}
