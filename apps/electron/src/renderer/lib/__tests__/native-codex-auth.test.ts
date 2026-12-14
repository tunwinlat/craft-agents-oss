import { describe, expect, it } from 'bun:test'
import { nativeCodexVerificationUrl, signOutOfNativeCodex } from '../native-codex-auth'

describe('signOutOfNativeCodex', () => {
  it('succeeds only when the server reports success', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => ({ success: true }) })).toEqual({ ok: true })
  })

  it('surfaces the server error from a resolved { success: false }', async () => {
    expect(await signOutOfNativeCodex({
      logoutCodex: async () => ({ success: false, error: 'Codex app-server disconnected' }),
    })).toEqual({ ok: false, error: 'Codex app-server disconnected' })
  })

  it('falls back to a generic error when the server gives none', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => ({ success: false, error: '  ' }) }))
      .toEqual({ ok: false, error: 'Sign-out failed' })
  })

  it('reports a rejected RPC (e.g. transport down) as a failure', async () => {
    expect(await signOutOfNativeCodex({ logoutCodex: async () => { throw new Error('Not connected') } }))
      .toEqual({ ok: false, error: 'Not connected' })
  })
})

describe('nativeCodexVerificationUrl', () => {
  it('accepts the https device page', () => {
    expect(nativeCodexVerificationUrl('https://auth.openai.com/codex/device'))
      .toBe('https://auth.openai.com/codex/device')
  })

  it('rejects missing, relative, non-https, and credential-bearing URLs', () => {
    for (const uri of [undefined, '', 'auth.openai.com/codex/device', 'http://auth.openai.com/codex/device',
      'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@auth.openai.com/']) {
      expect(nativeCodexVerificationUrl(uri)).toBeNull()
    }
  })
})
