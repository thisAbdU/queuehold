import { useState, type FormEvent } from 'react'
import { Alert, Button, Spinner } from '../components/ui'
import { supabase } from '../lib/supabase'

export function LoginPage() {
  const [email, setEmail] = useState('admin@queuehold.test')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    const { error: authError } = await supabase.auth.signInWithPassword({ email, password })
    if (authError) setError(authError.message)
    setBusy(false)
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6">
          <h1 className="text-lg font-semibold tracking-tight text-ink-900">QueueHold</h1>
          <p className="mt-1 text-[13px] text-ink-500">Inventory reservations · administrator access</p>
        </div>

        <form onSubmit={submit} className="space-y-3 border border-ink-200 bg-white p-5">
          <div>
            <label htmlFor="email" className="label block">
              Email
            </label>
            <input
              id="email"
              type="email"
              required
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full border border-ink-300 px-2.5 py-1.5 text-[13px] text-ink-900 placeholder:text-ink-400"
            />
          </div>
          <div>
            <label htmlFor="password" className="label block">
              Password
            </label>
            <input
              id="password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full border border-ink-300 px-2.5 py-1.5 text-[13px] text-ink-900"
            />
          </div>

          {error && <Alert tone="bad">{error}</Alert>}

          <Button type="submit" disabled={busy} className="w-full">
            {busy ? <Spinner label="Signing in" /> : 'Sign in'}
          </Button>
        </form>

        <p className="mt-4 text-[12px] leading-relaxed text-ink-400">
          Local demonstration database only. Credentials are in <code>supabase/seed.sql</code> and
          have no meaning outside this machine.
        </p>
      </div>
    </main>
  )
}
