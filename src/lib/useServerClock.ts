import { useEffect, useState } from 'react'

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
 * The anchor and the ticking both live inside the effect, so rendering stays pure: no refs
 * are read and no clock is sampled while React is rendering.
 *
 * Callers should still re-fetch periodically so that any residual drift -- including a
 * machine suspending and resuming -- is corrected from the authoritative source.
 *
 * All of this is presentation. The database decides whether a reservation may still be
 * captured, under a row lock, on every single attempt. Nothing a browser does to its own
 * clock can move money.
 */
export function useRemainingMs(expiresAt: string | null, serverNow: string | null): number | null {
  const [remaining, setRemaining] = useState<number | null>(null)

  useEffect(() => {
    if (!expiresAt || !serverNow) {
      setRemaining(null)
      return
    }

    const deadlineMs = new Date(expiresAt).getTime()
    const serverMs = new Date(serverNow).getTime()
    const monotonicAtAnchor = performance.now()
    const compute = () => deadlineMs - (serverMs + (performance.now() - monotonicAtAnchor))

    setRemaining(compute())
    const id = setInterval(() => setRemaining(compute()), 250)
    return () => clearInterval(id)
  }, [expiresAt, serverNow])

  return remaining
}
