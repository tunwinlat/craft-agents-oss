import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveNativeCodexWorkingDirectory } from './native-codex-working-directory'

test('normal native chats require an operator-approved directory, never the beta fixture or another profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-native-codex-directory-test-'))
  const approved = join(root, 'approved-work')
  const child = join(approved, 'project')
  const outside = join(root, 'approved-work-nearby')
  const profile = join(approved, 'private-state')
  const symlinkEscape = join(approved, 'escape')
  try {
    await mkdir(child, { recursive: true })
    await mkdir(outside)
    await mkdir(profile)
    await symlink(outside, symlinkEscape, 'dir')
    const options = { approvedRoots: [approved], protectedRoots: [profile] }
    expect(await resolveNativeCodexWorkingDirectory({ ...options, workingDirectory: child })).toBe(await realpath(child))
    for (const denied of [approved, outside, symlinkEscape, profile]) {
      await expect(resolveNativeCodexWorkingDirectory({ ...options, workingDirectory: denied })).rejects.toThrow('not approved')
    }
    await expect(resolveNativeCodexWorkingDirectory(options)).rejects.toThrow('Choose an approved')
    await expect(resolveNativeCodexWorkingDirectory({ ...options, approvedRoots: [], workingDirectory: child })).rejects.toThrow('Choose an approved')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
