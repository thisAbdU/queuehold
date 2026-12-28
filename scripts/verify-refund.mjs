/**
 * Real Stripe test-mode verification of the refund mechanics this application depends on.
 *
 * Deliberately narrow and self-contained: it talks to Stripe only, so it can run without
 * the local Edge Functions stack. What it checks is exactly what the database assumes
 * about Stripe, and nothing it asserts is simulated.
 *
 *   node scripts/verify-refund.mjs
 */
import Stripe from 'stripe'
import { readFileSync } from 'node:fs'

const readEnv = (path) => Object.fromEntries(readFileSync(path,'utf8').split('\n')
  .filter(l=>l.includes('=')&&!l.trim().startsWith('#'))
  .map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim().replace(/^["']|["']$/g,'')]))
const env = readEnv('supabase/functions/.env')
if (!/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY ?? '')) {
  console.error('STRIPE_SECRET_KEY must be a test-mode key'); process.exit(1)
}
const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() })

const UNIT = 18900
const QTY = 3
const line = (s) => console.log('\n' + s + '\n' + '-'.repeat(s.length))
let failures = 0
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`)
}

const stamp = process.env.RUN_ID ?? String(process.hrtime.bigint())
const resId = `verify-${stamp}`

line('A three-jacket order, authorised and captured')
let intent = await stripe.paymentIntents.create({
  amount: UNIT * QTY, currency: 'usd', capture_method: 'manual',
  allowed_payment_method_types: ['card'],
  payment_method: 'pm_card_visa', confirm: true,
  metadata: { app: 'queuehold-verify', reservation_id: resId },
}, { idempotencyKey: `pi_create:${resId}` })
check('livemode is false', intent.livemode, false)
check('status after authorisation', intent.status, 'requires_capture')

intent = await stripe.paymentIntents.capture(intent.id, { amount_to_capture: UNIT * QTY },
  { idempotencyKey: `capture:${resId}` })
check('captured total', intent.amount_received, UNIT * QTY)

line('Refunding one jacket takes exactly the unit price')
const first = await stripe.refunds.create({ payment_intent: intent.id, amount: UNIT },
  { idempotencyKey: `refund:${resId}:1` })
check('refund amount', first.amount, UNIT)
check('refund status', first.status, 'succeeded')

line('Replaying the same idempotency key returns the SAME refund, not a second one')
const replay = await stripe.refunds.create({ payment_intent: intent.id, amount: UNIT },
  { idempotencyKey: `refund:${resId}:1` })
check('replayed refund id', replay.id, first.id)
const afterReplay = await stripe.charges.retrieve(intent.latest_charge)
check('amount refunded after replay', afterReplay.amount_refunded, UNIT)

line('A second refund is a distinct refund under its own key')
const second = await stripe.refunds.create({ payment_intent: intent.id, amount: UNIT },
  { idempotencyKey: `refund:${resId}:2` })
check('second refund is distinct', second.id !== first.id, true)
const afterSecond = await stripe.charges.retrieve(intent.latest_charge)
check('amount refunded after two', afterSecond.amount_refunded, UNIT * 2)

line('Stripe refuses to refund more than remains — the same bound the database enforces')
let refused = null
try {
  await stripe.refunds.create({ payment_intent: intent.id, amount: UNIT * 2 },
    { idempotencyKey: `refund:${resId}:3` })
} catch (e) { refused = e.code ?? e.type }
check('over-refund refused', refused !== null, true)
console.log(`      Stripe said: ${refused}`)

const finalCharge = await stripe.charges.retrieve(intent.latest_charge)
line('Reconciliation')
console.log(`payment_intent      ${intent.id}`)
console.log(`captured            ${finalCharge.amount_captured}`)
console.log(`refunded            ${finalCharge.amount_refunded}`)
console.log(`net to the merchant ${finalCharge.amount_captured - finalCharge.amount_refunded}`)
check('net equals one jacket', finalCharge.amount_captured - finalCharge.amount_refunded, UNIT)

console.log(failures === 0 ? '\nAll refund checks passed against Stripe test mode.' : `\n${failures} check(s) FAILED.`)
process.exit(failures === 0 ? 0 : 1)
