import { useRef, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { Alert, Button, Spinner } from '../components/ui'
import { ApiError, refundJackets, restock } from '../lib/api'
import { money } from '../lib/format'
import { supabase } from '../lib/supabase'
import { ActivityPanel, InboxPanel, InventoryPanel, QueuePanel, ReservationsPanel } from './panels'
import { metricsOf, useDashboard } from './useDashboard'

function Metric({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div data-metric={label} className="border border-ink-200 bg-white px-4 py-3">
      <dt className="label">{label}</dt>
      <dd className="tabular mt-1 text-2xl font-semibold text-ink-900">{value}</dd>
      {hint && <dd className="mt-0.5 text-[11px] text-ink-400">{hint}</dd>}
    </div>
  )
}

export function Dashboard({ session }: { session: Session }) {
  const { data, loading, error, refresh } = useDashboard()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  // Identifies the restock being attempted, not the attempt. Kept while an attempt is
  // unresolved so that pressing again after a dropped connection is recognised as a retry
  // of the same intent; cleared once the server has answered.
  const requestId = useRef<string | null>(null)
  const [refunding, setRefunding] = useState<string | null>(null)

  const metrics = metricsOf(data)
  // A courtesy, not the guarantee: the database refuses the restock either way.
  const atCap = !!data.product && metrics.total >= data.product.max_units

  async function handleRestock() {
    if (!data.product) return
    setBusy(true)
    setNotice(null)
    setFailure(null)
    requestId.current ??= crypto.randomUUID()
    try {
      const result = await restock(session.access_token, data.product.id, 3, requestId.current)
      requestId.current = null
      setNotice(
        `Restocked ${result.restocked}. ${result.allocated} offered to the queue, ` +
          `${result.armed.filter((a) => a.status === 'armed').length} links armed.`,
      )
      await refresh()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'already_applied') {
        // The earlier attempt did reach the database; only its answer was lost.
        requestId.current = null
        setNotice('That restock had already been applied. The first request reached the server.')
        await refresh()
      } else {
        setFailure(
          e instanceof ApiError && e.code === 'stock_cap_reached'
            ? `All ${data.product?.max_units} jackets are already in the system. ` +
              'The database refused the restock.'
            : e instanceof ApiError
            ? `Restock failed: ${e.code} (HTTP ${e.status})`
            : e instanceof Error
              ? e.message
              : String(e),
        )
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleRefund(reservationId: string) {
    setRefunding(reservationId)
    setNotice(null)
    setFailure(null)
    try {
      // Quantity is bounded by the database, under the reservation row lock. This asks
      // for one jacket; it cannot ask for more than was bought.
      const result = await refundJackets(session.access_token, reservationId, 1)
      if (result.outcome === 'released') {
        setNotice('Refunded one jacket. It is back in the pool and offered to the queue.')
      } else if (result.outcome === 'pending' || result.outcome === 'pending_reconciliation') {
        setNotice('Refund submitted. Nothing is released until the provider confirms it.')
      } else {
        setFailure(
          result.outcome === 'refused'
            ? `Refund refused: ${result.detail ?? 'not allowed'}.`
            : `Refund ${result.outcome}${result.detail ? ` (${result.detail})` : ''}.`,
        )
      }
      await refresh()
    } catch (e) {
      setFailure(
        e instanceof ApiError
          ? `Refund failed: ${e.code} (HTTP ${e.status})`
          : e instanceof Error
            ? e.message
            : String(e),
      )
    } finally {
      setRefunding(null)
    }
  }

  return (
    <div className="min-h-screen">
      <header className="border-b border-ink-200 bg-white">
        <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-baseline gap-3">
            <h1 className="text-sm font-semibold tracking-tight text-ink-900">QueueHold</h1>
            {data.product && (
              <span className="text-[13px] text-ink-500">
                {data.product.name} · {money(data.product.price_minor, data.product.currency)} ·{' '}
                {data.product.reservation_ttl_seconds / 60} minute hold
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden text-[12px] text-ink-400 sm:inline">{session.user.email}</span>
            <Button variant="secondary" onClick={() => void refresh()} disabled={loading}>
              Refresh
            </Button>
            <Button variant="ghost" onClick={() => void supabase.auth.signOut()}>
              Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1180px] space-y-4 px-5 py-5">
        {error && <Alert tone="bad">Could not load dashboard: {error}</Alert>}
        {notice && <Alert tone="good">{notice}</Alert>}
        {failure && <Alert tone="bad">{failure}</Alert>}

        <dl aria-label="Inventory summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          <Metric label="Total jackets" value={metrics.total} />
          <Metric label="Available" value={metrics.available} />
          <Metric label="Reserved" value={metrics.reserved} hint="awaiting payment" />
          <Metric label="Sold" value={metrics.sold} />
          <Metric label="Refunded" value={metrics.refunded} hint="jackets returned" />
          <Metric label="Reconciling" value={metrics.reconciling} hint="outcome unresolved" />
          <Metric label="Waiting" value={metrics.waiting} hint="customers in queue" />
        </dl>

        <div className="flex flex-wrap items-center justify-between gap-3 border border-ink-200 bg-white px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink-800">Restock</h2>
            <p className="mt-0.5 text-[12px] text-ink-500">
              {atCap
                ? `All ${data.product?.max_units} jackets are in the system. The database refuses a ` +
                  'fourth, so this cannot be clicked into overselling.'
                : 'Adds three jackets and offers them to the first three eligible customers in FIFO ' +
                  'order, creating one PaymentIntent per reservation.'}
            </p>
          </div>
          <Button onClick={() => void handleRestock()} disabled={busy || !data.product || atCap}>
            {busy ? <Spinner label="Restocking" /> : atCap ? 'Stocked' : 'Restock 3 jackets'}
          </Button>
        </div>

        {loading ? (
          <div className="border border-ink-200 bg-white px-4 py-12 text-center">
            <Spinner label="Loading" />
          </div>
        ) : (
          <>
            <ReservationsPanel data={data} onRefund={(id) => void handleRefund(id)} refunding={refunding} />
            <div className="grid gap-4 lg:grid-cols-3">
              <InventoryPanel data={data} />
              <div className="lg:col-span-2">
                <QueuePanel data={data} />
              </div>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <InboxPanel data={data} />
              <ActivityPanel data={data} />
            </div>
          </>
        )}
      </main>
    </div>
  )
}
