function required(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`${name} is not set. Copy .env.example to .env.local and fill it in.`)
  }
  return value
}

export const SUPABASE_URL = required('VITE_SUPABASE_URL', import.meta.env.VITE_SUPABASE_URL)
export const SUPABASE_ANON_KEY = required('VITE_SUPABASE_ANON_KEY', import.meta.env.VITE_SUPABASE_ANON_KEY)

/**
 * Publishable key only. A secret key in a browser bundle would be a credential leak, so
 * anything that is not a test publishable key is refused at startup rather than at
 * payment time.
 */
export function stripePublishableKey(): string {
  const key = required('VITE_STRIPE_PUBLISHABLE_KEY', import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY)
  if (!key.startsWith('pk_test_')) {
    throw new Error('VITE_STRIPE_PUBLISHABLE_KEY must be a test-mode publishable key (pk_test_).')
  }
  return key
}
