import { useCallback, useEffect, useMemo, useState } from 'react'
import { Elements } from '@stripe/react-stripe-js'
import { loadStripe, type Stripe } from '@stripe/stripe-js'
import { Alert, Panel, Spinner, Status } from '../components/ui'
import { ApiError, fetchReservation } from '../lib/api'
import { stripePublishableKey } from '../lib/env'
import { duration, money } from '../lib/format'
import type { PublicReservation } from '../lib/types'
import { useRemainingMs } from '../lib/useServerClock'
import { PaymentForm } from './PaymentForm'

let stripePromise: Promise<Stripe | null> | null = null
function stripe(): Promise<Stripe | null> {
  stripePromise ??= loadStripe(stripePublishableKey())
  return stripePromise
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-4 py-10">
      <div className="mb-5">
        <h1 className="text-sm font-semibold tracking-tight text-ink-900">QueueHold</h1>
      </div>
      {children}
      <p className="mt-5 text-center text-[11px] text-ink-400">
        This link is private. Please do not share it.
      </p>
    </main>
  )
}

function Deadline({ remaining }: { remaining: number | null }) {
  if (remaining === null) return null
  const expired = remaining <= 0
  const urgent = remaining < 5 * 60_000

  return (
    <div
      className={`flex items-center justify-between border-b px-4 py-2.5 ${
        expired ? 'border-rose-200 bg-rose-50' : urgent ? 'border-amber-200 bg-amber-50' : 'border-ink-200 bg-ink-50'
      }`}
    >
      <span className="text-[12px] text-ink-600">
        {expired ? 'This reservation has ended' : 'Reserved for you'}
      </span>
      <span
        aria-live="polite"
        className={`tabular text-[15px] font-semibold ${
          expired ? 'text-rose-700' : urgent ? 'text-amber-800' : 'text-ink-800'
        }`}
      >
        {duration(Math.max(remaining, 0))}
      </span>
    </div>
  )
}

function Product({ reservation }: { reservation: PublicReservation }) {
  return (
    <div className="border-b border-ink-200 px-4 py-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[15px] font-semibold text-ink-900">{reservation.product_name}</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-500">{reservation.product_blurb}</p>
        </div>
        <span className="tabular shrink-0 text-[15px] font-semibold text-ink-900">
          {money(reservation.amount_minor, reservation.currency)}
        </span>
      </div>
      <p className="mt-3 text-[12px] text-ink-400">Held for {reservation.customer_name}</p>
    </div>
  )
}

function Outcome({
  tone,
  heading,
  children,
}: {
  tone: 'good' | 'bad' | 'warn'
  heading: string
  children: React.ReactNode
}) {
  const accent = { good: 'text-emerald-700', bad: 'text-ink-800', warn: 'text-amber-800' }[tone]
  return (
    <div className="px-4 py-8 text-center">
      <h3 className={`text-[15px] font-semibold ${accent}`}>{heading}</h3>
      <div className="mt-2 text-[13px] leading-relaxed text-ink-500">{children}</div>
    </div>
  )
}

