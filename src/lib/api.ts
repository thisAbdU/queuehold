import { functionsUrl } from './supabase'
import { SUPABASE_ANON_KEY } from './env'
import type { PublicReservation } from './types'

export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code)
  }
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${functionsUrl}/${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      // The gateway wants a key present; it is not what authorises the request.
      apikey: SUPABASE_ANON_KEY,
      ...init.headers,
    },
    referrerPolicy: 'no-referrer',
  })
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    throw new ApiError(String(body.error ?? 'request_failed'), response.status)
  }
  return body as T
}

export function fetchReservation(token: string): Promise<{ reservation: PublicReservation }> {
  return call(`checkout?token=${encodeURIComponent(token)}`, { method: 'GET' })
}

/**
 * Asks the server to re-evaluate the reservation now that Stripe reports an
 * authorisation. It cannot mark anything paid: the database decides, under lock.
 */
export function requestCapture(
  token: string,
): Promise<{ outcome: string; detail: string | null; reservation: PublicReservation | null }> {
  return call('pay', { method: 'POST', body: JSON.stringify({ token }) })
}

/**
 * `requestId` identifies the administrator's intent rather than this attempt. Resending it
 * after a dropped connection lets the server recognise a retry; a fresh restock gets a
 * fresh id.
 */
/** The customer passes on a partial offer. Only the server can act on it. */
export function declineOffer(
  token: string,
): Promise<{ outcome: string; detail: string | null; reservation: PublicReservation | null }> {
  return call('decline', { method: 'POST', body: JSON.stringify({ token }) })
}

export interface PublicProduct {
  id: string
  name: string
  description: string
  price_minor: number
  currency: string
}

export function fetchJoinProducts(): Promise<{ products: PublicProduct[] }> {
  return call('join', { method: 'GET' })
}

export function joinWaitlist(
  productId: string,
  email: string,
  fullName: string,
  quantity: number,
): Promise<{ outcome: string; position: number | null; quantity: number }> {
  return call('join', {
    method: 'POST',
    body: JSON.stringify({ product_id: productId, email, full_name: fullName, quantity }),
  })
}

/** Refund whole jackets from a paid order. The database bounds the quantity, not this call. */
export function refundJackets(
  accessToken: string,
  reservationId: string,
  quantity: number,
): Promise<{ outcome: string; detail: string | null; refund_id: string | null }> {
  return call('admin-refund', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ reservation_id: reservationId, quantity }),
  })
}

export function restock(
  accessToken: string,
  productId: string,
  quantity: number,
  requestId: string,
): Promise<{ restocked: number; allocated: number; armed: { reservation_id: string; status: string }[] }> {
  return call('admin-restock', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ product_id: productId, quantity, request_id: requestId }),
  })
}
