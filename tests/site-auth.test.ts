import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => {
  const state = { available: true, failEncrypt: false }
  const storage = {
    isEncryptionAvailable: () => state.available,
    encryptString: (plainText: string) => {
      if (state.failEncrypt) throw new Error('encrypt failed')
      return Buffer.from(`ENC:${plainText}`, 'utf8')
    },
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('decrypt failed')
      return text.slice(4)
    }
  }
  return { state, storage }
})

vi.mock('electron', () => ({ safeStorage: electronMock.storage }))

import { fetchWebPage } from '../src/core/importers/index.js'
import { ImportError } from '../src/core/importers/types.js'
import {
  SiteAuthValidationError,
  buildCookieHeader,
  createSiteAccount,
  findBestSiteAccount,
  hostPatternFromUrl,
  isSameSiteHost,
  normalizeCookieHeader,
  normalizeSiteHost,
  normalizeUserAgent,
  sanitizeRequestHeaders,
  siteAccountAuth,
  siteHostMatches,
  toPublicSiteAccount,
  type SiteAccount
} from '../src/core/site-auth.js'
import { SiteAccountStore } from '../src/main/site-auth.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixia-site-auth-'))
  tempDirs.push(dir)
  return dir
}

function makeAccount(id: string, host: string, updatedAt: string): SiteAccount {
  return {
    id,
    name: id,
    host,
    cookie: 'z_c0=secret-value',
    createdAt: updatedAt,
    updatedAt
  }
}

function validationError(run: () => unknown): SiteAuthValidationError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(SiteAuthValidationError)
    return error as SiteAuthValidationError
  }
  throw new Error('Expected SiteAuthValidationError, but the call resolved')
}