export function CheckoutPage({ token }: { token: string }) {
  const [reservation, setReservation] = useState<PublicReservation | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [fatal, setFatal] = useState<string | null>(null)
  const [settlement, setSettlement] = useState<{ outcome: string; detail: string | null } | null>(null)

  const refresh = useCallback(async () => {
    try {
      const { reservation: next } = await fetchReservation(token)
      setReservation(next)
      setNotFound(false)
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 400)) setNotFound(true)
      else setFatal(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const remaining = useRemainingMs(reservation?.expires_at ?? null, reservation?.server_now ?? null)

  // While the server is still resolving a payment, keep asking. The browser never decides.
  const pendingServerWork =
    reservation?.effective_state === 'CREATING' || reservation?.effective_state === 'CAPTURING'
  useEffect(() => {
    if (!pendingServerWork) return
    const id = setInterval(() => void refresh(), 3000)
    return () => clearInterval(id)
  }, [pendingServerWork, refresh])

  // Re-anchor on the server's clock while the reservation is live, so drift -- including a
  // machine that suspended and resumed -- is corrected from the authoritative source
  // rather than accumulating locally.
  const isLive = reservation?.effective_state === 'HELD'
  useEffect(() => {
    if (!isLive) return
    const id = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(id)
  }, [isLive, refresh])

  // The displayed countdown reaching zero is not the verdict. Ask the server for its view
  // exactly once, and let that decide what this page becomes.
  const ranOut = isLive && remaining !== null && remaining <= 0
  useEffect(() => {
    if (ranOut) void refresh()
  }, [ranOut, refresh])

  const options = useMemo(
    () =>
      reservation?.client_secret
        ? {
            clientSecret: reservation.client_secret,
            appearance: {
              variables: {
                colorPrimary: '#24456b',
                colorText: '#15181e',
                colorDanger: '#be123c',
                fontFamily: 'ui-sans-serif, system-ui, sans-serif',
                borderRadius: '0px',
                spacingUnit: '4px',
              },
            },
          }
        : null,
    [reservation?.client_secret],
  )

  if (loading) {
    return (
      <Shell>
        <div className="border border-ink-200 bg-white px-4 py-12 text-center">
          <Spinner label="Loading your reservation" />
        </div>
      </Shell>
    )
  }

  if (fatal) {
    return (
      <Shell>
        <Alert tone="bad">{fatal}</Alert>
      </Shell>
    )
  }

  if (notFound || !reservation) {
    return (
      <Shell>
        <Panel>
          <Outcome tone="bad" heading="This link is not valid">
            It may have been mistyped, or it may belong to a reservation that no longer exists.
          </Outcome>
        </Panel>
      </Shell>
    )
  }

  const state = reservation.effective_state

  return (
    <Shell>
      <Panel className="overflow-hidden">
        <Product reservation={reservation} />
        {state === 'HELD' && <Deadline remaining={remaining} />}

        <div className="px-4 py-4">
          {state === 'SOLD' && (
            <Outcome tone="good" heading="Payment confirmed">
              <p>
                Your {reservation.product_name} is yours. We have charged{' '}
                {money(reservation.amount_minor, reservation.currency)}.
              </p>
              <p className="mt-2">A confirmation has been recorded against your reservation.</p>
            </Outcome>
          )}

          {state === 'EXPIRED' && (
            <Outcome tone="bad" heading="Your reservation has ended">
              <p>
                This jacket has been offered to the next person in line. If your card showed a
                pending authorisation, it has been released and you have not been charged.
              </p>
            </Outcome>
          )}

          {state === 'CLOSING' && (
            <Outcome tone="warn" heading="Closing this reservation">
              <p>The hold has ended. We are releasing your card authorisation now.</p>
            </Outcome>
          )}

          {state === 'CAPTURING' && (
            <div className="py-8 text-center">
              <Spinner label="Completing your payment" />
              <p className="mt-3 text-[13px] text-ink-500">
                Your card is authorised. We are confirming the charge — this page will update by
                itself.
              </p>
            </div>
          )}

          {state === 'CREATING' && (
            <div className="py-8 text-center">
              <Spinner label="Preparing your checkout" />
              <p className="mt-3 text-[13px] text-ink-500">
                Setting up a secure payment for your jacket. This takes a moment.
              </p>
            </div>
          )}

          {state === 'QUARANTINED' && (
            <Outcome tone="warn" heading="We are checking this payment">
              <p>
                Something about this payment needs a human to look at it, so we have paused it
                rather than guess. Nothing further will be charged.
              </p>
            </Outcome>
          )}

          {state === 'HELD' && (
            <>
              {settlement && settlement.outcome !== 'sold' && (
                <div className="mb-4">
                  {settlement.outcome === 'expired' ? (
                    <Alert tone="warn">
                      Your reservation ran out while we were confirming. Your authorisation is
                      being released and you have not been charged.
                    </Alert>
                  ) : settlement.outcome === 'pending_reconciliation' ? (
                    <Alert tone="warn">
                      We could not confirm the outcome with our payment provider yet. Do not pay
                      again — we are resolving it and this page will update.
                    </Alert>
                  ) : (
                    <Alert tone="bad">
                      That payment did not go through{settlement.detail ? ` (${settlement.detail})` : ''}.
                      You can try again while time remains.
                    </Alert>
                  )}
                </div>
              )}

              {options ? (
                <Elements stripe={stripe()} options={options} key={reservation.client_secret}>
                  <PaymentForm
                    token={token}
                    amountLabel={money(reservation.amount_minor, reservation.currency)}
                    onSettled={(next, outcome, detail) => {
                      setSettlement({ outcome, detail })
                      if (next) setReservation(next)
                      else void refresh()
                    }}
                  />
                </Elements>
              ) : (
                <div className="py-6 text-center">
                  <Spinner label="Preparing payment" />
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-ink-200 bg-ink-50 px-4 py-2">
          <span className="text-[11px] text-ink-400">Reservation status</span>
          <Status
            tone={
              state === 'SOLD' ? 'good' : state === 'QUARANTINED' ? 'bad' : state === 'HELD' ? 'live' : 'neutral'
            }
          >
            {state}
          </Status>
        </div>
      </Panel>
    </Shell>
  )
}
