import { AdminApp } from './admin/AdminApp'
import { CheckoutPage } from './checkout/CheckoutPage'

/**
 * Two routes. A router dependency would be five times the size of this function.
 */
export function App() {
  const path = window.location.pathname
  if (path.startsWith('/r/')) {
    return <CheckoutPage token={decodeURIComponent(path.slice(3))} />
  }
  return <AdminApp />
}
