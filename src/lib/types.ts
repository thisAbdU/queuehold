export type ReservationState =
  | 'CREATING'
  | 'HELD'
  | 'CAPTURING'
  | 'SOLD'
  | 'CLOSING'
  | 'EXPIRED'
  | 'QUARANTINED'

export type InventoryState = 'AVAILABLE' | 'HELD' | 'SOLD' | 'QUARANTINED'
export type WaitlistState = 'WAITING' | 'OFFERED' | 'PURCHASED' | 'MISSED'
export type PaymentStatus =
  | 'requires_payment_method'
  | 'requires_capture'
  | 'succeeded'
  | 'failed'
  | 'canceled'

export interface Product {
  id: string
  sku: string
  name: string
  description: string
  price_minor: number
  currency: string
  reservation_ttl_seconds: number
  /** Hard ceiling on physical units. The database refuses a restock past it. */
  max_units: number
}

export interface Customer {
  id: string
  email: string
  full_name: string
}

export interface InventoryUnit {
  id: string
  serial: string
  state: InventoryState
  quarantine_reason: string | null
}

export interface WaitlistEntry {
  id: string
  customer_id: string
  position: number
  state: WaitlistState
  joined_at: string
  quantity_requested: number
  /** Set while the customer is excluded from the round their own pass created. */
  passed_round: number | null
}

export type ReservationUnitState = 'HELD' | 'SOLD' | 'RELEASED' | 'REFUNDED'

export interface ReservationUnit {
  id: string
  reservation_id: string
  inventory_unit_id: string
  state: ReservationUnitState
}

export type RefundStatus = 'pending' | 'succeeded' | 'failed' | 'canceled' | 'needs_review'

export interface Refund {
  id: string
  reservation_id: string
  stripe_refund_id: string | null
  quantity: number
  amount_minor: number
  currency: string
  status: RefundStatus
  source: 'admin' | 'stripe'
  released: boolean
  needs_review_reason: string | null
  created_at: string
}

export interface Reservation {
  id: string
  customer_id: string
  state: ReservationState
  /** Jackets offered. Below quantity_requested this is a partial offer. */
  quantity: number
  quantity_requested: number
  unit_amount_minor: number
  declined_at: string | null
  amount_minor: number
  currency: string
  expires_at: string | null
  activated_at: string | null
  finalized_at: string | null
  quarantine_reason: string | null
  failure_code: string | null
  created_at: string
}

export interface Payment {
  reservation_id: string
  stripe_payment_intent_id: string
  status: PaymentStatus
  amount_minor: number
  amount_captured_minor: number
  currency: string
  last_error: string | null
}

export interface NotificationRow {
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
  created_at: string
  sent_at: string | null
}

export interface AuditLogRow {
  id: number
  at: string
  actor: string
  action: string
  reservation_id: string | null
  detail: Record<string, unknown>
}

/** What the public purchase page is allowed to know. */
export interface PublicReservation {
  reservation_id: string
  state: ReservationState
  effective_state: ReservationState
  product_name: string
  product_blurb: string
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
