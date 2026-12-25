import type { ReactNode } from 'react'
import type { InventoryState, PaymentStatus, ReservationState, WaitlistState } from '../lib/types'

export function Panel({
  title,
  description,
  actions,
  children,
  className = '',
}: {
  title?: string
  description?: string
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section aria-label={title} className={`border border-ink-200 bg-white ${className}`}>
      {(title || actions) && (
        <header className="flex items-start justify-between gap-4 border-b border-ink-200 px-4 py-3">
          <div>
            {title && <h2 className="text-sm font-semibold text-ink-800">{title}</h2>}
            {description && <p className="mt-0.5 text-xs text-ink-500">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      {children}
    </section>
  )
}

export function Button({
  children,
  variant = 'primary',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' }) {
  const base =
    'inline-flex items-center justify-center gap-2 px-3 py-1.5 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50'
  const styles = {
    primary: 'bg-accent-600 text-white hover:bg-accent-700',
    secondary: 'border border-ink-300 bg-white text-ink-700 hover:bg-ink-50',
    ghost: 'text-ink-500 hover:bg-ink-100 hover:text-ink-800',
  }
  return (
    <button {...props} className={`${base} ${styles[variant]} ${props.className ?? ''}`}>
      {children}
    </button>
  )
}

type Tone = 'neutral' | 'live' | 'working' | 'good' | 'bad' | 'warn'

const TONE: Record<Tone, string> = {
  neutral: 'bg-ink-100 text-ink-600',
  live: 'bg-accent-50 text-accent-600',
  working: 'bg-amber-50 text-amber-700',
  good: 'bg-emerald-50 text-emerald-700',
  bad: 'bg-rose-50 text-rose-700',
  warn: 'bg-orange-100 text-orange-800',
}

const DOT: Record<Tone, string> = {
  neutral: 'bg-ink-400',
  live: 'bg-accent-500',
  working: 'bg-amber-500',
  good: 'bg-emerald-600',
  bad: 'bg-rose-500',
  warn: 'bg-orange-500',
}

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[11px] font-medium ${TONE[tone]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${DOT[tone]}`} aria-hidden="true" />
      {children}
    </span>
  )
}

const RESERVATION_TONE: Record<ReservationState, Tone> = {
  CREATING: 'neutral',
  HELD: 'live',
  CAPTURING: 'working',
  SOLD: 'good',
  CLOSING: 'working',
  EXPIRED: 'neutral',
  QUARANTINED: 'bad',
}

const RESERVATION_LABEL: Record<ReservationState, string> = {
  CREATING: 'Preparing',
  HELD: 'Awaiting payment',
  CAPTURING: 'Capturing',
  SOLD: 'Sold',
  CLOSING: 'Closing',
  EXPIRED: 'Expired',
  QUARANTINED: 'Quarantined',
}

export function ReservationStatus({ state }: { state: ReservationState }) {
  return <Status tone={RESERVATION_TONE[state]}>{RESERVATION_LABEL[state]}</Status>
}

const INVENTORY_TONE: Record<InventoryState, Tone> = {
  AVAILABLE: 'neutral',
  HELD: 'live',
  SOLD: 'good',
  QUARANTINED: 'bad',
}

export function InventoryStatus({ state }: { state: InventoryState }) {
  return <Status tone={INVENTORY_TONE[state]}>{state.charAt(0) + state.slice(1).toLowerCase()}</Status>
}

const WAITLIST_TONE: Record<WaitlistState, Tone> = {
  WAITING: 'neutral',
  OFFERED: 'live',
  PURCHASED: 'good',
  MISSED: 'neutral',
}

const WAITLIST_LABEL: Record<WaitlistState, string> = {
  WAITING: 'Waiting',
  OFFERED: 'Offered',
  PURCHASED: 'Purchased',
  MISSED: 'Missed',
}

export function WaitlistStatus({ state }: { state: WaitlistState }) {
  return <Status tone={WAITLIST_TONE[state]}>{WAITLIST_LABEL[state]}</Status>
}

const PAYMENT_TONE: Record<PaymentStatus, Tone> = {
  requires_payment_method: 'neutral',
  requires_capture: 'working',
  succeeded: 'good',
  failed: 'bad',
  canceled: 'neutral',
}

const PAYMENT_LABEL: Record<PaymentStatus, string> = {
  requires_payment_method: 'Not authorised',
  requires_capture: 'Authorised',
  succeeded: 'Captured',
  failed: 'Failed',
  canceled: 'Voided',
}

export function PaymentStatusBadge({ status }: { status: PaymentStatus | null }) {
  if (!status) return <span className="text-xs text-ink-400">—</span>
  return <Status tone={PAYMENT_TONE[status]}>{PAYMENT_LABEL[status]}</Status>
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-[13px] text-ink-400">{children}</p>
}

export function Spinner({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-[13px] text-ink-500">
      <span
        className="h-3 w-3 animate-spin rounded-full border-2 border-ink-300 border-t-accent-600"
        aria-hidden="true"
      />
      {label}
    </span>
  )
}

export function Alert({ tone, children }: { tone: 'bad' | 'warn' | 'good'; children: ReactNode }) {
  const styles = {
    bad: 'border-rose-200 bg-rose-50 text-rose-800',
    warn: 'border-amber-200 bg-amber-50 text-amber-900',
    good: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  }
  return (
    <div role="status" className={`border px-3 py-2 text-[13px] ${styles[tone]}`}>
      {children}
    </div>
  )
}
