import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { Spinner } from '../components/ui'
import { supabase } from '../lib/supabase'
import { Dashboard } from './Dashboard'
import { LoginPage } from './LoginPage'

export function AdminApp() {
  const [session, setSession] = useState<Session | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      setChecking(false)
    })
    const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => setSession(next))
    return () => listener.subscription.unsubscribe()
  }, [])

  if (checking) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <Spinner label="Checking session" />
      </main>
    )
  }

  return session ? <Dashboard session={session} /> : <LoginPage />
}
