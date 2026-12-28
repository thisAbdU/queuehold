import { AdminApp } from './admin/AdminApp'
import { CheckoutPage } from './checkout/CheckoutPage'
import { JoinPage } from './join/JoinPage'

/**
 * Three routes. A router dependency would still be several times the size of this.
 */
export function App() {
  const path = window.location.pathname
  if (path.startsWith('/r/')) {
    return <CheckoutPage token={decodeURIComponent(path.slice(3))} />
  }
  if (path === '/join') {
    return <JoinPage />
  }
  return <AdminApp />
}
