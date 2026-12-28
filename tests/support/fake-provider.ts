import {
  ProviderAmbiguousError,
  ProviderDefiniteError,
  type CreateIntentArgs,
  type IntentStatus,
  type PaymentIntentView,
  type PaymentProvider,
  type RefundStatus,
  type RefundView,
} from '../../supabase/functions/_shared/provider.ts'

export type FaultKind =
  /** The call does not take effect and the caller is told so. */
  | 'definite'
  /** The call does not take effect but the caller cannot know that. */
  | 'ambiguous'
  /** The call DOES take effect and then the response is lost. The dangerous one. */
  | 'lost'

export interface Fault {
  kind: FaultKind
  code?: string | undefined
  /** Number of calls to fail before behaving normally. Default: every call. */
  times?: number
}

export type Operation =
  | 'createIntent'
  | 'retrieveIntent'
  | 'captureIntent'
  | 'cancelIntent'
  | 'refundIntent'
  | 'findIntentByReservation'

/**
 * A payment provider that behaves like Stripe, including idempotency-key replay, and can
 * be made to fail in the specific ways Stripe cannot be asked to fail on demand.
 *
 * Tests using this are labelled [simulated] and are never presented as evidence that the
 * real Stripe integration works. That evidence comes from Phase 5.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly intents = new Map<string, PaymentIntentView>()
  readonly calls: { op: Operation; id: string }[] = []
  private readonly idempotency = new Map<string, string>()
  /**
   * Stripe saves the status code and body of the first response for an idempotency key and
   * replays it on reuse -- a failure included. Modelling only the success half is what let
   * a capture retried after a definite failure look like it worked here when it could not
   * have against the real API.
   */
  private readonly idempotencyErrors = new Map<string, ProviderDefiniteError>()
  readonly refunds = new Map<string, RefundView>()
  /** Status the next refund settles into. Stripe can hold a refund pending for days. */
  private refundStatus: RefundStatus = 'succeeded'
  private readonly faults = new Map<Operation, Fault>()
  private readonly used = new Map<Operation, number>()
  private sequence = 0

  injectFault(op: Operation, fault: Fault): void {
    this.faults.set(op, fault)
    this.used.set(op, 0)
  }

  clearFaults(): void {
    this.faults.clear()
    this.used.clear()
  }

  /** Make the next refunds settle as something other than succeeded. */
  setRefundStatus(status: RefundStatus): void {
    this.refundStatus = status
  }

  refundedTotal(): number {
    let total = 0
    for (const refund of this.refunds.values()) {
      if (refund.status === 'succeeded') total += refund.amountMinor
    }
    return total
  }

  countOf(op: Operation): number {
    return this.calls.filter((c) => c.op === op).length
  }

  /** Stands in for the customer completing Stripe.js: the card is now authorised. */
  authorize(intentId: string): void {
    this.require(intentId).status = 'requires_capture'
  }

  setStatus(intentId: string, status: IntentStatus): void {
    this.require(intentId).status = status
  }

  statusOf(intentId: string): IntentStatus {
    return this.require(intentId).status
  }

  /** Forces a divergence between what the provider reports and what we expect. */
  tamper(intentId: string, patch: Partial<PaymentIntentView>): void {
    Object.assign(this.require(intentId), patch)
  }

  capturedTotal(): number {
    let total = 0
    for (const intent of this.intents.values()) {
      if (intent.status === 'succeeded') total += intent.amountReceivedMinor
    }
    return total
  }

  private require(id: string): PaymentIntentView {
    const intent = this.intents.get(id)
    if (!intent) throw new Error(`no such intent ${id}`)
    return intent
  }

  /** Returns the fault to apply to this call, consuming one use of a bounded fault. */
  private take(op: Operation): Fault | null {
    const fault = this.faults.get(op)
    if (!fault) return null
    const used = this.used.get(op) ?? 0
    if (fault.times !== undefined && used >= fault.times) return null
    this.used.set(op, used + 1)
    return fault
  }

  private raise(fault: Fault, op: Operation): never {
    const code = fault.code ?? `${op}_fault`
    if (fault.kind === 'definite') throw new ProviderDefiniteError(`${op} rejected`, code)
    throw new ProviderAmbiguousError(`${op} outcome unknown`, code)
  }

  async createIntent(args: CreateIntentArgs): Promise<PaymentIntentView> {
    this.calls.push({ op: 'createIntent', id: args.reservationId })
    const fault = this.take('createIntent')
    if (fault && fault.kind !== 'lost') this.raise(fault, 'createIntent')

    // Stripe replays the stored response for a repeated idempotency key.
    const existingId = this.idempotency.get(args.idempotencyKey)
    let intent: PaymentIntentView
    if (existingId) {
      intent = this.require(existingId)
    } else {
      intent = {
        id: `pi_fake_${++this.sequence}`,
        status: 'requires_payment_method',
        amountMinor: args.amountMinor,
        amountReceivedMinor: 0,
        currency: args.currency,
        clientSecret: `pi_fake_${this.sequence}_secret_test`,
        livemode: false,
        metadata: { reservation_id: args.reservationId, customer_id: args.customerId },
      }
      this.intents.set(intent.id, intent)
      this.idempotency.set(args.idempotencyKey, intent.id)
    }

    // 'lost': the intent now exists at the provider, but the caller never finds out.
    if (fault?.kind === 'lost') this.raise({ kind: 'ambiguous', code: fault.code }, 'createIntent')
    return { ...intent }
  }

  async retrieveIntent(id: string): Promise<PaymentIntentView> {
    this.calls.push({ op: 'retrieveIntent', id })
    const fault = this.take('retrieveIntent')
    if (fault) this.raise(fault, 'retrieveIntent')
    return { ...this.require(id) }
  }

  async findIntentByReservation(reservationId: string): Promise<PaymentIntentView | null> {
    this.calls.push({ op: 'findIntentByReservation', id: reservationId })
    const fault = this.take('findIntentByReservation')
    if (fault) this.raise(fault, 'findIntentByReservation')
    for (const intent of this.intents.values()) {
      if (intent.metadata.reservation_id === reservationId) return { ...intent }
    }
    return null
  }

  async captureIntent(
    id: string,
    args: { idempotencyKey: string; amountMinor: number },
  ): Promise<PaymentIntentView> {
    this.calls.push({ op: 'captureIntent', id })
    const fault = this.take('captureIntent')
    if (fault && fault.kind !== 'lost') this.raise(fault, 'captureIntent')

    const intent = this.require(id)

    const cachedError = this.idempotencyErrors.get(args.idempotencyKey)
    if (cachedError) throw cachedError

    const replayed = this.idempotency.get(args.idempotencyKey) === id && intent.status === 'succeeded'

    if (!replayed) {
      if (intent.status !== 'requires_capture') {
        const rejection = new ProviderDefiniteError(
          `cannot capture intent in status ${intent.status}`,
          'payment_intent_unexpected_state',
        )
        this.idempotencyErrors.set(args.idempotencyKey, rejection)
        throw rejection
      }
      intent.status = 'succeeded'
      intent.amountReceivedMinor = args.amountMinor
      this.idempotency.set(args.idempotencyKey, id)
    }

    // 'lost': the money IS captured and the caller is told nothing.
    if (fault?.kind === 'lost') this.raise({ kind: 'ambiguous', code: fault.code }, 'captureIntent')
    return { ...intent }
  }

  async refundIntent(
    paymentIntentId: string,
    args: { idempotencyKey: string; amountMinor: number },
  ): Promise<RefundView> {
    this.calls.push({ op: 'refundIntent', id: paymentIntentId })
    const fault = this.take('refundIntent')
    if (fault && fault.kind !== 'lost') this.raise(fault, 'refundIntent')

    const cachedError = this.idempotencyErrors.get(args.idempotencyKey)
    if (cachedError) throw cachedError

    // Stripe replays the stored refund for a repeated key rather than issuing a second.
    const existingId = this.idempotency.get(args.idempotencyKey)
    let refund = existingId ? this.refunds.get(existingId) : undefined
    if (!refund) {
      const intent = this.require(paymentIntentId)
      if (intent.status !== 'succeeded') {
        const rejection = new ProviderDefiniteError(
          `cannot refund intent in status ${intent.status}`,
          'charge_not_captured',
        )
        this.idempotencyErrors.set(args.idempotencyKey, rejection)
        throw rejection
      }
      refund = {
        id: `re_fake_${++this.sequence}`,
        status: this.refundStatus,
        amountMinor: args.amountMinor,
        currency: intent.currency,
        paymentIntentId,
      }
      this.refunds.set(refund.id, refund)
      this.idempotency.set(args.idempotencyKey, refund.id)
    }

    // 'lost': the refund exists at Stripe and the caller is told nothing.
    if (fault?.kind === 'lost') this.raise({ kind: 'ambiguous', code: fault.code }, 'refundIntent')
    return { ...refund }
  }

  async cancelIntent(id: string, args: { idempotencyKey: string }): Promise<PaymentIntentView> {
    this.calls.push({ op: 'cancelIntent', id })
    const fault = this.take('cancelIntent')
    if (fault && fault.kind !== 'lost') this.raise(fault, 'cancelIntent')

    const intent = this.require(id)
    if (intent.status === 'succeeded') {
      throw new ProviderDefiniteError('cannot cancel a succeeded intent', 'payment_intent_unexpected_state')
    }
    intent.status = 'canceled'
    this.idempotency.set(args.idempotencyKey, id)

    if (fault?.kind === 'lost') this.raise({ kind: 'ambiguous', code: fault.code }, 'cancelIntent')
    return { ...intent }
  }
}
