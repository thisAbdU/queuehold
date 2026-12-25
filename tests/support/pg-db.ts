import type { Client } from 'pg'
import type { Db } from '../../supabase/functions/_shared/types.ts'

/**
 * The Db interface over a raw `pg` connection.
 *
 * Uses PostgreSQL named-argument notation (`p_foo => $1`) so the call sites are literally
 * identical to the supabase-js ones in production. The orchestration code under test is
 * the orchestration code that ships; only the transport differs.
 */
export function createPgDb(client: Client): Db {
  function build(fn: string, args: Record<string, unknown>, wrap: (call: string) => string) {
    const keys = Object.keys(args)
    const call = `public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`
    return { sql: wrap(call), values: keys.map((k) => args[k]) }
  }

  return {
    async call<T>(fn: string, args: Record<string, unknown> = {}): Promise<T[]> {
      const { sql, values } = build(fn, args, (c) => `select * from ${c}`)
      const result = await client.query(sql, values)
      return result.rows as T[]
    },
    async scalar<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
      const { sql, values } = build(fn, args, (c) => `select ${c} as value`)
      const result = await client.query(sql, values)
      return (result.rows[0] as { value: T }).value
    },
  }
}
