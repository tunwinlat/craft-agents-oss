import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { NativeCodexWorkspaceUnavailableError, openSignedCodexPilotTurn, type NativeCodexSessionRuntime } from '@craft-agent/shared/agent/codex'
import { resolveNativeCodexWorkingDirectory } from './native-codex-working-directory'
import { snapshotNativeCodexWorkingDirectory } from './native-codex-workspace-snapshot'

const NATIVE_THREAD_ID = /^[a-f0-9-]{36}$/

interface NativeCodexSessionOpenerOptions {
  executable: string
  profileDir: string
  scratchRoot: string
  approvedRoots: readonly string[]
  protectedRoots: readonly string[]
  openTurn?: typeof openSignedCodexPilotTurn
}

/** Build the ordinary-session opener. It never substitutes the public beta fixture. */
export function createNativeCodexSessionOpener(options: NativeCodexSessionOpenerOptions): NativeCodexSessionRuntime {
  if (!isAbsolute(options.scratchRoot)) throw new Error('A private absolute Native Codex scratch directory is required.')
  const openTurn = options.openTurn ?? openSignedCodexPilotTurn
  return async input => {
    let source: string | undefined
    let snapshot: Awaited<ReturnType<typeof snapshotNativeCodexWorkingDirectory>> | undefined
    let empty: string | undefined
    try {
      if (input.workingDirectory) {
        try {
          source = await resolveNativeCodexWorkingDirectory({
            workingDirectory: input.workingDirectory,
            approvedRoots: options.approvedRoots,
            protectedRoots: [...options.protectedRoots, options.profileDir],
          })
        } catch { throw new NativeCodexWorkspaceUnavailableError() }
      }
      await mkdir(options.scratchRoot, { recursive: true, mode: 0o700 })
      const stat = await lstat(options.scratchRoot)
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
        throw new Error('Native Codex scratch directory is not private.')
      }
      const scope = JSON.stringify({ workingDirectory: source ?? null })
      const scopeDir = join(options.scratchRoot, 'thread-scopes')
      await mkdir(scopeDir, { mode: 0o700, recursive: true })
      if (input.resumeThreadId) {
        if (!NATIVE_THREAD_ID.test(input.resumeThreadId)) throw new NativeCodexWorkspaceUnavailableError()
        const previous = await readFile(join(scopeDir, input.resumeThreadId), 'utf8').catch(() => null)
        if (previous !== scope) throw new NativeCodexWorkspaceUnavailableError()
      }
      if (source) {
        try { snapshot = await snapshotNativeCodexWorkingDirectory(source, options.scratchRoot) }
        catch { throw new NativeCodexWorkspaceUnavailableError() }
      } else {
        // No App working directory selected: the model can chat, but has no user files.
        // The signed runner requires one bounded nonempty file; do not mount Craft's state.
        empty = await mkdtemp(join(options.scratchRoot, 'text-only-'))
        await writeFile(join(empty, 'workspace.txt'), 'No project files are mounted for this chat.\n', { mode: 0o600, flag: 'wx' })
      }
      const fixtureDir = snapshot?.path ?? empty!
      const handle = await openTurn({
        executable: options.executable,
        profileDir: options.profileDir,
        fixtureDir,
        resumeThreadId: input.resumeThreadId,
      })
      try {
        if (!NATIVE_THREAD_ID.test(handle.threadId) || (input.resumeThreadId && handle.threadId !== input.resumeThreadId)) {
          throw new Error('Native Codex returned an unexpected thread ID.')
        }
        if (!input.resumeThreadId) await writeFile(join(scopeDir, handle.threadId), scope, { mode: 0o600, flag: 'wx' })
      } catch (error) {
        if (handle.closeAndWait) await handle.closeAndWait()
        else handle.close()
        throw error
      }
      let closing: Promise<void> | undefined
      function closeAndWait() {
        if (!closing) closing = (async () => {
          try {
            if (handle.closeAndWait) await handle.closeAndWait()
            else handle.close()
          } finally { await cleanup() }
        })()
        return closing
      }
      return {
        threadId: handle.threadId,
        interrupt: () => handle.interrupt(),
        close: () => { void closeAndWait().catch(() => undefined) },
        closeAndWait,
        run: (...args) => handle.run(...args),
      }
    } catch (error) {
      await cleanup().catch(() => undefined)
      throw error
    }

    async function cleanup() {
      if (snapshot) await snapshot.dispose()
      if (empty) await rm(empty, { recursive: true, force: true })
    }
  }
}
