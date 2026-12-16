/**
 * SessionManager.getSessionPrivacy, the lookup behind the Private push filter (#14): private,
 * public and unknown sessions, and a deleted private session stays private so late events about
 * it are still filtered.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { PrivateUnlockStore } from './private-access'
import { createPrivatePushFilter } from './private-events'

describe('SessionManager.getSessionPrivacy', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-privacy-'))
    sm = new SessionManager()
    sm.setEventSink(() => {})
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function add(id: string, isPrivate: boolean, workspaceId = 'ws_test', rootPath = tmpRoot) {
    const workspace = { id: workspaceId, name: 'Test Workspace', rootPath, createdAt: Date.now() }
    const managed = createManagedSession({ id, name: `${id} name` }, workspace as never, { messagesLoaded: true })
    managed.isPrivate = isPrivate || undefined
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  it('reports private, public and unknown sessions', () => {
    add('priv', true)
    add('pub', false)
    expect(sm.getSessionPrivacy('priv')).toEqual({ isPrivate: true, workspaceId: 'ws_test' })
    expect(sm.getSessionPrivacy('pub')?.isPrivate).toBe(false)
    expect(sm.getSessionPrivacy('nope')).toBeNull()
  })

  it('follows a move into and out of Private (reads the live flag)', () => {
    const managed = add('s', false)
    expect(sm.getSessionPrivacy('s')?.isPrivate).toBe(false)
    managed.isPrivate = true
    expect(sm.getSessionPrivacy('s')?.isPrivate).toBe(true)
    managed.isPrivate = undefined
    expect(sm.getSessionPrivacy('s')?.isPrivate).toBe(false)
  })

  it('uses live agent session identity and scopes private file access to the caller workspace', async () => {
    const caller = add('caller', false)
    add('same', true)
    add('other', true, 'ws_other', join(tmpRoot, 'other-workspace'))
    const same = join(tmpRoot, 'sessions', 'same')
    const other = join(tmpRoot, 'other-workspace', 'sessions', 'other')
    const internals = sm as unknown as {
      getPrivateToolFolders(id: string): Promise<string[]>
      sessionsGate: { markReady(): void }
    }
    let checked = false
    const beforeReady = internals.getPrivateToolFolders('caller').then(folders => {
      checked = true
      return folders
    })
    await Promise.resolve()
    expect(checked).toBe(false)
    internals.sessionsGate.markReady()
    expect(await beforeReady).toEqual([same, other])
    expect(await internals.getPrivateToolFolders('unknown')).toEqual([same, other])
    caller.isPrivate = true
    expect(await internals.getPrivateToolFolders('caller')).toEqual([other])
    caller.isPrivate = undefined
    expect(await internals.getPrivateToolFolders('caller')).toEqual([same, other])
  })

  it('includes private task folders outside sessions and grants only a private caller workspace access', async () => {
    const caller = add('caller', false)
    add('private-session', true)
    const privateSession = join(tmpRoot, 'sessions', 'private-session')
    const ownTask = join(tmpRoot, 'tasks', 'private-task')
    const otherTask = join(tmpRoot, 'other-workspace', 'tasks', 'private-task')
    const internals = sm as unknown as {
      getPrivateToolFolders(id: string): Promise<string[]>
      getPrivateTaskToolFolders(allowedWorkspaceId?: string): readonly string[]
      sessionsGate: { markReady(): void }
    }
    internals.sessionsGate.markReady()
    const allowedWorkspaces: Array<string | undefined> = []
    internals.getPrivateTaskToolFolders = (allowedWorkspaceId) => {
      allowedWorkspaces.push(allowedWorkspaceId)
      return allowedWorkspaceId === 'ws_test' ? [otherTask] : [ownTask, otherTask]
    }
    expect(await internals.getPrivateToolFolders('caller')).toEqual([privateSession, ownTask, otherTask])
    expect(await internals.getPrivateToolFolders('unknown')).toEqual([privateSession, ownTask, otherTask])
    caller.isPrivate = true
    expect(await internals.getPrivateToolFolders('caller')).toEqual([otherTask])
    expect(allowedWorkspaces).toEqual([undefined, undefined, 'ws_test'])
  })

  it('keeps a deleted private session private, so late events stay filtered', async () => {
    add('priv', true)
    add('pub', false)
    await sm.deleteSession('priv')
    await sm.deleteSession('pub')
    expect(sm.getSessionPrivacy('priv')).toEqual({ isPrivate: true, workspaceId: 'ws_test' })
    expect(sm.getSessionPrivacy('pub')).toBeNull()

    const filter = createPrivatePushFilter(id => sm.getSessionPrivacy(id), new PrivateUnlockStore())
    expect(filter(RPC_CHANNELS.sessions.EVENT, [{ type: 'text_delta', sessionId: 'priv', delta: 'SECRET late' }], 'locked')).toBeNull()
    expect(filter(RPC_CHANNELS.sessions.EVENT, [{ type: 'session_deleted', sessionId: 'priv' }], 'locked'))
      .toEqual([{ type: 'session_deleted', sessionId: 'priv' }])
  })
})
