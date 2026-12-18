import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { StoredMessage } from '@craft-agent/core/types'
import { writeSessionJsonl, rewriteSessionHeader } from '../jsonl'
import { SessionPersistenceQueue } from '../persistence-queue'
import { recoverSessionFolder, recoverSessionFolderAsync, planSessionRecovery } from '../recovery'
import { getSessionFilePath, listSessions, listSessionsAsync, loadSession } from '../storage'
import { beginAtomicWrite, setAtomicReplaceOpsForTests } from '../../utils/atomic-replace'
import type { StoredSession } from '../types'

// Issue #185: a kill during a session save must never lose the transcript. The writers keep the
// old session.jsonl until the rename replaces it, and startup recovers or sets aside what a crash
// left behind instead of deleting it.

describe('session crash safety', () => {
  let root: string
  let restore: (() => void) | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'session-crash-safety-'))
  })
  afterEach(() => {
    restore?.()
    restore = undefined
    rmSync(root, { recursive: true, force: true })
  })

  function stored(id: string, text = 'hello', fields: Partial<StoredSession> = {}): StoredSession {
    const messages = [{ id: `${id}-m1`, type: 'user', content: text, timestamp: 1 }] as StoredMessage[]
    return { id, workspaceRootPath: root, name: id, createdAt: 1, lastUsedAt: 1, messages, ...fields } as StoredSession
  }

  function dirOf(id: string): string {
    return dirname(getSessionFilePath(root, id))
  }

  /** The text of a session's first message as stored in a file. */
  const textIn = (file: string) => JSON.parse(readFileSync(file, 'utf-8').split('\n')[1]!).content as string
  const ids = (list: Array<{ id: string }>) => list.map(s => s.id).sort()
  const filesOf = (id: string) => readdirSync(dirOf(id)).sort()
  const corruptFilesOf = (id: string) => filesOf(id).filter(f => f.startsWith('session.jsonl.corrupt-'))

  /** A session folder holding the given files (name → content). */
  function folder(id: string, files: Record<string, string>): void {
    mkdirSync(dirOf(id), { recursive: true })
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dirOf(id), name), content)
  }

  /** The bytes of a complete session file written by the real writer. */
  function fileContent(id: string, text: string): string {
    const scratch = join(root, '_scratch', id, 'session.jsonl')
    mkdirSync(dirname(scratch), { recursive: true })
    writeSessionJsonl(scratch, stored(id, text))
    return readFileSync(scratch, 'utf-8').replaceAll(join(root, '_scratch', id), '{{SESSION_PATH}}')
  }

  const TRUNCATED = '{"id":"cut","workspaceRootPath":"/x","createdAt":1,"lastUs'

  describe('writers keep the previous file when the rename never happens', () => {
    it('writeSessionJsonl (sync): a crash after the temp write leaves session.jsonl untouched', () => {
      const file = getSessionFilePath(root, 's1')
      mkdirSync(dirname(file), { recursive: true })
      writeSessionJsonl(file, stored('s1', 'before'))

      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      expect(() => writeSessionJsonl(file, stored('s1', 'after'))).toThrow('killed')

      expect(textIn(file)).toBe('before')
      expect(loadSession(root, 's1')?.messages[0]).toMatchObject({ content: 'before' })
      // the newer copy waits in the temp file, where startup recovery finds it
      expect(textIn(`${file}.tmp`)).toBe('after')
    })

    it('the persistence queue: a crash after the temp write leaves session.jsonl untouched', async () => {
      const queue = new SessionPersistenceQueue(10_000)
      queue.enqueue(stored('s2', 'before'))
      await queue.flush('s2')
      const file = getSessionFilePath(root, 's2')
      expect(textIn(file)).toBe('before')

      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      const originalError = console.error
      console.error = () => {} // the queue reports the failed write
      try {
        queue.enqueue(stored('s2', 'after'))
        await queue.flush('s2')
      } finally {
        console.error = originalError
      }

      expect(textIn(file)).toBe('before')
      expect(textIn(`${file}.tmp`)).toBe('after')
    })

    it('the persistence queue retries an EPERM on Windows without deleting session.jsonl', async () => {
      const queue = new SessionPersistenceQueue(10_000)
      queue.enqueue(stored('s3', 'before'))
      await queue.flush('s3')
      const file = getSessionFilePath(root, 's3')

      // Linux here: the retry itself is covered in utils/__tests__/atomic-replace.test.ts; this checks
      // that a refused rename never makes the queue touch the original
      let seenTarget: boolean | undefined
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => {
          seenTarget = existsSync(to)
          throw Object.assign(new Error('refused'), { code: 'EPERM' })
        },
      })
      const originalError = console.error
      console.error = () => {}
      try {
        queue.enqueue(stored('s3', 'after'))
        await queue.flush('s3')
      } finally {
        console.error = originalError
      }
      expect(seenTarget).toBe(true)
      expect(textIn(file)).toBe('before')
    })

    it('rewriteSessionHeader: a crash at the rename leaves the file and removes its temp copy', async () => {
      const file = getSessionFilePath(root, 's4')
      mkdirSync(dirname(file), { recursive: true })
      writeSessionJsonl(file, stored('s4', 'before'))
      const bytes = readFileSync(file, 'utf-8')

      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw Object.assign(new Error('killed'), { code: 'EIO' }) } })
      await expect(rewriteSessionHeader(file, { projectId: 'p' })).rejects.toThrow('killed')

      expect(readFileSync(file, 'utf-8')).toBe(bytes)
      expect(existsSync(`${file}.header.tmp`)).toBe(false)
    })
  })

  describe('startup recovery', () => {
    const lists = [
      ['listSessions', async (r: string) => listSessions(r)],
      ['listSessionsAsync', (r: string) => listSessionsAsync(r)],
    ] as const

    for (const [name, list] of lists) {
      describe(name, () => {
        it('recovers a folder holding only a valid session.jsonl.tmp (the #185 loss) and lists it', async () => {
          folder('lost', { 'session.jsonl.tmp': fileContent('lost', 'precious transcript') })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['lost'])
          expect(existsSync(join(dirOf('lost'), 'session.jsonl.tmp'))).toBe(false)
          expect(textIn(join(dirOf('lost'), 'session.jsonl'))).toBe('precious transcript')
          expect(loadSession(root, 'lost')?.messages[0]).toMatchObject({ content: 'precious transcript' })
        })

        it('keeps a valid session.jsonl and removes the leftover temp file', async () => {
          folder('both', {
            'session.jsonl': fileContent('both', 'committed'),
            'session.jsonl.tmp': fileContent('both', 'uncommitted'),
          })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['both'])
          expect(filesOf('both')).toEqual(['session.jsonl'])
          expect(textIn(join(dirOf('both'), 'session.jsonl'))).toBe('committed')
        })

        it('keeps a truncated temp file as session.jsonl.corrupt-*, never deleting it, and does not list the session', async () => {
          folder('cut', { 'session.jsonl.tmp': TRUNCATED })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual([])
          const kept = corruptFilesOf('cut')
          expect(kept).toHaveLength(1)
          expect(readFileSync(join(dirOf('cut'), kept[0]!), 'utf-8')).toBe(TRUNCATED)
          expect(existsSync(join(dirOf('cut'), 'session.jsonl.tmp'))).toBe(false)
          expect(existsSync(join(dirOf('cut'), 'session.jsonl'))).toBe(false)
        })

        it('prefers a valid temp file over an invalid session.jsonl, setting the invalid one aside', async () => {
          folder('bad-main', {
            'session.jsonl': TRUNCATED,
            'session.jsonl.tmp': fileContent('bad-main', 'the good copy'),
          })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['bad-main'])
          expect(textIn(join(dirOf('bad-main'), 'session.jsonl'))).toBe('the good copy')
          const kept = corruptFilesOf('bad-main')
          expect(kept).toHaveLength(1)
          expect(readFileSync(join(dirOf('bad-main'), kept[0]!), 'utf-8')).toBe(TRUNCATED)
        })

        it('keeps an invalid session.jsonl in place when the temp file is invalid too, and sets the temp file aside', async () => {
          folder('both-bad', { 'session.jsonl': TRUNCATED, 'session.jsonl.tmp': '' })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual([])
          expect(readFileSync(join(dirOf('both-bad'), 'session.jsonl'), 'utf-8')).toBe(TRUNCATED)
          expect(corruptFilesOf('both-bad')).toHaveLength(1)
          expect(existsSync(join(dirOf('both-bad'), 'session.jsonl.tmp'))).toBe(false)
        })

        it('handles a stray header patch temp file the same safe way', async () => {
          folder('hdr-only', { 'session.jsonl.header.tmp': fileContent('hdr-only', 'from header tmp') })
          folder('hdr-extra', {
            'session.jsonl': fileContent('hdr-extra', 'committed'),
            'session.jsonl.header.tmp': fileContent('hdr-extra', 'committed'),
          })
          folder('hdr-cut', { 'session.jsonl.header.tmp': TRUNCATED })

          const sessions = await list(root)

          expect(ids(sessions)).toEqual(['hdr-extra', 'hdr-only'])
          expect(textIn(join(dirOf('hdr-only'), 'session.jsonl'))).toBe('from header tmp')
          expect(filesOf('hdr-extra')).toEqual(['session.jsonl'])
          expect(corruptFilesOf('hdr-cut')).toHaveLength(1)
          expect(existsSync(join(dirOf('hdr-cut'), 'session.jsonl.header.tmp'))).toBe(false)
        })

        it('picks the newer of two valid temp files and sets the other aside', async () => {
          folder('two', {
            'session.jsonl.tmp': fileContent('two', 'older'),
            'session.jsonl.header.tmp': fileContent('two', 'newer'),
          })
          utimesSync(join(dirOf('two'), 'session.jsonl.tmp'), new Date(1_000_000), new Date(1_000_000))
          utimesSync(join(dirOf('two'), 'session.jsonl.header.tmp'), new Date(2_000_000), new Date(2_000_000))

          await list(root)

          expect(textIn(join(dirOf('two'), 'session.jsonl'))).toBe('newer')
          expect(corruptFilesOf('two')).toHaveLength(1)
        })

        it('leaves healthy folders alone and is idempotent', async () => {
          folder('ok', { 'session.jsonl': fileContent('ok', 'fine') })
          folder('cut', { 'session.jsonl.tmp': TRUNCATED })

          await list(root)
          const after = filesOf('cut')
          await list(root)

          expect(filesOf('ok')).toEqual(['session.jsonl'])
          expect(filesOf('cut')).toEqual(after)
        })

        it('does not touch the temp file of a write in flight in this process', async () => {
          folder('busy', { 'session.jsonl.tmp': TRUNCATED }) // a half-written temp file
          const end = beginAtomicWrite(join(dirOf('busy'), 'session.jsonl'))
          try {
            await list(root)
            expect(filesOf('busy')).toEqual(['session.jsonl.tmp'])
          } finally {
            end()
          }
        })
      })
    }

    it('an unreadable session.jsonl (not a parse failure) leaves the whole folder alone', () => {
      // A directory where the file should be: open succeeds nowhere, the error is not ENOENT
      folder('weird', { 'session.jsonl.tmp': fileContent('weird', 'x') })
      mkdirSync(join(dirOf('weird'), 'session.jsonl'))

      const result = recoverSessionFolder(dirOf('weird'))

      expect(result.outcome).toBe('none')
      expect(filesOf('weird')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
    })

    it('async: an unreadable session.jsonl leaves its folder alone and listSessionsAsync still lists the others', async () => {
      folder('weird', { 'session.jsonl.tmp': fileContent('weird', 'x') })
      mkdirSync(join(dirOf('weird'), 'session.jsonl'))
      folder('ok', { 'session.jsonl.tmp': fileContent('ok', 'y') })

      expect((await recoverSessionFolderAsync(dirOf('weird'))).outcome).toBe('none')
      const listed = await listSessionsAsync(root, { perFileTimeoutMs: 2000 })

      expect(ids(listed)).toEqual(['ok'])
      expect(filesOf('weird')).toEqual(['session.jsonl', 'session.jsonl.tmp'])
    })

    it('reports what it did', async () => {
      folder('a', { 'session.jsonl.tmp': fileContent('a', 'x') })
      folder('b', { 'session.jsonl.tmp': TRUNCATED })
      folder('c', { 'session.jsonl': fileContent('c', 'x'), 'session.jsonl.tmp': TRUNCATED })
      const warn = console.warn
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
      try {
        expect(recoverSessionFolder(dirOf('a')).outcome).toBe('recovered')
        expect((await recoverSessionFolderAsync(dirOf('b'))).outcome).toBe('quarantined')
        expect(recoverSessionFolder(dirOf('c')).outcome).toBe('removed-tmp')
        expect(recoverSessionFolder(dirOf('c')).outcome).toBe('none')
      } finally {
        console.warn = warn
      }
      expect(warnings.some(w => w.includes('Recovered'))).toBe(true)
      expect(warnings.some(w => w.includes('no usable session.jsonl'))).toBe(true)
    })

    it('planSessionRecovery never deletes anything unless a valid session.jsonl exists', () => {
      const states = ['valid', 'invalid', 'missing'] as const
      for (const main of states) {
        for (const tmp of ['valid', 'invalid'] as const) {
          const actions = planSessionRecovery(main, [{ name: 'session.jsonl.tmp', state: tmp, mtimeMs: 1 }])
          const deletes = actions.filter(a => a.op === 'remove')
          if (main === 'valid') expect(deletes).toHaveLength(1)
          else expect(deletes).toHaveLength(0)
        }
      }
      expect(planSessionRecovery('unreadable', [{ name: 'session.jsonl.tmp', state: 'valid', mtimeMs: 1 }])).toEqual([])
      expect(planSessionRecovery('missing', [{ name: 'session.jsonl.tmp', state: 'unreadable', mtimeMs: 1 }])).toEqual([])
    })
  })
})
