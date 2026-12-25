import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Db } from './types.ts'

/**
 * The production Db implementation: Supabase RPC under the service role.
 *
 * The service role bypasses RLS by design, which is why it exists only here, inside Edge
 * Functions, and never reaches a browser bundle.
 */
export function createServiceDb(url: string, serviceRoleKey: string): Db & { client: SupabaseClient } {
  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  async function invoke(fn: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const { data, error } = await client.rpc(fn, args)
    if (error) throw new Error(`rpc ${fn} failed: ${error.message}`)
    return data
  }

  return {
    client,
    async call<T>(fn: string, args: Record<string, unknown> = {}): Promise<T[]> {
      const data = await invoke(fn, args)
      if (data === null || data === undefined) return []
      return (Array.isArray(data) ? data : [data]) as T[]
    },
    async scalar<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
      return (await invoke(fn, args)) as T
    },
  }
}
