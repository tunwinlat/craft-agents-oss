import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotNativeCodexWorkingDirectory } from './native-codex-workspace-snapshot'

test('native read-only snapshots copy ordinary project files and omit configuration, hidden files, and links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-codex-project-snapshot-'))
  const project = join(root, 'project')
  const scratch = join(root, 'scratch')
  try {
    await mkdir(project, { mode: 0o700 })
    await mkdir(scratch, { mode: 0o700 })
    await mkdir(join(project, 'src'))
    await mkdir(join(project, '.codex'))
    await writeFile(join(project, 'src', 'sample.ts'), 'export const sample = true;')
    await writeFile(join(project, 'AGENTS.md'), 'Do not copy this as active configuration')
    await writeFile(join(project, '.env'), 'never-copy=synthetic')
    await writeFile(join(project, 'credentials.json'), 'never-copy')
    await writeFile(join(project, 'bundle.bin'), Buffer.from([0, 5, 0, 1]))
    await writeFile(join(root, 'outside.txt'), 'Not inside project')
    await symlink(join(root, 'outside.txt'), join(project, 'linked.txt'))
    const snapshot = await snapshotNativeCodexWorkingDirectory(project, scratch)
    try {
      expect(snapshot.kept).toBe(1)
      expect(snapshot.omitted).toBe(6)
      expect(await readdir(snapshot.path)).toEqual(['src'])
      expect(await Bun.file(join(snapshot.path, 'src', 'sample.ts')).text()).toBe('export const sample = true;')
    } finally { await snapshot.dispose() }
    expect(await readdir(scratch)).toEqual([])
    await expect(snapshotNativeCodexWorkingDirectory(project, project)).rejects.toThrow('separate private scratch')
  } finally { await rm(root, { recursive: true, force: true }) }
})
