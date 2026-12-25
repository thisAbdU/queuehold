import { useEffect, useRef, useState } from 'react'

interface Anchor {
  /** The database's own time when this reservation was fetched. */
  serverMs: number
  /** A monotonic reading taken at the same instant. */
  monotonicMs: number
}

/**
 * A countdown anchored to the database's clock.
 *
 * Two separate problems, two separate defences:
 *
 *  1. A browser clock that is simply WRONG. Solved by anchoring: the starting point is the
 *     server's `now()`, captured when the reservation was fetched, not the device's idea
 *     of the time.
 *
 *  2. A browser clock that CHANGES while the page is open -- a user dragging their system
 *     clock forward, a DST shift, an NTP correction. Solved by measuring elapsed time with
 *     `performance.now()`, which is monotonic and unaffected by wall-clock changes.
 *     `Date.now()` here would let a user move the countdown at will.
 *
 * Callers should still re-fetch periodically so that any residual drift -- including a
 * machine suspending and resuming -- is corrected from the authoritative source.
 *
 * All of this is presentation. The database decides whether a reservation may still be
 * captured, under a row lock, on every single attempt. Nothing a browser does to its own
 * clock can move money.
 */
export function useRemainingMs(expiresAt: string | null, serverNow: string | null): number | null {
  const anchor = useRef<Anchor | null>(null)
  const [, tick] = useState(0)

  useEffect(() => {
    if (serverNow) {
      anchor.current = { serverMs: new Date(serverNow).getTime(), monotonicMs: performance.now() }
      tick((n) => n + 1)
    }
  }, [serverNow])

  useEffect(() => {
    if (!expiresAt) return
    const id = setInterval(() => tick((n) => n + 1), 250)
    return () => clearInterval(id)
  }, [expiresAt])

  if (!expiresAt || !anchor.current) return null
  const elapsed = performance.now() - anchor.current.monotonicMs
  return new Date(expiresAt).getTime() - (anchor.current.serverMs + elapsed)
}
