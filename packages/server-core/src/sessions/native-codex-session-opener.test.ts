import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeCodexSessionOpener } from './native-codex-session-opener'

const ROOT = '019b5ce0-a002-7fc0-bd00-810000000001'

test('ordinary text-only and approved project turns do not reuse the beta fixture or expose Craft state', async () => {
  const container = await mkdtemp(join(tmpdir(), 'craft-native-normal-session-'))
  const scratchRoot = join(container, 'snapshots')
  const workspace = join(container, 'craft-state')
  const approved = join(container, 'project')
  const profileDir = join(container, 'auth-profile')
  let sequence = 0
  const seen: { resume?: string; files: string[] }[] = []
  try {
    for (const path of [workspace, approved, profileDir]) await mkdir(path, { mode: 0o700 })
    await writeFile(join(approved, 'README.md'), 'Approved synthetic project.')
    const open = createNativeCodexSessionOpener({
      executable: '/fake/runtime/codex', profileDir, scratchRoot, approvedRoots: [approved], protectedRoots: [workspace],
      openTurn: async request => {
        seen.push({ resume: request.resumeThreadId, files: await readdir(request.fixtureDir) })
        const threadId = request.resumeThreadId ?? (sequence++ ? ROOT.replace(/1$/, '2') : ROOT)
        return { threadId, close() {}, interrupt: () => true, async run() { return { status: 'completed' } } }
      },
    })
    const text = await open({ workspaceRootPath: workspace })
    expect(text.threadId).toBe(ROOT)
    await text.closeAndWait?.()
    expect(seen[0]).toEqual({ resume: undefined, files: ['workspace.txt'] })
    await expect(open({ workspaceRootPath: workspace, workingDirectory: approved, resumeThreadId: text.threadId })).rejects.toThrow()
    await expect(open({ workspaceRootPath: workspace, workingDirectory: workspace })).rejects.toThrow()
    const project = await open({ workspaceRootPath: workspace, workingDirectory: approved })
    await project.closeAndWait?.()
    expect(seen[1]).toEqual({ resume: undefined, files: ['README.md'] })
    const followUp = await open({ workspaceRootPath: workspace, workingDirectory: approved, resumeThreadId: project.threadId })
    expect(followUp.threadId).toBe(project.threadId)
    await followUp.closeAndWait?.()
    expect(seen[2]).toEqual({ resume: project.threadId, files: ['README.md'] })
    expect(await readdir(scratchRoot)).toEqual(['thread-scopes'])
  } finally { await rm(container, { recursive: true, force: true }) }
})
