import { useState } from 'react'
import {
  Button,
  Empty,
  InventoryStatus,
  Panel,
  PaymentStatusBadge,
  ReservationStatus,
  Status,
  WaitlistStatus,
} from '../components/ui'
import { clockTime, duration, money, relativeTime } from '../lib/format'
import { useRemainingMs } from '../lib/useServerClock'
import type { DashboardData } from './useDashboard'

const TH = 'px-3 py-2 text-left text-[11px] font-medium uppercase tracking-[0.06em] text-ink-400'
const TD = 'px-3 py-2 text-[13px] text-ink-700 align-middle'

function Countdown({ expiresAt, serverNow }: { expiresAt: string | null; serverNow: string }) {
  const remaining = useRemainingMs(expiresAt, serverNow)
  if (remaining === null) return <span className="text-ink-400">—</span>
  if (remaining <= 0) return <span className="tabular text-rose-600">0:00</span>
  const urgent = remaining < 5 * 60_000
  return (
    <span className={`tabular ${urgent ? 'text-amber-700' : 'text-ink-700'}`}>{duration(remaining)}</span>
  )
}

/** Purchased, refunded and still-held, counted from the per-jacket claims. */
function unitTally(data: DashboardData, reservationId: string) {
  const units = data.reservationUnits.get(reservationId) ?? []
  return {
    held: units.filter((u) => u.state === 'HELD').length,
    sold: units.filter((u) => u.state === 'SOLD').length,
    refunded: units.filter((u) => u.state === 'REFUNDED').length,
    released: units.filter((u) => u.state === 'RELEASED').length,
  }
}

