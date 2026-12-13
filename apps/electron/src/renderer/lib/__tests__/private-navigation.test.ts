import { describe, expect, it } from 'bun:test'
import {
  privateArrivalAction,
  privateEnabledFor,
  type PrivateArrivalState,
} from '../private-navigation'

describe('privateEnabledFor (three-state, #28)', () => {
  it('is undefined until the settings load', () => {
    expect(privateEnabledFor(null, 'ws-1')).toBeUndefined()
  })

  it('is undefined while a newly selected workspace loads (no carry-over from the previous one)', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, 'ws-2')).toBeUndefined()
  })

  it('is the loaded value for the active workspace', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, 'ws-1')).toBe(true)
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: false }, 'ws-1')).toBe(false)
  })

  it('is undefined without an active workspace', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, null)).toBeUndefined()
  })
})

describe('privateArrivalAction (reload / deep link to Private, #28)', () => {
  const locked: PrivateArrivalState = {
    filterKind: 'private',
    workspaceId: 'ws-1',
    unlocked: false,
    privateEnabled: true,
    promptOpen: false,
    promptDismissed: false,
  }

  it('waits while the workspace settings are loading instead of redirecting', () => {
    expect(privateArrivalAction({ ...locked, privateEnabled: undefined })).toBe('none')
  })

  it('asks for the PIN once Private is known to be on', () => {
    expect(privateArrivalAction(locked)).toBe('prompt')
  })

  it('leaves for All Sessions once Private is known to be off', () => {
    expect(privateArrivalAction({ ...locked, privateEnabled: false })).toBe('redirect')
  })

  it('does nothing outside the Private list, when unlocked, or while the prompt is open or was cancelled', () => {
    expect(privateArrivalAction({ ...locked, filterKind: 'allSessions' })).toBe('none')
    expect(privateArrivalAction({ ...locked, filterKind: undefined })).toBe('none')
    expect(privateArrivalAction({ ...locked, workspaceId: null })).toBe('none')
    expect(privateArrivalAction({ ...locked, unlocked: true })).toBe('none')
    expect(privateArrivalAction({ ...locked, promptOpen: true })).toBe('none')
    expect(privateArrivalAction({ ...locked, promptDismissed: true })).toBe('none')
  })
})
