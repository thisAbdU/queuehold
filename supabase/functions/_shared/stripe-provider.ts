import Stripe from 'stripe'
import {
  ProviderAmbiguousError,
  ProviderDefiniteError,
  type CreateIntentArgs,
  type IntentStatus,
  type PaymentIntentView,
  type PaymentProvider,
  type RefundStatus,
  type RefundView,
} from './provider.ts'

/**
 * Refuses anything that is not a Stripe test key. The assessment operates exclusively in
 * test mode and this is the first thing that runs.
 */
export function assertTestSecretKey(key: string | undefined): string {
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set')
  if (!/^(sk|rk)_test_/.test(key)) {
    throw new Error('STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_). Live keys are refused.')
  }
  return key
}

function view(intent: Stripe.PaymentIntent): PaymentIntentView {
  return {
    id: intent.id,
    status: intent.status as IntentStatus,
    amountMinor: intent.amount,
    amountReceivedMinor: intent.amount_received ?? 0,
    currency: intent.currency,
    clientSecret: intent.client_secret ?? null,
    livemode: intent.livemode,
    metadata: (intent.metadata ?? {}) as Record<string, string>,
  }
}

/**
 * Translates a Stripe failure into "definitely did not happen" or "outcome unknown".
 *
 * The default is AMBIGUOUS. An unrecognised error must never be read as a definite
 * failure, because a definite failure is what lets inventory be released.
 */
function rethrow(e: unknown, operation: string): never {
  const err = e as Stripe.errors.StripeError
  const code = err?.code ?? err?.type ?? 'unknown'
  const message = `${operation}: ${err?.message ?? String(e)}`

  switch (err?.type) {
    case 'StripeCardError':
    case 'StripeInvalidRequestError':
    case 'StripeIdempotencyError':
    case 'StripeAuthenticationError':
    case 'StripePermissionError':
      throw new ProviderDefiniteError(message, code)
    default:
      // StripeConnectionError, StripeAPIError, StripeRateLimitError, timeouts, anything new.
      throw new ProviderAmbiguousError(message, code)
  }
}

export class StripePaymentProvider implements PaymentProvider {
  private readonly stripe: Stripe

  constructor(secretKey: string) {
    this.stripe = new Stripe(assertTestSecretKey(secretKey), {
      // Fetch-based client so one implementation runs under both Deno and Node.
      httpClient: Stripe.createFetchHttpClient(),
      // Safe because every mutating call below carries our own stable idempotency key.
      maxNetworkRetries: 2,
      timeout: 15_000,
      appInfo: { name: 'QueueHold', version: '0.1.0' },
    })
  }

  async createIntent(args: CreateIntentArgs): Promise<PaymentIntentView> {
    try {
      const intent = await this.stripe.paymentIntents.create(
        {
          amount: args.amountMinor,
          currency: args.currency,
          // Authorisation is not a sale. We decide whether to capture.
          capture_method: 'manual',
          // Cards only. Separate authorisation and capture is unambiguously supported for
          // cards; several other methods either do not support it or use different windows.
          // NB: this parameter is `allowed_payment_method_types` on API v2608 and later --
          // the older `payment_method_types` name no longer exists.
          allowed_payment_method_types: ['card'],
          description: 'QueueHold reservation',
          metadata: {
            app: 'queuehold',
            reservation_id: args.reservationId,
            customer_id: args.customerId,
          },
        },
        { idempotencyKey: args.idempotencyKey },
      )
      return view(intent)
    } catch (e) {
      rethrow(e, 'createIntent')
    }
  }

  async retrieveIntent(id: string): Promise<PaymentIntentView> {
    try {
      return view(await this.stripe.paymentIntents.retrieve(id))
    } catch (e) {
      rethrow(e, 'retrieveIntent')
    }
  }

  /**
   * Recovery path for a lost PaymentIntent-creation response.
   *
   * Caveat: Stripe's search index lags writes by up to a minute, so a null result does
   * NOT prove no intent exists. Callers treat null as "unknown", never as "safe to create
   * a replacement" — replaying the stable idempotency key is the primary recovery.
   */
  async findIntentByReservation(reservationId: string): Promise<PaymentIntentView | null> {
    try {
      const found = await this.stripe.paymentIntents.search({
        query: `metadata["reservation_id"]:"${reservationId}"`,
        limit: 2,
      })
      const first = found.data[0]
      return first ? view(first) : null
    } catch (e) {
      rethrow(e, 'findIntentByReservation')
    }
  }

  async captureIntent(
    id: string,
    args: { idempotencyKey: string; amountMinor: number },
  ): Promise<PaymentIntentView> {
    try {
      const intent = await this.stripe.paymentIntents.capture(
        id,
        { amount_to_capture: args.amountMinor },
        { idempotencyKey: args.idempotencyKey },
      )
      return view(intent)
    } catch (e) {
      rethrow(e, 'captureIntent')
    }
  }

  async refundIntent(
    paymentIntentId: string,
    args: { idempotencyKey: string; amountMinor: number },
  ): Promise<RefundView> {
    try {
      const refund = await this.stripe.refunds.create(
        { payment_intent: paymentIntentId, amount: args.amountMinor },
        { idempotencyKey: args.idempotencyKey },
      )
      return {
        id: refund.id,
        // 'requires_action' is a real Stripe status and is not a success. Anything we do
        // not recognise as settled is pending, which releases nothing.
        status: (['succeeded', 'failed', 'canceled'].includes(refund.status ?? '')
          ? refund.status
          : 'pending') as RefundStatus,
        amountMinor: refund.amount,
        currency: refund.currency,
        paymentIntentId:
          typeof refund.payment_intent === 'string'
            ? refund.payment_intent
            : (refund.payment_intent?.id ?? null),
      }
    } catch (e) {
      rethrow(e, 'refundIntent')
    }
  }

  async cancelIntent(id: string, args: { idempotencyKey: string }): Promise<PaymentIntentView> {
    try {
      const intent = await this.stripe.paymentIntents.cancel(
        id,
        { cancellation_reason: 'abandoned' },
        { idempotencyKey: args.idempotencyKey },
      )
      return view(intent)
    } catch (e) {
      rethrow(e, 'cancelIntent')
    }
  }
}