export function ReservationsPanel({
  data,
  onRefund,
  refunding,
}: {
  data: DashboardData
  onRefund?: (reservationId: string) => void
  refunding?: string | null
}) {
  const live = data.reservations.filter((r) =>
    ['CREATING', 'HELD', 'CAPTURING', 'CLOSING', 'QUARANTINED'].includes(r.state),
  )
  const settled = data.reservations.filter((r) => ['SOLD', 'EXPIRED'].includes(r.state))
  const [showSettled, setShowSettled] = useState(false)
  const rows = showSettled ? [...live, ...settled] : live

  const serialsOf = (reservationId: string) =>
    (data.reservationUnits.get(reservationId) ?? [])
      .map((ru) => data.units.find((u) => u.id === ru.inventory_unit_id)?.serial)
      .filter(Boolean)
      .join(', ') || '—'

  return (
    <Panel
      title="Reservations"
      description={`${live.length} active · ${settled.length} settled`}
      actions={
        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink-500">
          <input
            type="checkbox"
            checked={showSettled}
            onChange={(e) => setShowSettled(e.target.checked)}
            className="accent-accent-600"
          />
          Show settled
        </label>
      }
    >
      {rows.length === 0 ? (
        <Empty>No reservations yet. Restock to offer jackets to the queue.</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse">
            <thead className="border-b border-ink-200 bg-ink-50">
              <tr>
                <th className={TH}>Jackets</th>
                <th className={TH}>Customer</th>
                <th className={TH}>State</th>
                <th className={TH}>Payment</th>
                <th className={`${TH} text-right`}>Qty</th>
                <th className={`${TH} text-right`}>Amount</th>
                <th className={`${TH} text-right`}>Time left</th>
                <th className={`${TH} text-right`}>Refund</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-100">
              {rows.map((reservation) => {
                const customer = data.customers.get(reservation.customer_id)
                const payment = data.payments.get(reservation.id)
                const tally = unitTally(data, reservation.id)
                const partial = reservation.quantity < reservation.quantity_requested
                const refundable = reservation.state === 'SOLD' && tally.sold > 0
                return (
                  <tr key={reservation.id} className="hover:bg-ink-50/60">
                    <td className={`${TD} font-mono text-[12px] text-ink-500`}>
                      {serialsOf(reservation.id)}
                    </td>
                    <td className={TD}>
                      <div className="font-medium text-ink-800">{customer?.full_name ?? 'Unknown'}</div>
                      <div className="text-[12px] text-ink-400">{customer?.email ?? ''}</div>
                    </td>
                    <td className={TD}>
                      <ReservationStatus state={reservation.state} />
                      {reservation.quarantine_reason && (
                        <div className="mt-1 text-[11px] text-rose-600">
                          {reservation.quarantine_reason}
                        </div>
                      )}
                    </td>
                    <td className={TD}>
                      <PaymentStatusBadge status={payment?.status ?? null} />
                    </td>
                    <td data-cell="quantity" className={`${TD} tabular text-right`}>
                      <span className="font-medium text-ink-800">{reservation.quantity}</span>
                      <span className="text-ink-400"> of {reservation.quantity_requested}</span>
                      {partial && (
                        <div className="text-[11px] font-medium text-amber-700">partial offer</div>
                      )}
                      {tally.refunded > 0 && (
                        <div className="text-[11px] text-ink-400">
                          {tally.sold} kept · {tally.refunded} refunded
                        </div>
                      )}
                    </td>
                    <td className={`${TD} tabular text-right`}>
                      {money(reservation.amount_minor, reservation.currency)}
                      {reservation.quantity > 1 && (
                        <div className="text-[11px] text-ink-400">
                          {reservation.quantity} × {money(reservation.unit_amount_minor, reservation.currency)}
                        </div>
                      )}
                    </td>
                    <td data-cell="time-left" className={`${TD} text-right`}>
                      {reservation.state === 'HELD' ? (
                        <Countdown expiresAt={reservation.expires_at} serverNow={data.serverNow} />
                      ) : (
                        <span className="text-ink-400">—</span>
                      )}
                    </td>
                    <td data-cell="refund" className={`${TD} text-right`}>
                      {refundable && onRefund ? (
                        <Button
                          variant="secondary"
                          disabled={refunding === reservation.id}
                          onClick={() => onRefund(reservation.id)}
                        >
                          {refunding === reservation.id ? 'Refunding' : 'Refund 1'}
                        </Button>
                      ) : (
                        <span className="text-ink-400">—</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

export function InventoryPanel({ data }: { data: DashboardData }) {
  return (
    <Panel title="Inventory" description="One row per physical jacket">
      {data.units.length === 0 ? (
        <Empty>No stock. Restock to begin.</Empty>
      ) : (
        <ul className="divide-y divide-ink-100">
          {data.units.map((unit) => (
            <li key={unit.id} className="flex items-center justify-between px-4 py-2.5">
              <span className="font-mono text-[12px] text-ink-600">{unit.serial}</span>
              <InventoryStatus state={unit.state} />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

export function QueuePanel({ data }: { data: DashboardData }) {
  const [limit, setLimit] = useState(10)
  const shown = data.waitlist.slice(0, limit)

  return (
    <Panel
      title="Waiting list"
      description={`FIFO order · ${data.waitlist.filter((w) => w.state === 'WAITING').length} waiting of ${data.waitlist.length}`}
      actions={
        limit < data.waitlist.length ? (
          <button
            type="button"
            onClick={() => setLimit(data.waitlist.length)}
            className="text-[12px] text-accent-600 hover:underline"
          >
            Show all {data.waitlist.length}
          </button>
        ) : null
      }
    >
      <ol className="divide-y divide-ink-100">
        {shown.map((entry, index) => {
          const customer = data.customers.get(entry.customer_id)
          return (
            <li key={entry.id} className="flex items-center gap-3 px-4 py-2">
              <span className="tabular w-6 text-right text-[12px] text-ink-400">{index + 1}</span>
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink-800">
                {customer?.full_name ?? 'Unknown'}
              </span>
              <span className="tabular shrink-0 text-[12px] text-ink-400">
                wants {entry.quantity_requested}
              </span>
              {entry.passed_round !== null && entry.state === 'WAITING' && (
                <Status tone="warn">passed</Status>
              )}
              <WaitlistStatus state={entry.state} />
            </li>
          )
        })}
      </ol>
    </Panel>
  )
}

export function InboxPanel({ data }: { data: DashboardData }) {
  const [revealed, setRevealed] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const offers = data.notifications.filter((n) => n.purchase_url)

  async function copy(id: string, url: string) {
    await navigator.clipboard.writeText(url)
    setCopied(id)
    setTimeout(() => setCopied(null), 1500)
  }

  return (
    <Panel
      title="Demonstration inbox"
      description="Private links issued to synthetic customers. Authenticated view only."
    >
      {offers.length === 0 ? (
        <Empty>No links issued yet.</Empty>
      ) : (
        <ul className="divide-y divide-ink-100">
          {offers.map((note) => {
            const customer = data.customers.get(note.customer_id)
            const isRevealed = revealed === note.id
            return (
              <li key={note.id} className="px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-ink-800">
                      {customer?.full_name ?? note.to_address}
                    </div>
                    <div className="truncate text-[12px] text-ink-400">{note.to_address}</div>
                  </div>
                  <Status tone={note.delivery === 'live' ? 'good' : 'neutral'}>
                    {note.delivery === 'live' ? 'Emailed' : 'Simulated'}
                  </Status>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 truncate border border-ink-200 bg-ink-50 px-2 py-1 font-mono text-[11px] text-ink-600">
                    {isRevealed ? note.purchase_url : '/r/' + '•'.repeat(24)}
                  </code>
                  <button
                    type="button"
                    onClick={() => setRevealed(isRevealed ? null : note.id)}
                    className="px-2 py-1 text-[12px] text-ink-500 hover:bg-ink-100"
                  >
                    {isRevealed ? 'Hide' : 'Reveal'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void copy(note.id, note.purchase_url!)}
                    className="px-2 py-1 text-[12px] text-accent-600 hover:bg-accent-50"
                  >
                    {copied === note.id ? 'Copied' : 'Copy'}
                  </button>
                  <a
                    href={note.purchase_url!}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="px-2 py-1 text-[12px] text-accent-600 hover:bg-accent-50"
                  >
                    Open
                  </a>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}

export function ActivityPanel({ data }: { data: DashboardData }) {
  return (
    <Panel title="Activity" description="Chronological, newest first">
      {data.activity.length === 0 ? (
        <Empty>Nothing has happened yet.</Empty>
      ) : (
        <ul className="max-h-[420px] divide-y divide-ink-100 overflow-y-auto">
          {data.activity.map((entry) => {
            const alert = entry.action.startsWith('ALERT.')
            return (
              <li key={entry.id} className="flex items-baseline gap-3 px-4 py-2">
                <time
                  className="tabular shrink-0 text-[11px] text-ink-400"
                  dateTime={entry.at}
                  title={relativeTime(entry.at)}
                >
                  {clockTime(entry.at)}
                </time>
                <span
                  className={`min-w-0 flex-1 font-mono text-[12px] ${alert ? 'font-semibold text-rose-700' : 'text-ink-700'}`}
                >
                  {entry.action}
                </span>
                <span className="shrink-0 text-[11px] text-ink-400">{entry.actor}</span>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}
