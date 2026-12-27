import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKBUDDY_REDIRECT_URI,
  WORKBUDDY_PROVIDERS,
  buildWorkBuddyAuthorizeUrl,
  getWorkBuddyProvider,
  isWorkBuddyProvider,
  validateWorkBuddyRedirectUri,
  workBuddyExpiresAt
} from '../src/core/workbuddy'

describe('WorkBuddy OAuth core', () => {
  it('recognizes the two supported providers', () => {
    expect(isWorkBuddyProvider('workbuddy')).toBe(true)
    expect(isWorkBuddyProvider('workbuddy-code')).toBe(true)
    expect(isWorkBuddyProvider('workbuddy-enterprise')).toBe(false)
    expect(getWorkBuddyProvider('workbuddy')?.scope).toBe('user.profile.readable')
    expect(getWorkBuddyProvider('workbuddy-code')?.scope).toBe('openid')
    expect(getWorkBuddyProvider('unknown')).toBeNull()
  })

  it('accepts only fixed-port loopback callback URLs', () => {
    expect(validateWorkBuddyRedirectUri(DEFAULT_WORKBUDDY_REDIRECT_URI).ok).toBe(true)
    expect(validateWorkBuddyRedirectUri('http://localhost:3000/callback').ok).toBe(true)
    expect(validateWorkBuddyRedirectUri('http://[::1]:3000/callback').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('https://example.com/callback').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('http://127.0.0.1/callback').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('http://127.0.0.1:80/callback').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('http://user:pass@127.0.0.1:53682/callback').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('http://127.0.0.1:53682/callback#frag').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('http://127.0.0.1:53682/').ok).toBe(false)
  })

  it('normalizes accepted callback URLs and rejects malformed input', () => {
    expect(validateWorkBuddyRedirectUri(' http://LOCALHOST:53682/callback ').ok).toBe(true)
    expect(validateWorkBuddyRedirectUri('not a url').ok).toBe(false)
    expect(validateWorkBuddyRedirectUri('').ok).toBe(false)
  })

  it('builds an authorization URL with state and provider scope', () => {
    const open = new URL(buildWorkBuddyAuthorizeUrl(WORKBUDDY_PROVIDERS.workbuddy, {
      clientId: 'client-1',
      redirectUri: DEFAULT_WORKBUDDY_REDIRECT_URI,
      state: 'state-1'
    }))
    expect(open.origin).toBe('https://www.workbuddy.cn')
    expect(open.pathname).toBe('/openapi/v2/authorize')
    expect(open.searchParams.get('response_type')).toBe('code')
    expect(open.searchParams.get('client_id')).toBe('client-1')
    expect(open.searchParams.get('redirect_uri')).toBe(DEFAULT_WORKBUDDY_REDIRECT_URI)
    expect(open.searchParams.get('scope')).toBe('user.profile.readable')
    expect(open.searchParams.get('state')).toBe('state-1')

    const code = new URL(buildWorkBuddyAuthorizeUrl(WORKBUDDY_PROVIDERS['workbuddy-code'], {
      clientId: 'client-2',
      redirectUri: 'http://localhost:3000/callback',
      state: 'state-2'
    }))
    expect(code.origin).toBe('https://tencent.sso.copilot.tencent.com')
    expect(code.searchParams.get('scope')).toBe('openid')
    expect(code.searchParams.get('state')).toBe('state-2')
  })

  it('computes expiry from expires_in without trusting a fixed lifetime', () => {
    const now = Date.parse('2026-12-26T00:00:00.000Z')
    expect(workBuddyExpiresAt(3600, now)).toBe('2026-12-26T01:00:00.000Z')
    expect(workBuddyExpiresAt('60', now)).toBe('2026-12-26T00:01:00.000Z')
    expect(workBuddyExpiresAt(undefined, now)).toBeUndefined()
    expect(workBuddyExpiresAt(0, now)).toBeUndefined()
    expect(workBuddyExpiresAt('bad', now)).toBeUndefined()
  })
})
