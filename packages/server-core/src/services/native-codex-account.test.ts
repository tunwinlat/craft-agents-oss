import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setNativeCodexHost } from '@craft-agent/shared/agent/codex'
import {
  getCachedNativeCodexAccountStatus, getNativeCodexAccountStatus, invalidateNativeCodexAccountStatus,
  NATIVE_CODEX_STATUS_TTL_MS, signInNativeCodex, signOutNativeCodex,
} from './native-codex-account'

// A stand-in for `codex app-server` with a file-backed account: auth.json in $CODEX_HOME means
// signed in. Every request is logged to $CODEX_HOME/log.jsonl. Never the real profile.
const FAKE_SERVER = String.raw`
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method) appendFileSync(home + '/log.jsonl', JSON.stringify({ method }) + '\n');
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'account/read') {
    return send({ id, result: { account: existsSync(home + '/auth.json') ? { type: 'chatgpt', planType: 'plus' } : null } });
  }
  if (method === 'account/logout') { rmSync(home + '/auth.json', { force: true }); return send({ id, result: {} }); }
  if (method === 'account/login/start') {
    send({ id, result: { type: 'chatgptDeviceCode', loginId: 'login-1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
    const success = !existsSync(home + '/deny-login');
    setTimeout(() => {
      if (success) writeFileSync(home + '/auth.json', '{}');
      send({ method: 'account/login/completed', params: { loginId: 'login-1', success } });
    }, 20);
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
`

let dir: string
let profile: string

function methods(): string[] {
  const file = join(profile, 'log.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).method as string)
}
const reads = () => methods().filter(m => m === 'account/read').length
const signIn = () => writeFileSync(join(profile, 'auth.json'), '{}')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-account-'))
  profile = join(dir, 'profile')
  mkdirSync(profile)
  const executable = join(dir, 'codex')
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_SERVER}`, { mode: 0o700 })
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
  invalidateNativeCodexAccountStatus()
})

afterEach(() => {
  setNativeCodexHost(undefined)
  invalidateNativeCodexAccountStatus()
  rmSync(dir, { recursive: true, force: true })
})

describe('Native Codex account status cache (#20)', () => {
  it('reads the runtime at most once per TTL; concurrent reads share one', async () => {
    signIn()
    let now = 1_000
    const clock = { now: () => now }
    const [a, b] = await Promise.all([getCachedNativeCodexAccountStatus(clock), getCachedNativeCodexAccountStatus(clock)])
    expect(a).toEqual({ available: true, signedIn: true, plan: 'plus' })
    expect(b).toEqual(a)
    expect(reads()).toBe(1)

    now += NATIVE_CODEX_STATUS_TTL_MS - 1
    await getCachedNativeCodexAccountStatus(clock)
    expect(reads()).toBe(1)

    now += 1
    await getCachedNativeCodexAccountStatus(clock)
    expect(reads()).toBe(2)
  })

  it('invalidation forces a new read, and a read started before it never fills the cache', async () => {
    signIn()
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true)
    rmSync(join(profile, 'auth.json'))
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true) // cached
    invalidateNativeCodexAccountStatus()
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: true, signedIn: false })

    signIn()
    const stale = getNativeCodexAccountStatus()
    invalidateNativeCodexAccountStatus()
    rmSync(join(profile, 'auth.json'))
    await stale
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
    expect(reads()).toBe(4)
  })

  it('reports no runtime without starting one', async () => {
    setNativeCodexHost(undefined)
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: false, signedIn: false })
  })
})

describe('Native Codex sign-out / sign-in release live sessions (#20)', () => {
  it('sign-out releases sessions before and after the logout, and the cached status follows', async () => {
    signIn()
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true)
    const order: string[] = []
    await signOutNativeCodex({
      releaseSessions: async () => { order.push(`release (logouts so far: ${methods().filter(m => m === 'account/logout').length})`) },
    })
    expect(order).toEqual(['release (logouts so far: 0)', 'release (logouts so far: 1)'])
    expect(existsSync(join(profile, 'auth.json'))).toBe(false)
    expect(await getCachedNativeCodexAccountStatus()).toEqual({ available: true, signedIn: false })
  })

  it('a failed sign-out still invalidates the status and releases sessions again', async () => {
    let releases = 0
    setNativeCodexHost({ executable: join(dir, 'missing-codex'), profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
    await expect(signOutNativeCodex({ releaseSessions: async () => { releases++ } })).rejects.toThrow()
    expect(releases).toBe(2)
  })

  it('sign-in releases sessions once it completes; a failed sign-in does not', async () => {
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
    let releases = 0
    const codes: string[] = []
    await signInNativeCodex(code => codes.push(code.userCode), { releaseSessions: async () => { releases++ } })
    expect(codes).toEqual(['ABCD-1234'])
    expect(releases).toBe(1)
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(true) // invalidated, read again

    rmSync(join(profile, 'auth.json'))
    writeFileSync(join(profile, 'deny-login'), '')
    await expect(signInNativeCodex(() => {}, { releaseSessions: async () => { releases++ } })).rejects.toThrow(/sign-in failed/)
    expect(releases).toBe(1)
    expect((await getCachedNativeCodexAccountStatus()).signedIn).toBe(false)
  })
})
