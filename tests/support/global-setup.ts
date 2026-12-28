import { Client } from 'pg'

/**
 * Stop the scheduled worker before any test runs.
 *
 * `supabase db reset` replays the migration that schedules `queuehold-worker` on pg_cron,
 * so a local stack fires a real worker pass every minute against the same database the
 * tests use. When the Edge Functions runtime is up, those passes execute: they claim due
 * expirations, run recovery, and — the one that actually bites — reallocate available
 * inventory. A jacket released by a refund mid-test is offered to the next person in line
 * by a process the test knows nothing about, and assertions about that order see rows
 * nobody in the test created.
 *
 * This is a real hazard rather than a hypothetical one: README step 5 tells you to put the
 * worker URL and secret in Vault for local development, and once you have, the scheduled
 * pass starts actually reaching the worker.
 *
 * It is NOT the cause of the intermittent refund-suite failure recorded in
 * docs/TEST-RESULTS.md. That theory was tested and ruled out — on this machine the Vault
 * secrets were never set, so every scheduled run failed before reaching the worker
 * (`cron.job_run_details` shows `failed`, `net._http_response` is empty), and sampling
 * `pg_stat_activity` through a full run showed nothing writing except the tests themselves.
 * The cause of that intermittency is still unknown.
 *
 * The schedule is a production concern. Tests drive the worker explicitly through
 * `runWorker`, which is what the worker tests do, so nothing is lost by unscheduling it
 * here — and the alternative, tests that race a background scheduler, is not a test.
 */
export default async function globalSetup(): Promise<void> {
  const client = new Client({
    connectionString:
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
  })
  await client.connect()
  try {
    await client.query(`
      do $$
      begin
        perform cron.unschedule('queuehold-worker');
      exception when others then
        null;  -- not scheduled, or pg_cron absent: nothing to stop
      end $$;
    `)
  } finally {
    await client.end()
  }
}