afterEach(() => {
  vi.unstubAllGlobals()
  electronMock.state.available = true
  electronMock.state.failEncrypt = false
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

beforeEach(() => {
  electronMock.state.available = true
  electronMock.state.failEncrypt = false
})

// ---------------------------------------------------------------------------
// Core: host / cookie / header validation and matching
// ---------------------------------------------------------------------------

describe('normalizeSiteHost', () => {
  it('normalizes hosts, URLs, ports, trailing dots and wildcards', () => {
    expect(normalizeSiteHost('www.zhihu.com')).toBe('www.zhihu.com')
    expect(normalizeSiteHost('  WWW.Zhihu.COM  ')).toBe('www.zhihu.com')
    expect(normalizeSiteHost('https://www.zhihu.com/question/1?x=1')).toBe('www.zhihu.com')
    expect(normalizeSiteHost('zhihu.com/path/')).toBe('zhihu.com')
    expect(normalizeSiteHost('zhihu.com:443')).toBe('zhihu.com')
    expect(normalizeSiteHost('zhihu.com.')).toBe('zhihu.com')
    expect(normalizeSiteHost('*.Zhihu.COM')).toBe('*.zhihu.com')
    expect(normalizeSiteHost('[::1]')).toBe('::1')
    expect(normalizeSiteHost('[::1]:8080')).toBe('::1')
    expect(normalizeSiteHost('127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeSiteHost('http://例子.测试/')).toBe(new URL('http://例子.测试/').hostname)
  })

  it('rejects empty, malformed, unsafe and public-suffix wildcard hosts', () => {
    const invalid = [
      '',
      '   ',
      '*',
      '*.',
      '*.com',
      '*.127.0.0.1',
      'exa mple.com',
      'evil@zhihu.com',
      'zhihu..com',
      'https://',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'javascript:alert(1)',
      'a'.repeat(260) + '.com'
    ]
    for (const host of invalid) {
      expect(() => normalizeSiteHost(host), `should reject ${JSON.stringify(host)}`).toThrow(
        SiteAuthValidationError
      )
    }
  })
})

describe('normalizeCookieHeader', () => {
  it('canonicalises cookie pairs and strips a Cookie: prefix', () => {
    expect(normalizeCookieHeader(' z_c0=abc; d_c0=def ')).toBe('z_c0=abc; d_c0=def')
    expect(normalizeCookieHeader('Cookie: a=1;b=2')).toBe('a=1; b=2')
    expect(normalizeCookieHeader('token=abc==; pref="a b"; x=1')).toBe('token=abc==; pref="a b"; x=1')
    expect(normalizeCookieHeader('a=1;; b=2;')).toBe('a=1; b=2')
  })

  it('rejects invalid cookie syntax and header injection without echoing the secret', () => {
    const secret = 'topsecretcookievalue'
    expect(() => normalizeCookieHeader('')).toThrow(SiteAuthValidationError)
    expect(() => normalizeCookieHeader('abc')).toThrow(SiteAuthValidationError)
    expect(() => normalizeCookieHeader('=value')).toThrow(SiteAuthValidationError)
    expect(() => normalizeCookieHeader('bad name=1')).toThrow(SiteAuthValidationError)
    expect(() => normalizeCookieHeader('a=1; b')).toThrow(SiteAuthValidationError)
    for (const raw of [`a=${secret}\r\nX-Injected: 1`, `a=1\nb=${secret}`, `a=1; b=${secret}\u0000`]) {
      let captured: unknown
      try {
        normalizeCookieHeader(raw)
      } catch (error) {
        captured = error
      }
      expect(captured).toBeInstanceOf(SiteAuthValidationError)
      expect((captured as Error).message).not.toContain(secret)
    }
    expect(() => normalizeCookieHeader(`a=${'x'.repeat(17_000)}`)).toThrow(SiteAuthValidationError)
  })
})

describe('user agent and safe headers', () => {
  it('normalizes a user agent and clears empty values', () => {
    expect(normalizeUserAgent('  Mozilla/5.0 Test  ')).toBe('Mozilla/5.0 Test')
    expect(normalizeUserAgent('')).toBeUndefined()
    expect(normalizeUserAgent(undefined)).toBeUndefined()
    expect(() => normalizeUserAgent('Bad\r\nUA')).toThrow(SiteAuthValidationError)
    expect(() => normalizeUserAgent('坏')).toThrow(SiteAuthValidationError)
  })

  it('keeps only allowlisted headers, lower-cased and trimmed', () => {
    expect(
      sanitizeRequestHeaders({
        'Accept-Language': ' zh-CN ',
        Accept: 'text/html',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: 'evil=1',
        Authorization: 'Bearer x',
        Host: 'evil.example',
        'X-Not-Allowed': '1',
        'Accept-Encoding': 'gzip',
        Referer: 'https://www.zhihu.com/'
      })
    ).toEqual({
      accept: 'text/html',
      'accept-language': 'zh-CN',
      'x-requested-with': 'XMLHttpRequest',
      referer: 'https://www.zhihu.com/'
    })
  })

  it('drops malformed values by default and throws in strict mode', () => {
    expect(
      sanitizeRequestHeaders({
        Accept: '',
        'Accept-Language': 'a\r\nb',
        Referer: 'x'.repeat(3000)
      })
    ).toEqual({})

    const secret = 'Bearer super-secret-token'
    const unsafe = validationError(() =>
      sanitizeRequestHeaders({ Authorization: secret }, { strict: true })
    )
    expect(unsafe.code).toBe('UNSAFE_HEADER')
    expect(unsafe.message).not.toContain('super-secret-token')

    const injected = validationError(() =>
      sanitizeRequestHeaders({ 'Accept-Language': `zh-CN${secret}\r\nX: 1` }, { strict: true })
    )
    expect(injected.code).toBe('INVALID_HEADER')
    expect(injected.message).not.toContain(secret)

    const nonString = validationError(() =>
      sanitizeRequestHeaders({ accept: 42 }, { strict: true })
    )
    expect(nonString.code).toBe('INVALID_HEADER')
  })
})

describe('host matching', () => {
  it('matches exact hosts and wildcards (apex + subdomains only)', () => {
    expect(siteHostMatches('www.zhihu.com', 'WWW.zhihu.com')).toBe(true)
    expect(siteHostMatches('www.zhihu.com', 'www.zhihu.com.')).toBe(true)
    expect(siteHostMatches('www.zhihu.com', 'zhihu.com')).toBe(false)

    expect(siteHostMatches('*.zhihu.com', 'zhihu.com')).toBe(true)
    expect(siteHostMatches('*.zhihu.com', 'www.zhihu.com')).toBe(true)
    expect(siteHostMatches('*.zhihu.com', 'a.b.zhihu.com')).toBe(true)

    expect(siteHostMatches('*.zhihu.com', 'evilzhihu.com')).toBe(false)
    expect(siteHostMatches('*.zhihu.com', 'notzhihu.com')).toBe(false)
    expect(siteHostMatches('*.zhihu.com', 'zhihu.com.evil.example')).toBe(false)
    expect(siteHostMatches('*.zhihu.com', 'www.zhihu.com.evil.example')).toBe(false)
    expect(siteHostMatches('bad*host', 'www.zhihu.com')).toBe(false)
  })

  it('groups sites by approximate registrable domain', () => {
    expect(isSameSiteHost('zhihu.com', 'www.zhihu.com')).toBe(true)
    expect(isSameSiteHost('www.zhihu.com', 'zhuanlan.zhihu.com')).toBe(true)
    expect(isSameSiteHost('www.zhihu.com', 'evil.example')).toBe(false)
    expect(isSameSiteHost('www.zhihu.com', 'zhihu.com.evil.example')).toBe(false)
    expect(isSameSiteHost('a.example.com.cn', 'b.example.com.cn')).toBe(true)
    expect(isSameSiteHost('a.co.uk', 'b.co.uk')).toBe(false)
    expect(isSameSiteHost('127.0.0.1', '127.0.0.1')).toBe(true)
    expect(isSameSiteHost('127.0.0.1', '10.0.0.1')).toBe(false)
  })

  it('derives host patterns from URLs', () => {
    expect(hostPatternFromUrl('https://www.zhihu.com/question/1')).toBe('*.zhihu.com')
    expect(hostPatternFromUrl('https://www.zhihu.com/question/1', { wildcard: false })).toBe(
      'www.zhihu.com'
    )
    expect(hostPatternFromUrl('https://example.com.cn/a')).toBe('*.example.com.cn')
    expect(hostPatternFromUrl('https://localhost:3000/')).toBe('localhost')
    expect(hostPatternFromUrl('http://127.0.0.1:8080/')).toBe('127.0.0.1')
    expect(() => hostPatternFromUrl('not a url')).toThrow(SiteAuthValidationError)
    expect(() => hostPatternFromUrl('ftp://example.com/')).toThrow(SiteAuthValidationError)
  })

  it('chooses the most specific account: exact > deeper wildcard > newer tie', () => {
    const exact = makeAccount('exact', 'www.zhihu.com', '2026-01-01T00:00:00.000Z')
    const deep = makeAccount('deep', '*.www.zhihu.com', '2026-02-01T00:00:00.000Z')
    const wild = makeAccount('wild', '*.zhihu.com', '2026-03-01T00:00:00.000Z')
    const accounts = [wild, deep, exact]

    expect(findBestSiteAccount(accounts, 'https://www.zhihu.com/question/1')?.id).toBe('exact')
    expect(findBestSiteAccount(accounts, 'https://zhuanlan.zhihu.com/p/1')?.id).toBe('wild')
    expect(findBestSiteAccount(accounts, 'https://a.www.zhihu.com/p/1')?.id).toBe('deep')
    expect(findBestSiteAccount([wild, deep], 'https://a.www.zhihu.com/p/1')?.id).toBe('deep')
    expect(findBestSiteAccount(accounts, 'https://evil.example/')).toBeUndefined()
    expect(findBestSiteAccount(accounts, 'not a url')).toBeUndefined()
    expect(findBestSiteAccount(accounts, 'ftp://www.zhihu.com/')).toBeUndefined()

    const newer = makeAccount('newer', '*.zhihu.com', '2026-06-01T00:00:00.000Z')
    const older = makeAccount('older', '*.zhihu.com', '2026-01-01T00:00:00.000Z')
    expect(findBestSiteAccount([older, newer], 'https://www.zhihu.com/')?.id).toBe('newer')
    expect(findBestSiteAccount([newer, older], 'https://www.zhihu.com/')?.id).toBe('newer')
    expect(findBestSiteAccount([makeAccount('bad', 'bad*host', '2026-01-01T00:00:00.000Z')], 'https://www.zhihu.com/')).toBeUndefined()
  })
})

describe('public view and cookie-building helpers', () => {
  it('omits the cookie from the public view and the derived auth helper keeps it', () => {
    const account = createSiteAccount({
      name: '  知乎   主账号 ',
      host: 'https://www.zhihu.com/',
      cookie: 'z_c0=SECRET_COOKIE_VALUE; d_c0=other',
      userAgent: 'MyUA/1.0',
      headers: { 'Accept-Language': 'zh-CN', accept: 'text/html' }
    })
    expect(account.name).toBe('知乎 主账号')
    expect(account.host).toBe('www.zhihu.com')
    expect(account.headers).toEqual({ accept: 'text/html', 'accept-language': 'zh-CN' })

    const publicView = toPublicSiteAccount(account)
    expect(publicView).not.toHaveProperty('cookie')
    expect(publicView.hasCookie).toBe(true)
    expect(publicView.cookieCount).toBe(2)
    expect(JSON.stringify(publicView)).not.toContain('SECRET_COOKIE_VALUE')
    expect(JSON.stringify(publicView)).not.toContain('z_c0')

    const auth = siteAccountAuth(account)
    expect(auth.cookie).toBe('z_c0=SECRET_COOKIE_VALUE; d_c0=other')
    expect(auth.userAgent).toBe('MyUA/1.0')
    expect(auth.headers).toEqual({ accept: 'text/html', 'accept-language': 'zh-CN' })
  })

  it('builds a cookie header from login-window cookie records', () => {
    expect(
      buildCookieHeader([
        { name: 'z_c0', value: 'abc' },
        { name: 'd_c0', value: 'def==' }
      ])
    ).toBe('z_c0=abc; d_c0=def==')
    const secret = 'do-not-echo-this'
    const error = validationError(() =>
      buildCookieHeader([{ name: 'bad name', value: secret }])
    )
    expect(error.code).toBe('INVALID_COOKIE')
    expect(error.message).not.toContain(secret)
    expect(() => buildCookieHeader(null as never)).toThrow(SiteAuthValidationError)
  })
})

// ---------------------------------------------------------------------------
// Main store
// ---------------------------------------------------------------------------

describe('SiteAccountStore', () => {
  it('encrypts accounts at rest and round-trips all fields', () => {
    const dir = makeTempDir()
    const store = new SiteAccountStore(dir)
    const result = store.upsert({
      name: '知乎',
      host: '*.zhihu.com',
      cookie: 'z_c0=SECRET_COOKIE_VALUE; d_c0=other',
      userAgent: 'Mozilla/5.0 Test',
      headers: { 'Accept-Language': 'zh-CN', Accept: 'text/html' }
    })

    expect(result.persisted).toBe(true)
    expect(result.account).toMatchObject({
      name: '知乎',
      host: '*.zhihu.com',
      hasCookie: true,
      cookieCount: 2
    })
    expect(result.account).not.toHaveProperty('cookie')
    expect(result.account.headers).toEqual({ accept: 'text/html', 'accept-language': 'zh-CN' })

    const raw = readFileSync(join(dir, 'site-accounts.json'), 'utf8')
    expect(raw).not.toContain('SECRET_COOKIE_VALUE')
    expect(raw).not.toContain('z_c0')
    expect(raw).not.toContain('Mozilla/5.0 Test')
    const envelope = JSON.parse(raw) as { scheme: string; payload: string }
    expect(envelope.scheme).toBe('safeStorage')
    expect(Buffer.from(envelope.payload, 'base64').toString('utf8')).toContain('ENC:')

    const reloaded = new SiteAccountStore(dir)
    expect(reloaded.list()).toHaveLength(1)
    expect(reloaded.get(result.account.id)?.host).toBe('*.zhihu.com')

    const found = reloaded.findForUrl('https://www.zhihu.com/question/1')
    expect(found?.cookie).toBe('z_c0=SECRET_COOKIE_VALUE; d_c0=other')
    expect(found?.userAgent).toBe('Mozilla/5.0 Test')
    expect(found?.headers).toEqual({ accept: 'text/html', 'accept-language': 'zh-CN' })
    expect(reloaded.findForUrl('https://zhuanlan.zhihu.com/p/1')?.cookie).toBe(
      'z_c0=SECRET_COOKIE_VALUE; d_c0=other'
    )
    expect(reloaded.findForUrl('https://evil.example/')).toBeUndefined()
    expect(reloaded.getAuthForUrl('https://www.zhihu.com/')).toMatchObject({
      cookie: 'z_c0=SECRET_COOKIE_VALUE; d_c0=other',
      userAgent: 'Mozilla/5.0 Test'
    })
    expect(reloaded.getAuthForUrl('https://evil.example/')).toBeUndefined()
    expect(reloaded.getPublicForUrl('https://www.zhihu.com/')).not.toHaveProperty('cookie')
  })

  it('updates in place, preserves id/createdAt and merges omitted fields', () => {
    const dir = makeTempDir()
    let tick = 0
    const store = new SiteAccountStore(dir, {
      now: () => new Date(1_700_000_000_000 + tick++ * 1000).toISOString(),
      newId: () => 'sa_test_id'
    })

    const first = store.upsert({
      name: '知乎',
      host: '*.zhihu.com',
      cookie: 'z_c0=a',
      userAgent: 'UA1',
      headers: { accept: 'text/html' }
    })
    expect(first.account.id).toBe('sa_test_id')

    const second = store.upsert({ id: first.account.id, name: '知乎账号', cookie: 'z_c0=b' })
    expect(second.account.id).toBe(first.account.id)
    expect(second.account.createdAt).toBe(first.account.createdAt)
    expect(second.account.updatedAt).not.toBe(first.account.updatedAt)
    expect(second.account.name).toBe('知乎账号')
    expect(second.account.host).toBe('*.zhihu.com')
    expect(second.account.headers).toEqual({ accept: 'text/html' })

    const fresh = new SiteAccountStore(dir).findForUrl('https://www.zhihu.com/')
    expect(fresh?.cookie).toBe('z_c0=b')
    expect(fresh?.userAgent).toBe('UA1')
    expect(fresh?.name).toBe('知乎账号')

    // Updating without changing the cookie keeps the stored one.
    const unchanged = store.upsert({ id: first.account.id, host: 'www.zhihu.com' })
    expect(store.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=b')
    expect(unchanged.account.host).toBe('www.zhihu.com')

    // Empty userAgent clears it; empty headers object clears them.
    store.upsert({ id: first.account.id, userAgent: '', headers: {} })
    const cleared = new SiteAccountStore(dir).findForUrl('https://www.zhihu.com/')
    expect(cleared?.userAgent).toBeUndefined()
    expect(cleared?.headers).toBeUndefined()

    // Updating a missing id creates an account with that id.
    const created = store.upsert({
      id: 'sa_custom',
      name: '自定义',
      host: 'example.com',
      cookie: 'a=1'
    })
    expect(created.account.id).toBe('sa_custom')
    expect(store.list()).toHaveLength(2)
  })

  it('rejects new accounts without cookie, duplicate hosts and unsafe headers without leaking secrets', () => {
    const dir = makeTempDir()
    const store = new SiteAccountStore(dir)

    const noCookie = validationError(() =>
      store.upsert({ name: '知乎', host: '*.zhihu.com' })
    )
    expect(noCookie.code).toBe('INVALID_COOKIE')

    const secret = 'super-secret-token-value'
    const unsafe = validationError(() =>
      store.upsert({
        name: '知乎',
        host: '*.zhihu.com',
        cookie: 'z_c0=ok',
        headers: { Authorization: `Bearer ${secret}` }
      })
    )
    expect(unsafe.code).toBe('UNSAFE_HEADER')
    expect(unsafe.message).not.toContain(secret)
    expect(store.list()).toEqual([])

    const cookieError = validationError(() =>
      store.upsert({
        name: '知乎',
        host: '*.zhihu.com',
        cookie: `z_c0=${secret}\r\nX-Injected: 1`
      })
    )
    expect(cookieError.code).toBe('INVALID_COOKIE')
    expect(cookieError.message).not.toContain(secret)
    expect(store.list()).toEqual([])

    store.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=ok' })
    const duplicate = validationError(() =>
      store.upsert({ name: '另一个', host: '*.zhihu.com', cookie: 'z_c0=ok2' })
    )
    expect(duplicate.code).toBe('INVALID_ACCOUNT')
    expect(duplicate.message).toContain('*.zhihu.com')
    expect(store.list()).toHaveLength(1)
    expect(store.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=ok')

    const plain = validationError(() => store.upsert(null as never))
    expect(plain.code).toBe('INVALID_ACCOUNT')
  })

  it('deletes accounts from memory and disk', () => {
    const dir = makeTempDir()
    const store = new SiteAccountStore(dir)
    const a = store.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=1' })
    const b = store.upsert({ name: 'B站', host: 'bilibili.com', cookie: 'SESSDATA=2' })
    expect(store.list()).toHaveLength(2)

    const removed = store.delete(a.account.id)
    expect(removed.ok).toBe(true)
    expect(store.list().map((account) => account.id)).toEqual([b.account.id])
    expect(store.findForUrl('https://www.zhihu.com/')).toBeUndefined()

    const reloaded = new SiteAccountStore(dir)
    expect(reloaded.list().map((account) => account.id)).toEqual([b.account.id])
    expect(reloaded.delete('does-not-exist').ok).toBe(false)
  })

  it('keeps an in-memory fallback when safeStorage is unavailable and leaves the encrypted file untouched', () => {
    const dir = makeTempDir()
    const file = join(dir, 'site-accounts.json')
    const online = new SiteAccountStore(dir)
    online.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=old' })
    const before = readFileSync(file, 'utf8')

    electronMock.state.available = false
    const offline = new SiteAccountStore(dir)
    expect(offline.list()).toEqual([])
    expect(offline.findForUrl('https://www.zhihu.com/')).toBeUndefined()
    const info = offline.getStorageInfo()
    expect(info.encryptionAvailable).toBe(false)
    expect(info.persistent).toBe(false)
    expect(info.message).toContain('内存')

    const added = offline.upsert({ name: 'B站', host: 'bilibili.com', cookie: 'SESSDATA=secret' })
    expect(added.persisted).toBe(false)
    expect(added.message).toContain('内存')
    expect(offline.findForUrl('https://bilibili.com/video/BV1')?.cookie).toBe('SESSDATA=secret')
    expect(offline.findForUrl('https://www.zhihu.com/')).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe(before)

    const removed = offline.delete(added.account.id)
    expect(removed.ok).toBe(true)
    expect(offline.list()).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(before)

    electronMock.state.available = true
    const back = new SiteAccountStore(dir)
    expect(back.list()).toHaveLength(1)
    expect(back.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=old')
  })

  it('falls back to memory when encryption throws and recovers on the next save', () => {
    const dir = makeTempDir()
    const file = join(dir, 'site-accounts.json')
    electronMock.state.failEncrypt = true
    const store = new SiteAccountStore(dir)

    const first = store.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=1' })
    expect(first.persisted).toBe(false)
    expect(first.message).toContain('内存')
    expect(existsSync(file)).toBe(false)
    expect(store.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=1')
    expect(store.getStorageInfo().persistent).toBe(false)
    expect(store.getStorageInfo().encryptionAvailable).toBe(true)

    electronMock.state.failEncrypt = false
    const second = store.upsert({ name: 'B站', host: 'bilibili.com', cookie: 'SESSDATA=2' })
    expect(second.persisted).toBe(true)
    expect(existsSync(file)).toBe(true)
    expect(store.getStorageInfo().persistent).toBe(true)

    const reloaded = new SiteAccountStore(dir)
    expect(reloaded.list()).toHaveLength(2)
    expect(reloaded.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=1')
    expect(reloaded.findForUrl('https://bilibili.com/')?.cookie).toBe('SESSDATA=2')
  })

  it('ignores an unreadable/corrupt encrypted file and rewrites it on the next save', () => {
    const dir = makeTempDir()
    const file = join(dir, 'site-accounts.json')
    writeFileSync(file, 'not-json', 'utf8')

    const store = new SiteAccountStore(dir)
    expect(store.list()).toEqual([])
    const info = store.getStorageInfo()
    expect(info.encryptionAvailable).toBe(true)
    expect(info.message).toContain('无法读取或解密')

    const saved = store.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=ok' })
    expect(saved.persisted).toBe(true)
    expect(store.getStorageInfo().message).not.toContain('无法读取或解密')
    const reloaded = new SiteAccountStore(dir)
    expect(reloaded.findForUrl('https://www.zhihu.com/')?.cookie).toBe('z_c0=ok')
  })

  it('sanitizes stored records on load (drops invalid hosts/cookies/headers and duplicates)', () => {
    const dir = makeTempDir()
    const payload = {
      version: 1,
      accounts: [
        {
          id: 'sa_ok',
          name: ' 知乎 ',
          host: 'https://www.zhihu.com/',
          cookie: 'z_c0=ok',
          headers: { authorization: 'Bearer dropped', 'Accept-Language': 'zh-CN' },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        },
        { id: 'sa_dup_host', name: '重复', host: 'www.zhihu.com', cookie: 'z_c0=dup' },
        { id: 'sa_bad_host', name: '坏', host: 'bad*host', cookie: 'z_c0=x' },
        { id: 'sa_bad_cookie', name: '坏', host: 'example.com', cookie: 'no-equals' },
        { name: '缺 id', host: 'example.org', cookie: 'a=1' }
      ]
    }
    const encrypted = Buffer.from(`ENC:${JSON.stringify(payload)}`, 'utf8')
    writeFileSync(
      join(dir, 'site-accounts.json'),
      JSON.stringify({ version: 1, scheme: 'safeStorage', payload: encrypted.toString('base64') }),
      'utf8'
    )

    const store = new SiteAccountStore(dir)
    const accounts = store.list()
    expect(accounts.map((account) => account.id)).toEqual(['sa_ok'])
    expect(accounts[0].name).toBe('知乎')
    expect(accounts[0].host).toBe('www.zhihu.com')
    expect(accounts[0].headers).toEqual({ 'accept-language': 'zh-CN' })
  })

  it('returns no match for invalid URLs and exposes storage info', () => {
    const dir = makeTempDir()
    const store = new SiteAccountStore(dir)
    store.upsert({ name: '知乎', host: '*.zhihu.com', cookie: 'z_c0=ok' })
    expect(store.findForUrl('not a url')).toBeUndefined()
    expect(store.findForUrl('file:///etc/passwd')).toBeUndefined()
    expect(store.findForUrl('https://evil.example/')).toBeUndefined()
    const info = store.getStorageInfo()
    expect(info.filePath).toBe(join(dir, 'site-accounts.json'))
    expect(info.accountCount).toBe(1)
    expect(info.persistent).toBe(true)
    expect(info.message).toContain('已使用系统安全存储加密保存')
  })
})

// ---------------------------------------------------------------------------
// fetchWebPage auth / redirect behaviour
// ---------------------------------------------------------------------------

const ARTICLE_HTML =
  '<!doctype html><html><head><title>测试文章</title></head><body><article><h1>测试文章</h1>' +
  '<p>这是一段足够长的正文内容，用于让读取器识别文章主体并返回可读文本。</p>' +
  '<p>第二段正文同样包含足够多的文字，确保解析结果不是空的占位内容。</p></article></body></html>'

function htmlResponse(status = 200, body = ARTICLE_HTML): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  })
}

function redirectResponse(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } })
}

interface FetchCall {
  url: string
  init: RequestInit
  headers: Headers
}

function stubFetch(handler: (call: FetchCall, index: number) => Response | Promise<Response>): {
  calls: FetchCall[]
  fn: ReturnType<typeof vi.fn>
} {
  const calls: FetchCall[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const call: FetchCall = { url, init: init ?? {}, headers }
    calls.push(call)
    return handler(call, calls.length - 1)
  })
  vi.stubGlobal('fetch', fn)
  return { calls, fn }
}

async function expectImportError(promise: Promise<unknown>, code: string): Promise<ImportError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError)
    const importError = error as ImportError
    expect(importError.code).toBe(code)
    return importError
  }
  throw new Error(`Expected ImportError(${code}), but the promise resolved`)
}

