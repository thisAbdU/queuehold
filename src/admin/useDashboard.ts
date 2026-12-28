import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import type {
  AuditLogRow,
  Customer,
  InventoryUnit,
  NotificationRow,
  Payment,
  Product,
  Refund,
  Reservation,
  ReservationUnit,
  WaitlistEntry,
} from '../lib/types'

export interface DashboardData {
  product: Product | null
  units: InventoryUnit[]
  reservations: Reservation[]
  /** Per-jacket claims, keyed by reservation. Drives purchased / refunded / remaining. */
  reservationUnits: Map<string, ReservationUnit[]>
  refunds: Refund[]
  waitlist: WaitlistEntry[]
  customers: Map<string, Customer>
  payments: Map<string, Payment>
  notifications: NotificationRow[]
  activity: AuditLogRow[]
  serverNow: string
}

export interface Metrics {
  total: number
  available: number
  reserved: number
  sold: number
  refunded: number
  reconciling: number
  waiting: number
}

const EMPTY: DashboardData = {
  product: null,
  units: [],
  reservations: [],
  reservationUnits: new Map(),
  refunds: [],
  waitlist: [],
  customers: new Map(),
  payments: new Map(),
  notifications: [],
  activity: [],
  serverNow: new Date().toISOString(),
}

/**
 * Every read here goes through RLS as the signed-in administrator. There is no privileged
 * key in this bundle; if the policies were removed, this component would show nothing.
 */
async function load(): Promise<DashboardData> {
  const [
    products, units, reservations, reservationUnits, refunds, waitlist, customers, payments,
    notifications, activity, now,
  ] = await Promise.all([
      supabase.from('products').select('*').limit(1),
      supabase.from('inventory_units').select('*').order('serial'),
      supabase.from('reservations').select('*').order('created_at', { ascending: false }),
      supabase.from('reservation_units').select('*').order('created_at'),
      supabase.from('refunds').select('*').order('created_at', { ascending: false }),
      supabase.from('waitlist_entries').select('*').order('position'),
      supabase.from('customers').select('id, email, full_name'),
      supabase.from('payments').select('*'),
      supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(60),
      supabase.from('audit_logs').select('*').order('at', { ascending: false }).limit(60),
      supabase.rpc('server_now'),
    ])

  const firstError = [
    products, units, reservations, reservationUnits, refunds, waitlist, customers, payments,
    notifications, activity, now,
  ]
    .map((r) => r.error)
    .find(Boolean)
  if (firstError) throw new Error(firstError.message)

  return {
    product: (products.data?.[0] as Product) ?? null,
    units: (units.data ?? []) as InventoryUnit[],
    reservations: (reservations.data ?? []) as Reservation[],
    reservationUnits: ((reservationUnits.data ?? []) as ReservationUnit[]).reduce((map, unit) => {
      const list = map.get(unit.reservation_id)
      if (list) list.push(unit)
      else map.set(unit.reservation_id, [unit])
      return map
    }, new Map<string, ReservationUnit[]>()),
    refunds: (refunds.data ?? []) as Refund[],
    waitlist: (waitlist.data ?? []) as WaitlistEntry[],
    customers: new Map(((customers.data ?? []) as Customer[]).map((c) => [c.id, c])),
    payments: new Map(((payments.data ?? []) as Payment[]).map((p) => [p.reservation_id, p])),
    notifications: (notifications.data ?? []) as NotificationRow[],
    activity: (activity.data ?? []) as AuditLogRow[],
    // The server's own clock, used to anchor every countdown on this page.
    // Authoritative time. If this ever failed we would rather show a stale anchor than
    // silently fall back to the browser's clock, so the error is surfaced above.
    serverNow: (now.data as string | null) ?? new Date().toISOString(),
  }
}

export function metricsOf(data: DashboardData): Metrics {
  const byState = (state: string) => data.units.filter((u) => u.state === state).length
  return {
    total: data.units.length,
    available: byState('AVAILABLE'),
    reserved: byState('HELD'),
    sold: byState('SOLD'),
    refunded: data.refunds.filter((r) => r.released).reduce((n, r) => n + r.quantity, 0),
    reconciling: data.reservations.filter((r) =>
      ['CAPTURING', 'CLOSING', 'QUARANTINED'].includes(r.state),
    ).length,
    waiting: data.waitlist.filter((w) => w.state === 'WAITING').length,
  }
}

export function useDashboard() {
  const [data, setData] = useState<DashboardData>(EMPTY)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const firstPendingAt = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    try {
      setData(await load())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()

    // Realtime tells us *that* something changed; we then re-read through RLS rather than
    // trusting the payload. Coalesced, because one restock fires a burst of changes.
    //
    // The coalescing is capped. A plain debounce is starved by a continuous stream --
    // every event pushes the deadline out, so under sustained change the refresh never
    // runs and the dashboard quietly stops updating. MAX_COALESCE guarantees a read.
    const DEBOUNCE_MS = 250
    const MAX_COALESCE_MS = 1000

    const scheduleRefresh = () => {
      const now = performance.now()
      firstPendingAt.current ??= now

      const run = () => {
        pending.current = null
        firstPendingAt.current = null
        void refresh()
      }

      if (now - firstPendingAt.current >= MAX_COALESCE_MS) {
        if (pending.current) clearTimeout(pending.current)
        run()
        return
      }
      if (pending.current) clearTimeout(pending.current)
      pending.current = setTimeout(run, DEBOUNCE_MS)
    }

    const channel = supabase.channel('queuehold-dashboard')
    for (const table of [
      'reservations', 'reservation_units', 'refunds', 'inventory_units', 'waitlist_entries',
      'payments', 'audit_logs',
    ]) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, scheduleRefresh)
    }
    void channel.subscribe()

    // A countdown is only as fresh as the clock behind it; re-anchor once a minute.
    const beat = setInterval(() => void refresh(), 60_000)
    return () => {
      if (pending.current) clearTimeout(pending.current)
      firstPendingAt.current = null
      clearInterval(beat)
      void supabase.removeChannel(channel)
    }
  }, [refresh])

  return { data, loading, error, refresh }
}
