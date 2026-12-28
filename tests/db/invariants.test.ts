import type { Client } from 'pg'
import {
  CURRENCY,
  DEFAULT_TTL_SECONDS,
  PRICE_MINOR,
  PRODUCT_ID,
  connect,
  one,
  resetScenario,
  restock,
  restockAndActivate,
  rows,
  unitsOf,
} from './helpers'

/**
 * These tests bypass every RPC and write straight to the tables as a superuser.
 * If an invariant only holds because some TypeScript asked nicely, it fails here.
 */
describe('database-enforced invariants', () => {
  let db: Client

  beforeAll(async () => {
    db = await connect()
  })
  afterAll(async () => {
    await db.end()
  })
  beforeEach(async () => {
    await resetScenario(db)
  })

  it('ships the contractual 30 minute reservation window by default', async () => {
    const product = await one<{ reservation_ttl_seconds: number; price_minor: number; currency: string }>(
      db,
      'select reservation_ttl_seconds, price_minor, currency from public.products where id = $1',
      [PRODUCT_ID],
    )
    expect(product.reservation_ttl_seconds).toBe(DEFAULT_TTL_SECONDS)
    expect(product.reservation_ttl_seconds).toBe(30 * 60)
    expect(product.price_minor).toBe(PRICE_MINOR)
    expect(product.currency).toBe(CURRENCY)
  })

  it('refuses a second live allocation of the same jacket', async () => {
    const [held] = await restockAndActivate(db, 1)
    const other = await one<{ id: string }>(
      db,
      `select c.id from public.customers c
       where c.id <> $1
       order by c.id limit 1`,
      [held!.customer_id],
    )
    const entry = await one<{ id: string }>(
      db,
      'select id from public.waitlist_entries where customer_id = $1',
      [other.id],
    )

    // The forged reservation itself is allowed; claiming a jacket another live
    // reservation already holds is not.
    const forged = await one<{ id: string }>(
      db,
      `insert into public.reservations
         (product_id, customer_id, waitlist_entry_id, token_hash, state,
          quantity, quantity_requested, unit_amount_minor, amount_minor, currency,
          ttl_seconds, activated_at, expires_at)
       values ($1, $2, $3, extensions.digest('forged', 'sha256'), 'HELD',
               1, 1, $4, $4, $5, $6, now(), now() + interval '30 minutes')
       returning id`,
      [PRODUCT_ID, other.id, entry.id, PRICE_MINOR, CURRENCY, DEFAULT_TTL_SECONDS],
    )

    const heldUnit = (await unitsOf(db, held!.reservation_id))[0]!
    await expect(
      db.query(
        'insert into public.reservation_units (reservation_id, inventory_unit_id) values ($1, $2)',
        [forged.id, heldUnit.inventory_unit_id],
      ),
    ).rejects.toThrow(/reservation_units_one_live_per_unit/)
  })

  it('refuses a second sale of the same jacket', async () => {
    const [sold] = await restockAndActivate(db, 1)
    await db.query(`update public.reservations set state = 'SOLD', finalized_at = now() where id = $1`, [
      sold!.reservation_id,
    ])

    const other = await one<{ id: string }>(
      db,
      'select id from public.customers where id <> $1 order by id limit 1',
      [sold!.customer_id],
    )
    const entry = await one<{ id: string }>(
      db,
      'select id from public.waitlist_entries where customer_id = $1',
      [other.id],
    )

    const soldUnit = (await unitsOf(db, sold!.reservation_id))[0]!
    await db.query(`update public.reservation_units set state = 'SOLD' where reservation_id = $1`, [
      sold!.reservation_id,
    ])

    const forged = await one<{ id: string }>(
      db,
      `insert into public.reservations
         (product_id, customer_id, waitlist_entry_id, token_hash, state,
          quantity, quantity_requested, unit_amount_minor, amount_minor, currency,
          ttl_seconds, activated_at, expires_at, finalized_at)
       values ($1, $2, $3, extensions.digest('forged2', 'sha256'), 'SOLD',
               1, 1, $4, $4, $5, $6, now(), now(), now())
       returning id`,
      [PRODUCT_ID, other.id, entry.id, PRICE_MINOR, CURRENCY, DEFAULT_TTL_SECONDS],
    )

    await expect(
      db.query(
        `insert into public.reservation_units (reservation_id, inventory_unit_id, state)
         values ($1, $2, 'SOLD')`,
        [forged.id, soldUnit.inventory_unit_id],
      ),
    ).rejects.toThrow(/reservation_units_one_live_per_unit/)
  })

  it('refuses a second live reservation for the same customer', async () => {
    const [first] = await restockAndActivate(db, 1)
    // A spare jacket exists, but this customer already holds one.
    const freeUnit = await one<{ id: string }>(
      db,
      `insert into public.inventory_units (product_id, serial) values ($1, 'SPARE-1') returning id`,
      [PRODUCT_ID],
    )

    void freeUnit
    await expect(
      db.query(
        `insert into public.reservations
           (product_id, customer_id, waitlist_entry_id, token_hash,
            state, quantity, quantity_requested, unit_amount_minor, amount_minor,
            currency, ttl_seconds, activated_at, expires_at)
         values ($1, $2, $3, extensions.digest('forged3', 'sha256'),
                 'HELD', 1, 1, $4, $4, $5, $6, now(), now() + interval '30 minutes')`,
        [
          PRODUCT_ID,
          first!.customer_id,
          (await one<{ id: string }>(db, 'select id from public.waitlist_entries where customer_id = $1', [
            first!.customer_id,
          ])).id,
          PRICE_MINOR,
          CURRENCY,
          DEFAULT_TTL_SECONDS,
        ],
      ),
    ).rejects.toThrow(/reservations_one_active_per_customer/)
  })

  it('refuses a second PaymentIntent for one reservation', async () => {
    const [res] = await restockAndActivate(db, 1)
    await expect(
      db.query(
        `insert into public.payments (reservation_id, stripe_payment_intent_id, status, amount_minor, currency)
         values ($1, 'pi_duplicate', 'requires_capture', $2, $3)`,
        [res!.reservation_id, PRICE_MINOR, CURRENCY],
      ),
    ).rejects.toThrow(/payments_reservation_id_key/)
  })

  it('refuses the same PaymentIntent id on two reservations', async () => {
    const [a, b] = await restockAndActivate(db, 2)
    const existing = await one<{ stripe_payment_intent_id: string }>(
      db,
      'select stripe_payment_intent_id from public.payments where reservation_id = $1',
      [a!.reservation_id],
    )
    await db.query('delete from public.payments where reservation_id = $1', [b!.reservation_id])
    await expect(
      db.query(
        `insert into public.payments (reservation_id, stripe_payment_intent_id, status, amount_minor, currency)
         values ($1, $2, 'requires_capture', $3, $4)`,
        [b!.reservation_id, existing.stripe_payment_intent_id, PRICE_MINOR, CURRENCY],
      ),
    ).rejects.toThrow(/payments_stripe_payment_intent_id_key/)
  })

  it('cannot record a live-mode payment at all', async () => {
    const [res] = await restockAndActivate(db, 1)
    await expect(
      db.query('update public.payments set livemode = true where reservation_id = $1', [res!.reservation_id]),
    ).rejects.toThrow(/payments_livemode_check/)
  })

  it('cannot record a live-mode Stripe event at all', async () => {
    await expect(
      db.query(
        `insert into public.stripe_events (id, type, livemode, payload)
         values ('evt_live', 'payment_intent.succeeded', true, '{}'::jsonb)`,
      ),
    ).rejects.toThrow(/stripe_events_livemode_check/)
  })

  it('rejects a duplicate Stripe event id by primary key', async () => {
    const insert = `insert into public.stripe_events (id, type, livemode, payload)
                    values ('evt_dupe', 'payment_intent.succeeded', false, '{}'::jsonb)`
    await db.query(insert)
    await expect(db.query(insert)).rejects.toThrow(/stripe_events_pkey/)
  })

  it('cannot hold a reservation without a deadline', async () => {
    const [res] = await restockAndActivate(db, 1)
    await expect(
      db.query('update public.reservations set expires_at = null where id = $1', [res!.reservation_id]),
    ).rejects.toThrow(/reservation_activation_pairs|reservation_live_needs_deadline/)
  })

  it('cannot capture more than was authorised, or succeed on a partial capture', async () => {
    const [res] = await restockAndActivate(db, 1)
    await expect(
      db.query('update public.payments set amount_captured_minor = $2 where reservation_id = $1', [
        res!.reservation_id,
        PRICE_MINOR + 1,
      ]),
    ).rejects.toThrow(/payment_captured_within_authorized/)

    await expect(
      db.query(
        `update public.payments set status = 'succeeded', amount_captured_minor = $2 where reservation_id = $1`,
        [res!.reservation_id, PRICE_MINOR - 1],
      ),
    ).rejects.toThrow(/payment_succeeded_is_fully_captured/)
  })

  it('rejects a non-positive price and a mis-cased currency', async () => {
    await expect(
      db.query('update public.products set price_minor = 0 where id = $1', [PRODUCT_ID]),
    ).rejects.toThrow(/products_price_minor_check/)
    await expect(
      db.query(`update public.products set currency = 'USD' where id = $1`, [PRODUCT_ID]),
    ).rejects.toThrow(/products_currency_check/)
  })

  it('stores only a hash of the purchase token', async () => {
    const [res] = await restock(db, 1)
    const stored = await one<{ token_hash: Buffer; matches: boolean }>(
      db,
      `select token_hash, token_hash = extensions.digest($2, 'sha256') as matches
         from public.reservations where id = $1`,
      [res!.reservation_id, res!.purchase_token],
    )
    expect(stored.matches).toBe(true)
    expect(res!.purchase_token).toMatch(/^[0-9a-f]{64}$/)

    // The plaintext appears nowhere in the reservations row.
    const dump = await one<{ row: string }>(
      db,
      'select r::text as row from public.reservations r where id = $1',
      [res!.reservation_id],
    )
    expect(dump.row).not.toContain(res!.purchase_token)
  })

  it('keeps inventory totals reconciled with reservation records', async () => {
    await restockAndActivate(db, 3)
    const check = await one<{ units: string; held_units: string; live_reservations: string }>(
      db,
      `select (select count(*) from public.inventory_units) as units,
              (select count(*) from public.inventory_units where state = 'HELD') as held_units,
              (select count(*) from public.reservations
                where state in ('CREATING','HELD','CAPTURING','CLOSING')) as live_reservations`,
    )
    expect(Number(check.units)).toBe(3)
    expect(Number(check.held_units)).toBe(3)
    expect(Number(check.live_reservations)).toBe(3)
  })

  it('denies anonymous and authenticated roles any direct table access', async () => {
    // Positive control first. An absence-only assertion passes just as happily when the
    // query is wrong as when the system is right, so prove the query can see something
    // before trusting it to see nothing.
    const expectedReads = await rows<{ table_name: string }>(
      db,
      `select table_name from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'authenticated' and privilege_type = 'SELECT'`,
    )
    expect(expectedReads.length).toBeGreaterThan(5)

    const leaks = await rows<{ table_name: string; grantee: string; privilege_type: string }>(
      db,
      `select table_name, grantee, privilege_type
         from information_schema.role_table_grants
        where table_schema = 'public'
          and grantee in ('anon', 'authenticated')
          and not (grantee = 'authenticated' and privilege_type = 'SELECT')`,
    )
    expect(leaks).toEqual([])

    const anonGrants = await rows(
      db,
      `select table_name from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'anon'`,
    )
    expect(anonGrants).toEqual([])
  })

  it('leaves row level security enabled on every table', async () => {
    const all = await rows<{ tablename: string }>(
      db,
      `select tablename from pg_tables where schemaname = 'public'`,
    )
    expect(all.length).toBeGreaterThan(10) // positive control: the query sees the schema

    const unprotected = await rows<{ tablename: string }>(
      db,
      `select tablename from pg_tables
        where schemaname = 'public' and rowsecurity = false`,
    )
    expect(unprotected).toEqual([])
  })

  it('shows an authenticated non-administrator nothing at all', async () => {
    // RLS being *enabled* is not the same as the policies being *right*. Impersonate a
    // signed-in user who is not in admin_users and confirm every table reads empty.
    await restockAndActivate(db, 1)
    const intruder = '00000000-0000-4000-8000-00000000beef'

    for (const table of ['reservations', 'notifications', 'payments', 'customers', 'audit_logs']) {
      await db.query('begin')
      await db.query(`set local role authenticated`)
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: intruder, role: 'authenticated' }),
      ])
      const visible = await rows(db, `select * from public.${table}`)
      await db.query('rollback')
      expect({ table, rows: visible.length }).toEqual({ table, rows: 0 })
    }

    // Positive control: the administrator does see the same rows.
    await db.query('begin')
    await db.query(`set local role authenticated`)
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: '00000000-0000-4000-8000-0000000000ad', role: 'authenticated' }),
    ])
    const asAdmin = await rows(db, 'select * from public.reservations')
    await db.query('rollback')
    expect(asAdmin.length).toBe(1)
  })

  it('leaves anonymous callers with no executable function at all', async () => {
    const executable = await rows<{ routine_name: string }>(
      db,
      `select routine_name from information_schema.role_routine_grants
        where routine_schema = 'public' and grantee = 'anon' and privilege_type = 'EXECUTE'
        order by routine_name`,
    )
    expect(executable).toEqual([])
  })

  it('exposes only the RLS predicate to authenticated callers', async () => {
    const executable = await rows<{ routine_name: string }>(
      db,
      `select routine_name from information_schema.role_routine_grants
        where routine_schema = 'public' and grantee = 'authenticated' and privilege_type = 'EXECUTE'
        order by routine_name`,
    )
    // is_admin backs the RLS policies; server_now returns now() and nothing else, and
    // exists so dashboard countdowns are anchored to the database rather than the browser.
    // Any OTHER function appearing here is a privilege-surface change and must be reviewed.
    expect(executable.map((r) => r.routine_name)).toEqual(['is_admin', 'server_now'])
  })

  it('pins every SECURITY DEFINER function to an empty search_path', async () => {
    const unsafe = await rows<{ proname: string }>(
      db,
      `select p.proname
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.prosecdef
          and not coalesce(p.proconfig, '{}') @> array['search_path=""']
        order by p.proname`,
    )
    expect(unsafe).toEqual([])
  })
})

/**
 * A guard against a mistake made three times during this build (AI-2, AI-4, and once more
 * in the worker migration): schema-qualifying a construct that is SQL *grammar*, not a
 * function. PL/pgSQL does not validate function bodies at creation, so these only fail
 * when the code path finally runs -- which, for recovery paths, is the worst possible time.
 */
describe('migration hygiene', () => {
  const SQL_GRAMMAR_NOT_FUNCTIONS = [
    'least',
    'greatest',
    'coalesce',
    'nullif',
    'extract',
    'overlay',
    'position',
    'substring',
    'trim',
    'cast',
  ]

  it('never schema-qualifies a SQL grammar construct as if it were a function', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const offenders: string[] = []

    for (const file of readdirSync('supabase/migrations')) {
      const sql = readFileSync(`supabase/migrations/${file}`, 'utf8')
      for (const [index, line] of sql.split('\n').entries()) {
        for (const keyword of SQL_GRAMMAR_NOT_FUNCTIONS) {
          if (new RegExp(`pg_catalog\\.${keyword}\\s*\\(`, 'i').test(line)) {
            offenders.push(`${file}:${index + 1} pg_catalog.${keyword}(`)
          }
        }
      }
    }

    expect(offenders).toEqual([])
  })
})