describe('fetchWebPage site-account auth', () => {
  it('sends cookie, user agent and allowlisted headers to the target site', async () => {
    const { calls } = stubFetch(() => htmlResponse())
    const result = await fetchWebPage('https://www.zhihu.com/question/1', {
      allowPrivate: true,
      cookie: 'z_c0=SECRET; d_c0=two',
      userAgent: 'Mozilla/5.0 (Zhixia Test)',
      headers: {
        'Accept-Language': 'zh-CN,zh;q=0.9',
        accept: 'text/html',
        authorization: 'Bearer should-not-be-sent',
        cookie: 'evil=1',
        host: 'evil.example'
      }
    })

    expect(result.kind).toBe('html')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://www.zhihu.com/question/1')
    expect(calls[0].init.method).toBe('GET')
    expect(calls[0].init.redirect).toBe('manual')
    expect(calls[0].headers.get('cookie')).toBe('z_c0=SECRET; d_c0=two')
    expect(calls[0].headers.get('user-agent')).toBe('Mozilla/5.0 (Zhixia Test)')
    expect(calls[0].headers.get('accept-language')).toBe('zh-CN,zh;q=0.9')
    expect(calls[0].headers.get('accept')).toBe('text/html')
    expect(calls[0].headers.get('authorization')).toBeNull()
    expect(calls[0].headers.get('host')).toBeNull()
  })

  it('keeps the default user agent and sends no cookie without an account', async () => {
    const { calls } = stubFetch(() => htmlResponse())
    const result = await fetchWebPage('https://www.zhihu.com/question/1', { allowPrivate: true })
    expect(result.kind).toBe('html')
    expect(calls[0].headers.get('cookie')).toBeNull()
    expect(calls[0].headers.get('user-agent')).toBe('ZhixiaImporter/0.1 (+https://zhixia.local)')
    expect(calls[0].headers.get('accept')).toContain('text/html')
  })

  it('strips cookie, custom user agent and extra headers on cross-site redirects', async () => {
    const { calls } = stubFetch((call, index) => {
      if (index === 0) return redirectResponse('https://evil.example/steal')
      return htmlResponse()
    })

    await fetchWebPage('https://www.zhihu.com/question/1', {
      allowPrivate: true,
      cookie: 'z_c0=SECRET',
      userAgent: 'CustomUA/1.0',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept-Language': 'zh-CN' }
    })

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe('https://www.zhihu.com/question/1')
    expect(calls[0].headers.get('cookie')).toBe('z_c0=SECRET')
    expect(calls[0].headers.get('x-requested-with')).toBe('XMLHttpRequest')
    expect(calls[0].headers.get('user-agent')).toBe('CustomUA/1.0')

    expect(calls[1].url).toBe('https://evil.example/steal')
    expect(calls[1].headers.get('cookie')).toBeNull()
    expect(calls[1].headers.get('x-requested-with')).toBeNull()
    expect(calls[1].headers.get('accept-language')).toBeNull()
    expect(calls[1].headers.get('authorization')).toBeNull()
    expect(calls[1].headers.get('user-agent')).toBe('ZhixiaImporter/0.1 (+https://zhixia.local)')
  })

  it('keeps auth on same-site redirects across subdomains', async () => {
    const { calls } = stubFetch((call, index) => {
      if (index === 0) return redirectResponse('https://www.zhihu.com/question/2')
      return htmlResponse()
    })

    await fetchWebPage('https://zhihu.com/question/1', {
      allowPrivate: true,
      cookie: 'z_c0=SECRET',
      userAgent: 'CustomUA/1.0',
      headers: { 'Accept-Language': 'zh-CN' }
    })

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.headers.get('cookie')).toBe('z_c0=SECRET')
      expect(call.headers.get('user-agent')).toBe('CustomUA/1.0')
      expect(call.headers.get('accept-language')).toBe('zh-CN')
    }
  })

  it('reports AUTH_REQUIRED on 401/403 without an account, with a login hint', async () => {
    for (const status of [401, 403]) {
      stubFetch(() =>
        new Response('<html>login</html>', {
          status,
          headers: { 'content-type': 'text/html' }
        })
      )
      const error = await expectImportError(
        fetchWebPage('https://www.zhihu.com/question/1', { allowPrivate: true }),
        'AUTH_REQUIRED'
      )
      expect(error.message).toContain(String(status))
      expect(error.message).toContain('www.zhihu.com')
      expect(error.message).toContain('登录')
      expect(error.message).toContain('站点账号')
      expect(error.message).not.toContain('z_c0')
    }
  })

  it('reports AUTH_REQUIRED when a cross-site redirect target demands login', async () => {
    const { calls } = stubFetch((call, index) => {
      if (index === 0) return redirectResponse('https://evil.example/private')
      return new Response('<html>login</html>', {
        status: 401,
        headers: { 'content-type': 'text/html' }
      })
    })
    const error = await expectImportError(
      fetchWebPage('https://www.zhihu.com/question/1', {
        allowPrivate: true,
        cookie: 'z_c0=SECRET'
      }),
      'AUTH_REQUIRED'
    )
    expect(calls[1].headers.get('cookie')).toBeNull()
    expect(error.message).toContain('evil.example')
    expect(error.message).toContain('跨站')
    expect(error.message).not.toContain('z_c0')
  })

  it('reports AUTH_EXPIRED when a provided cookie is rejected, without echoing the cookie', async () => {
    stubFetch(() => new Response('<html>expired</html>', { status: 401 }))
    const error = await expectImportError(
      fetchWebPage('https://www.zhihu.com/question/1', {
        allowPrivate: true,
        cookie: 'z_c0=SECRET_COOKIE'
      }),
      'AUTH_EXPIRED'
    )
    expect(error.message).toContain('更新')
    expect(error.message).toContain('Cookie')
    expect(error.message).not.toContain('SECRET_COOKIE')
  })

  it('keeps other HTTP errors as HTTP_ERROR', async () => {
    stubFetch(() => new Response('missing', { status: 404 }))
    const error = await expectImportError(
      fetchWebPage('https://www.zhihu.com/missing', { allowPrivate: true }),
      'HTTP_ERROR'
    )
    expect(error.message).toContain('404')
  })

  it('ignores invalid cookie, user agent and header values', async () => {
    const { calls } = stubFetch(() => htmlResponse())
    await fetchWebPage('https://www.zhihu.com/question/1', {
      allowPrivate: true,
      cookie: 'a=1\r\nX-Injected: 1',
      userAgent: 'Bad\r\nUA',
      headers: { cookie: 'evil=1', authorization: 'Bearer secret', 'x-custom': '1' }
    })
    expect(calls[0].headers.get('cookie')).toBeNull()
    expect(calls[0].headers.get('x-injected')).toBeNull()
    expect(calls[0].headers.get('authorization')).toBeNull()
    expect(calls[0].headers.get('x-custom')).toBeNull()
    expect(calls[0].headers.get('user-agent')).toBe('ZhixiaImporter/0.1 (+https://zhixia.local)')
  })

  it('keeps SSRF protection even when auth is supplied', async () => {
    const { fn } = stubFetch(() => htmlResponse())
    const error = await expectImportError(
      fetchWebPage('http://127.0.0.1:8080/local', { cookie: 'z_c0=SECRET' }),
      'BLOCKED_ADDRESS'
    )
    expect(error.message).not.toContain('z_c0=SECRET')
    expect(fn).not.toHaveBeenCalled()
  })
})
