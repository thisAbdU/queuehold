import { callerKey, validToken } from '../../supabase/functions/_shared/http.ts'

/**
 * REV-1 was found by hand -- 140 requests with 140 forged headers -- and then fixed
 * without leaving anything behind that would catch it coming back. These are the
 * assertions that make the bypass a test failure rather than a second manual probe.
 */
const withHeaders = (headers: Record<string, string>) =>
  new Request('https://example.test/checkout', { headers })

describe('callerKey — the rate limiter cannot be handed its own key', () => {
  it('ignores a forged X-Forwarded-For prefix', () => {
    // The attack: a different leading entry per request, one bucket each.
    const a = callerKey(withHeaders({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }))
    const b = callerKey(withHeaders({ 'x-forwarded-for': '2.2.2.2, 203.0.113.9' }))
    expect(a).toBe('203.0.113.9')
    expect(a).toBe(b)
  })

  it('prefers the edge-assigned client address over any forwarded hop', () => {
    // cf-connecting-ip is overwritten by the edge, so it is both unforgeable and
    // per-client. The last forwarded hop names a proxy, which would put every caller
    // behind that proxy into a single shared bucket.
    const key = callerKey(
      withHeaders({ 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '9.9.9.9, 203.0.113.9' }),
    )
    expect(key).toBe('198.51.100.7')
  })

  it('gives two different clients behind the same proxy different buckets', () => {
    const one = callerKey(withHeaders({ 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.9' }))
    const two = callerKey(withHeaders({ 'cf-connecting-ip': '198.51.100.8', 'x-forwarded-for': '203.0.113.9' }))
    expect(one).not.toBe(two)
  })

  it('falls back to a single bucket rather than no limit at all', () => {
    expect(callerKey(withHeaders({}))).toBe('unknown')
    expect(callerKey(withHeaders({ 'x-forwarded-for': ' , ' }))).toBe('unknown')
  })
})

describe('validToken — input validation at the trust boundary', () => {
  it('accepts exactly 32 bytes of lowercase hex', () => {
    expect(validToken('a'.repeat(64))).toBe('a'.repeat(64))
  })

  it('rejects everything else', () => {
    for (const bad of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${'a'.repeat(63)}g`, '', null, 42, {}]) {
      expect(validToken(bad)).toBeNull()
    }
  })
})
