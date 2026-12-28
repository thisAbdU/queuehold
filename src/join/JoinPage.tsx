import { useEffect, useState } from 'react'
import { Alert, Button, Panel, Spinner } from '../components/ui'
import { ApiError, fetchJoinProducts, joinWaitlist, type PublicProduct } from '../lib/api'
import { money } from '../lib/format'

const QUANTITIES = [1, 2, 3] as const

/**
 * Joining the waiting list, with the quantity selector.
 *
 * The selector is a convenience. join_waitlist re-validates the quantity, and the column
 * CHECK constraint is the backstop under that -- so a crafted request body cannot ask for
 * four.
 */
export function JoinPage() {
  const [product, setProduct] = useState<PublicProduct | null>(null)
  const [loading, setLoading] = useState(true)
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [quantity, setQuantity] = useState<number>(1)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ outcome: string; position: number | null; quantity: number } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const { products } = await fetchJoinProducts()
        setProduct(products[0] ?? null)
      } catch (e) {
        setFailure(e instanceof Error ? e.message : String(e))
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!product || busy) return
    setBusy(true)
    setFailure(null)
    try {
      setResult(await joinWaitlist(product.id, email.trim(), fullName.trim(), quantity))
    } catch (e) {
      setFailure(
        e instanceof ApiError
          ? { invalid_email: 'That email address does not look right.',
              invalid_name: 'Please give a name.',
              invalid_quantity: 'You can ask for one, two or three.',
              rate_limited: 'Too many attempts. Please wait a minute.' }[e.code] ??
            `Could not join: ${e.code}`
          : e instanceof Error
            ? e.message
            : String(e),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-4 py-10">
      <div className="mb-5">
        <h1 className="text-sm font-semibold tracking-tight text-ink-900">QueueHold</h1>
      </div>

      {loading ? (
        <Panel title="Waiting list">
          <div className="px-4 py-12 text-center">
            <Spinner label="Loading" />
          </div>
        </Panel>
      ) : !product ? (
        <Alert tone="bad">Nothing is open for the waiting list right now.</Alert>
      ) : result ? (
        <Panel title="You are in line">
          <div className="px-4 py-8 text-center">
            <h2 className="text-[15px] font-semibold text-emerald-700">
              {result.outcome === 'already_waiting'
                ? 'You were already in line'
                : result.outcome === 'updated'
                  ? 'Your request is updated'
                  : 'Added to the waiting list'}
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-500">
              Position <span className="tabular font-semibold text-ink-800">{result.position}</span> ·
              asking for{' '}
              <span className="tabular font-semibold text-ink-800">{result.quantity}</span>
              {result.quantity === 1 ? ' jacket' : ' jackets'}.
            </p>
            <p className="mt-3 text-[12px] leading-relaxed text-ink-400">
              We will send you a private link when it is your turn. If fewer are available than you
              asked for, you can take what there is or pass and keep your place.
            </p>
          </div>
        </Panel>
      ) : (
        <Panel title="Join the waiting list" description={product.name}>
          <form onSubmit={submit} className="space-y-4 px-4 py-4">
            <div className="flex items-start justify-between gap-4">
              <p className="text-[13px] leading-relaxed text-ink-500">{product.description}</p>
              <span className="tabular shrink-0 text-[15px] font-semibold text-ink-900">
                {money(product.price_minor, product.currency)}
              </span>
            </div>

            <div>
              <label htmlFor="join-name" className="label">Name</label>
              <input
                id="join-name"
                required
                maxLength={80}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="mt-1 w-full border border-ink-200 px-3 py-2 text-[13px] text-ink-800 focus:border-accent-500 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="join-email" className="label">Email</label>
              <input
                id="join-email"
                type="email"
                required
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1 w-full border border-ink-200 px-3 py-2 text-[13px] text-ink-800 focus:border-accent-500 focus:outline-none"
              />
            </div>

            <fieldset>
              <legend className="label">How many?</legend>
              <div className="mt-1 flex gap-2">
                {QUANTITIES.map((n) => (
                  <label
                    key={n}
                    data-quantity={n}
                    className={`flex flex-1 cursor-pointer items-center justify-center border px-3 py-2 text-[13px] ${
                      quantity === n
                        ? 'border-accent-500 bg-accent-50 font-semibold text-accent-700'
                        : 'border-ink-200 text-ink-600 hover:bg-ink-50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="quantity"
                      value={n}
                      checked={quantity === n}
                      onChange={() => setQuantity(n)}
                      className="sr-only"
                    />
                    {n}
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] text-ink-400">
                Total {money(product.price_minor * quantity, product.currency)}. If fewer are free
                when your turn comes, we will offer what there is.
              </p>
            </fieldset>

            {failure && <Alert tone="bad">{failure}</Alert>}

            <Button type="submit" disabled={busy} className="w-full">
              {busy ? <Spinner label="Joining" /> : 'Join the waiting list'}
            </Button>
          </form>
        </Panel>
      )}
    </main>
  )
}
