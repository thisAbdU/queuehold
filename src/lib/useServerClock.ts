import { useEffect, useRef, useState } from 'react'

interface Anchor {
  serverMs: number
  clientMs: number
}

/**
 * A countdown anchored to the database's clock, not the browser's.
 *
 * The offset is captured ONCE, when `serverNow` arrives, and elapsed time is then measured
 * locally from that anchor. Recomputing the offset on every tick would cancel itself out
 * and freeze the countdown.
 *
 * A browser clock that is wrong, or deliberately altered, changes only what this displays.
 * It is presentation. The database decides whether a reservation is still valid, and it
 * re-decides under lock on every capture attempt.
 */
export function useRemainingMs(expiresAt: string | null, serverNow: string | null): number | null {
  const anchor = useRef<Anchor | null>(null)
  const [, tick] = useState(0)

  useEffect(() => {
    if (serverNow) {
      anchor.current = { serverMs: new Date(serverNow).getTime(), clientMs: Date.now() }
      tick((n) => n + 1)
    }
  }, [serverNow])

  useEffect(() => {
    if (!expiresAt) return
    const id = setInterval(() => tick((n) => n + 1), 250)
    return () => clearInterval(id)
  }, [expiresAt])

  if (!expiresAt || !anchor.current) return null
  const elapsed = Date.now() - anchor.current.clientMs
  return new Date(expiresAt).getTime() - (anchor.current.serverMs + elapsed)
}
