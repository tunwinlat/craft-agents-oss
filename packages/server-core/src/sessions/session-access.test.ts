import { describe, expect, it } from 'bun:test'
import { canInspectSession } from './session-access'

describe('get_session_info access (S3)', () => {
  const ws = 'ws1'
  it('same workspace only', () => {
    expect(canInspectSession({ workspaceId: ws }, { workspaceId: 'ws2' })).toBe(false)
    expect(canInspectSession({ workspaceId: ws }, { workspaceId: ws })).toBe(true)
  })
  it('a private session is not inspectable from a non-private caller', () => {
    expect(canInspectSession({ workspaceId: ws }, { workspaceId: ws, isPrivate: true })).toBe(false)
    expect(canInspectSession({ workspaceId: ws, isPrivate: true }, { workspaceId: ws, isPrivate: true })).toBe(true)
    expect(canInspectSession({ workspaceId: ws, isPrivate: true }, { workspaceId: ws })).toBe(true)
  })
  it('a private target in another workspace is refused for everyone', () => {
    expect(canInspectSession({ workspaceId: ws, isPrivate: true }, { workspaceId: 'ws2', isPrivate: true })).toBe(false)
  })
})
