/**
 * Real Stripe test-mode verification, end to end.
 *
 * Reconciles Stripe's own records against Supabase for both outcomes that matter:
 * a capture that must take exactly the right amount, and an expired authorisation that
 * must take nothing at all. Prints a report; changes only local demo data.
 *
 * Requires: `supabase start`, `npm run functions`, and a `stripe listen` forwarding to the
 * webhook endpoint on the SAME account as STRIPE_SECRET_KEY.
 *
 *   node scripts/verify-stripe.mjs
 */
import Stripe from 'stripe'
import { readFileSync } from 'node:fs'
import { Client } from 'pg'

const readEnv = (path) => Object.fromEntries(readFileSync(path,'utf8').split('\n')
  .filter(l=>l.includes('=')&&!l.trim().startsWith('#'))
  .map(l=>[l.slice(0,l.indexOf('=')).trim(), l.slice(l.indexOf('=')+1).trim().replace(/^["']|["']$/g,'')]))
const env = readEnv('supabase/functions/.env')
const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() })
const db = new Client({connectionString: env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'})
await db.connect()
// The gateway wants a publishable key present; it is not what authorises anything here.
// Read it rather than hard-coding one, so this runs against a freshly started stack.
const AK = readEnv('.env.local').VITE_SUPABASE_ANON_KEY
if (!AK) { console.error('VITE_SUPABASE_ANON_KEY is not set in .env.local'); process.exit(1) }
const F='http://127.0.0.1:54321/functions/v1'
const line = (s) => console.log('\n' + s + '\n' + '-'.repeat(s.length))

// ---- clean slate, then a REAL restock through the admin endpoint ----
await db.query(`delete from public.audit_logs; delete from public.notifications;
  delete from public.payment_operations; delete from public.stripe_events; delete from public.payments;
  delete from public.reservations; delete from public.waitlist_entries; delete from public.inventory_units;
  delete from public.customers; delete from public.products; delete from public.rate_limits;`)
await db.query(`select setval(pg_get_serial_sequence('public.waitlist_entries','position'),1,false)`)
await db.query(readFileSync('supabase/seed.sql','utf8'))

const auth = await (await fetch(`http://127.0.0.1:54321/auth/v1/token?grant_type=password`, {
  method:'POST', headers:{apikey:AK,'Content-Type':'application/json'},
  body:JSON.stringify({email:'admin@queuehold.test',password:'queuehold-local-demo'})})).json()
const restock = await (await fetch(`${F}/admin-restock`, { method:'POST',
  headers:{apikey:AK, Authorization:`Bearer ${auth.access_token}`,'Content-Type':'application/json'},
  body:JSON.stringify({product_id:'00000000-0000-4000-8000-000000000001', quantity:3})})).json()
line('1. PaymentIntent creation (real)')
console.log('armed:', restock.armed.map(a=>a.status).join(', '))

const { rows: res } = await db.query(`select r.id, p.stripe_payment_intent_id pi, n.purchase_url
  from public.reservations r join public.payments p on p.reservation_id=r.id
  join public.notifications n on n.reservation_id=r.id and n.kind='reservation_offer'
  order by r.created_at`)
const token = (u) => u.split('/r/')[1]

// ---- A: authorise then capture, and reconcile against Stripe ----
line('2. Authorisation -> manual capture -> reconciliation')
await stripe.paymentIntents.confirm(res[0].pi, { payment_method:'pm_card_visa', return_url:'http://localhost:5173' })
let pi = await stripe.paymentIntents.retrieve(res[0].pi)
console.log('after authorisation : stripe status =', pi.status, '| amount_capturable =', pi.amount_capturable)
const pay = await (await fetch(`${F}/pay`, {method:'POST',headers:{apikey:AK,'Content-Type':'application/json'},
  body:JSON.stringify({token: token(res[0].purchase_url)})})).json()
console.log('our /pay endpoint   :', pay.outcome, pay.detail ?? '')
pi = await stripe.paymentIntents.retrieve(res[0].pi, { expand:['latest_charge'] })
const ch = pi.latest_charge
console.log('after capture       : stripe status =', pi.status, '| amount_received =', pi.amount_received)
console.log('stripe charge       : id =', ch.id, '| captured =', ch.captured, '| amount_captured =', ch.amount_captured, ch.currency)
const { rows: [dbA] } = await db.query(`select r.state, p.status, p.amount_captured_minor, u.state unit
  from public.reservations r join public.payments p on p.reservation_id=r.id
  join public.inventory_units u on u.id=r.inventory_unit_id where r.id=$1`,[res[0].id])
console.log('supabase            : reservation =', dbA.state, '| payment =', dbA.status,
            '| captured =', dbA.amount_captured_minor, '| jacket =', dbA.unit)
const reconciles = ch.amount_captured === dbA.amount_captured_minor
  && pi.status === 'succeeded' && dbA.state === 'SOLD'
console.log('RECONCILES          :', reconciles ? 'YES' : 'NO ***')
// A verification script that prints "NO ***" and exits 0 is not a verification script.
if (!reconciles) process.exitCode = 1

// ---- B: the deadline passes, THEN the customer authorises. Nothing may be captured. ----
//
// Ordering matters and this script got it wrong at first. Authorising while a reservation
// is still valid fires a real payment_intent.amount_capturable_updated, and the webhook's
// backup capture path correctly captures it immediately -- so "authorise, then expire"
// is a race the script loses whenever webhooks are flowing. Expiring first is both
// deterministic and the case actually worth proving: a real card hold that must never
// become a charge.
line('3. Deadline passes, then the card is authorised -> hold voided, no money taken')
await db.query(`update public.reservations set expires_at = now() - interval '1 second' where id=$1`,[res[1].id])
console.log('deadline            : moved into the past before any authorisation')
await stripe.paymentIntents.confirm(res[1].pi, { payment_method:'pm_card_visa', return_url:'http://localhost:5173' })
let piB = await stripe.paymentIntents.retrieve(res[1].pi)
console.log('authorised anyway   : stripe status =', piB.status, '| real hold on the card =', piB.amount_capturable)

// Give the real webhook time to arrive and be refused, then let the worker close it out.
await new Promise(r => setTimeout(r, 6000))
const { rows: [mid] } = await db.query('select state from public.reservations where id=$1',[res[1].id])
console.log('after the webhook   : reservation =', mid.state, '(capture must have been refused)')

const worker = await (await fetch(`${F}/worker`,{method:'POST',headers:{'x-worker-secret':env.WORKER_SECRET}})).json()
console.log('worker              :', JSON.stringify(worker.expirations), 'reallocated =', worker.reallocated)
piB = await stripe.paymentIntents.retrieve(res[1].pi, { expand:['latest_charge'] })
console.log('after cancellation  : stripe status =', piB.status, '| amount_received =', piB.amount_received)
if (piB.latest_charge) console.log('stripe charge       : captured =', piB.latest_charge.captured,
  '| amount_captured =', piB.latest_charge.amount_captured)
const { rows: [dbB] } = await db.query(`select r.state, p.status, u.state unit
  from public.reservations r join public.payments p on p.reservation_id=r.id
  join public.inventory_units u on u.id=r.inventory_unit_id where r.id=$1`,[res[1].id])
console.log('supabase            : reservation =', dbB.state, '| payment =', dbB.status, '| jacket =', dbB.unit)
const ok = piB.status === 'canceled' && piB.amount_received === 0 && dbB.state === 'EXPIRED'
console.log('NO MONEY TAKEN      :', ok ? 'YES' : 'NO ***')
if (!ok) process.exitCode = 1

await db.end()
