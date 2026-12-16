import { describe, expect, it, mock } from 'bun:test'
import { mergeSystemCertificates, type TlsCaApi } from '../system-ca'

const log = () => ({ warn: mock((_m: string, ..._c: unknown[]) => {}), info: mock((_m: string, ..._c: unknown[]) => {}) })

function api(overrides: Partial<TlsCaApi> & { system?: string[]; defaults?: string[] } = {}) {
  const set = mock((_certs: string[]) => {})
  const value: TlsCaApi = {
    getCACertificates: (type) => (type === 'system' ? overrides.system ?? ['sys-a', 'sys-b'] : overrides.defaults ?? ['def-a', 'sys-b']),
    setDefaultCACertificates: set,
    ...overrides,
  }
  delete (value as any).system
  delete (value as any).defaults
  return { value, set }
}

describe('mergeSystemCertificates', () => {
  it('merges the system roots into the defaults without duplicates', () => {
    const { value, set } = api()
    const l = log()
    expect(mergeSystemCertificates(value, l)).toEqual({ applied: true, added: 1 })
    expect(set).toHaveBeenCalledWith(['def-a', 'sys-b', 'sys-a'])
    expect(l.info).toHaveBeenCalledTimes(1)
  })

  it('does nothing on a Node without the APIs', () => {
    const l = log()
    expect(mergeSystemCertificates({}, l)).toEqual({ applied: false, reason: 'unsupported' })
    expect(mergeSystemCertificates({ getCACertificates: () => [] }, l)).toEqual({ applied: false, reason: 'unsupported' })
    expect(l.warn).not.toHaveBeenCalled()
  })

  it('leaves the defaults alone when the system store is empty', () => {
    const { value, set } = api({ system: [] })
    expect(mergeSystemCertificates(value, log())).toEqual({ applied: false, reason: 'no-system-certificates' })
    expect(set).not.toHaveBeenCalled()
  })

  it('logs a warning and carries on when reading or setting fails', () => {
    const boom = new Error('unsupported on this TLS backend')
    const l = log()
    const reading = mergeSystemCertificates({ getCACertificates: () => { throw boom }, setDefaultCACertificates: () => {} }, l)
    expect(reading).toMatchObject({ applied: false, reason: 'error', error: boom })
    const setting = mergeSystemCertificates({ getCACertificates: () => ['x'], setDefaultCACertificates: () => { throw boom } }, l)
    expect(setting).toMatchObject({ applied: false, reason: 'error' })
    expect(l.warn).toHaveBeenCalledTimes(2)
  })
})
