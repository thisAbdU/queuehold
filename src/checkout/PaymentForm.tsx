import { useState, type FormEvent } from 'react'
import { PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js'
import { Alert, Button, Spinner } from '../components/ui'
import { requestCapture } from '../lib/api'
import type { PublicReservation } from '../lib/types'

type Stage = 'idle' | 'authorising' | 'confirming'

export function PaymentForm({
  token,
  amountLabel,
  onSettled,
}: {
  token: string
  amountLabel: string
  onSettled: (reservation: PublicReservation | null, outcome: string, detail: string | null) => void
}) {
  const stripe = useStripe()
  const elements = useElements()
  const [stage, setStage] = useState<Stage>('idle')
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!stripe || !elements) return

    setError(null)
    setStage('authorising')

    // Step one: the card is authorised by Stripe.js. This places a hold. It is NOT a sale,
    // and nothing here decides that it is.
    const { error: stripeError } = await stripe.confirmPayment({
      elements,
      redirect: 'if_required',
    })

    if (stripeError) {
      setError(stripeError.message ?? 'Your payment could not be authorised.')
      setStage('idle')
      return
    }

    // Step two: ask the server to re-evaluate. It decides, under lock, against its own
    // clock, whether this reservation may still be captured.
    setStage('confirming')
    try {
      const result = await requestCapture(token)
      onSettled(result.reservation, result.outcome, result.detail)
    } catch {
      onSettled(null, 'unknown', null)
    } finally {
      setStage('idle')
    }
  }

  const busy = stage !== 'idle'

  return (
    <form onSubmit={submit} className="space-y-4">
      <PaymentElement options={{ layout: 'tabs' }} />

      {error && <Alert tone="bad">{error}</Alert>}

      <Button type="submit" disabled={!stripe || busy} className="w-full py-2.5">
        {stage === 'authorising' ? (
          <Spinner label="Authorising your card" />
        ) : stage === 'confirming' ? (
          <Spinner label="Confirming with the shop" />
        ) : (
          `Pay ${amountLabel}`
        )}
      </Button>

      <p className="text-center text-[11px] leading-relaxed text-ink-400">
        Your card is authorised first and only charged once the shop confirms this jacket is
        still yours. Test mode — no real payment is taken.
      </p>
    </form>
  )
}
