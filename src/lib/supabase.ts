import { createClient } from '@supabase/supabase-js'
import { SUPABASE_ANON_KEY, SUPABASE_URL } from './env'

/**
 * The browser's client. It holds the publishable key and an administrator's session, and
 * can therefore read exactly what the RLS policies allow an administrator to read, and
 * nothing else. Anonymous visitors get nothing at all from this client -- the purchase
 * page talks to Edge Functions instead.
 */
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
})

export const functionsUrl = `${SUPABASE_URL}/functions/v1`
