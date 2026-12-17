import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProject, loadWorkspaceProjects, updateProject } from '@craft-agent/shared/projects'
import type { PermissionMode } from '@craft-agent/shared/agent'
import {
  CREATE_PROJECT_LIMITS,
  CreateProjectError,
  createProjectFromTool,
  normalizedProjectName,
  SlidingWindowLimiter,
  type CreateProjectCaller,
  type CreateProjectDeps,
} from './create-project'
import type { OrchestratorRequester } from './orchestration'

let temp: string
let home: string
let root: string
let broadcasts: number
let requests: OrchestratorRequester[]
let failOrchestrator: string | undefined
let pending: Set<string>
let limiter: SlidingWindowLimiter

const baseCaller: CreateProjectCaller = { id: 'sess_1', name: 'Planner', inDelegatedLineage: false, unattended: false, permissionMode: 'ask' }

function deps(over: Partial<Omit<CreateProjectDeps, 'caller'>> & { caller?: Partial<CreateProjectCaller> } = {}): CreateProjectDeps {
  const { caller, ...rest } = over
  return {
    workspace: { id: 'ws_1', rootPath: root },
    caller: { ...baseCaller, ...caller },
    workspaceDefaultPermissionMode: 'ask',
    directoryContext: { home, configDir: join(home, '.app'), workspaceRoots: [root], protectedPaths: [] },
    orchestration: {
      ensureOrchestratorSession: async (_ws, _root, slug, requester) => {
        if (failOrchestrator) throw new Error(failOrchestrator)
        requests.push(requester!)
        return { sessionId: 'orch_1', config: loadProject(root, slug)!.config }
      },
    },
    limiter,
    pendingNames: pending,
    broadcast: () => { broadcasts++ },
    ...rest,
  }
}

const slugs = () => loadWorkspaceProjects(root).map(p => p.config.slug)
const refused = async (input: Parameters<typeof createProjectFromTool>[0], message: RegExp, d: CreateProjectDeps = deps()) => {
  const before = slugs()
  await expect(createProjectFromTool(input, d)).rejects.toThrow(CreateProjectError)
  await expect(createProjectFromTool(input, d)).rejects.toThrow(message)
  expect(slugs()).toEqual(before) // nothing was created
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'create-project-')))
  home = join(temp, 'home')
  root = join(temp, 'ws')
  mkdirSync(join(home, 'src', 'existing'), { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  mkdirSync(root, { recursive: true })
  broadcasts = 0
  requests = []
  failOrchestrator = undefined
  pending = new Set()
  limiter = new SlidingWindowLimiter(100, 1000)
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

describe('create_project: success', () => {
  it('creates a standard project bound to an existing folder, with assets and a first note', async () => {
    const result = await createProjectFromTool({
      name: '  Muskeg   Hub ',
      description: 'A hub',
      details: 'See AGENTS.md',
      workingDirectory: '~/src/existing',
      color: '#336699',
      contextFiles: [{ filename: '../../brief.md', content: '# Brief' }, { filename: 'a\nb.txt', content: 'x' }],
      initialMemory: 'Uses pnpm.',
    }, deps())

    expect(result).toMatchObject({
      name: 'Muskeg Hub', slug: 'muskeg-hub', mode: 'standard', workingDirectory: join(home, 'src', 'existing'),
      workingDirectoryCreated: false, warnings: [],
    })
    expect(result.orchestratorSessionId).toBeUndefined()
    expect(result.folderPath).toBe(join(root, 'projects', 'muskeg-hub'))
    expect(result.assetsPath).toBe(join(root, 'projects', 'muskeg-hub', 'assets'))
    expect(result.contextFiles).toEqual(['brief.md', 'ab.txt'])
    expect(readFileSync(join(result.assetsPath, 'brief.md'), 'utf-8')).toBe('# Brief')
    expect(readdirSync(join(root, 'projects', 'muskeg-hub', 'assets')).sort()).toEqual(['ab.txt', 'brief.md'])
    const config = loadProject(root, 'muskeg-hub')!.config
    expect(config).toMatchObject({ id: result.id, name: 'Muskeg Hub', description: 'A hub', details: 'See AGENTS.md', color: '#336699', workingDirectory: join(home, 'src', 'existing') })
    expect(config.mode).toBeUndefined()
    expect(readFileSync(join(result.folderPath, 'MEMORY.md'), 'utf-8')).toMatch(/created by Planner\n\nUses pnpm\./)
    expect(broadcasts).toBe(1)
  })

  it('never writes into the working folder', async () => {
    const dir = join(home, 'src', 'existing')
    writeFileSync(join(dir, 'AGENTS.md'), 'mine')
    await createProjectFromTool({ name: 'Keep', workingDirectory: dir }, deps())
    expect(readdirSync(dir)).toEqual(['AGENTS.md'])
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe('mine')
  })

  it('creates the folder only when asked, and reports it', async () => {
    const target = join(home, 'src', 'brand', 'new')
    await refused({ name: 'New', workingDirectory: target }, /does not exist.*createWorkingDirectory: true/)
    expect(existsSync(join(home, 'src', 'brand'))).toBe(false)
    const result = await createProjectFromTool({ name: 'New', workingDirectory: target, createWorkingDirectory: true }, deps())
    expect(result).toMatchObject({ workingDirectory: target, workingDirectoryCreated: true })
    expect(existsSync(target)).toBe(true)
  })

  it('works without a folder, and tolerates an empty optional list', async () => {
    const result = await createProjectFromTool({ name: 'Plain', contextFiles: [] }, deps())
    expect(result.workingDirectory).toBeUndefined()
    expect(loadProject(root, 'plain')!.config.workingDirectory).toBeUndefined()
  })

  it('an archived project of the same name does not clash', async () => {
    const first = await createProjectFromTool({ name: 'Again' }, deps())
    updateProject(root, first.slug, { archivedAt: 1 })
    const second = await createProjectFromTool({ name: 'Again' }, deps())
    expect(second.slug).toBe('again-2')
  })
})

describe('create_project: caller restrictions (S4, S12)', () => {
  it('refuses a private session in every mode, before touching anything', async () => {
    for (const mode of ['standard', 'orchestration', undefined] as const) {
      await refused({ name: 'Leak', mode, details: 'private context' }, /private session cannot create a project/, deps({ caller: { isPrivate: true } }))
    }
    expect(requests).toEqual([])
    expect(broadcasts).toBe(0)
  })

  it('refuses team/member sessions and anything they spawned', async () => {
    await refused({ name: 'Escape' }, /Team and member sessions/, deps({ caller: { inDelegatedLineage: true } }))
    await refused({ name: 'Escape', mode: 'orchestration' }, /Team and member sessions/, deps({ caller: { inDelegatedLineage: true } }))
  })

  it('refuses orchestration from unattended sessions but allows a standard project', async () => {
    await refused({ name: 'Auto', mode: 'orchestration' }, /unattended session/, deps({ caller: { unattended: true } }))
    expect((await createProjectFromTool({ name: 'Auto' }, deps({ caller: { unattended: true } }))).mode).toBe('standard')
  })
})

describe('create_project: working directory (S1)', () => {
  it.each([
    ['the file system root', '/', /root|inside your home/],
    ['the home directory', '~', /home directory itself/],
    ['a hidden folder', '~/.ssh', /Hidden folders/],
    ['a hidden folder below a project', '~/src/existing/.git', /Hidden folders/],
    ['a path outside home', '/etc', /inside your home/],
    ['a .. escape', '~/src/../.ssh', /Hidden folders/],
    ['~user', '~root/x', /~user/],
    ['a relative path', 'src/existing', /absolute/],
    ['a UNC path', '\\\\host\\share', /UNC/],
    ['a drive-relative path', 'C:foo', /Drive-relative/],
  ])('refuses %s and creates nothing', async (_label, dir, message) => {
    await refused({ name: 'Bad', workingDirectory: dir, createWorkingDirectory: true }, new RegExp(`workingDirectory refused: .*${message.source}`, 'i'))
    expect(slugs()).toEqual([])
  })

  it('refuses a symlink into a hidden folder, a file, and the workspace root', async () => {
    symlinkSync(join(home, '.ssh'), join(home, 'link'))
    writeFileSync(join(home, 'file'), 'x')
    await refused({ name: 'Bad', workingDirectory: join(home, 'link') }, /Hidden folders/)
    await refused({ name: 'Bad', workingDirectory: join(home, 'file') }, /not a directory/)
    await refused({ name: 'Bad', workingDirectory: root }, /inside your home|workspace folder/)
    const inHome = join(home, 'ws-in-home')
    mkdirSync(join(inHome, 'sub'), { recursive: true })
    await refused({ name: 'Bad', workingDirectory: join(inHome, 'sub') }, /workspace folder/, deps({ directoryContext: { home, configDir: join(home, '.app'), workspaceRoots: [inHome], protectedPaths: [] } }))
    await refused({ name: 'Bad', workingDirectory: join(home, 'src') }, /contains a workspace folder/, deps({ directoryContext: { home, configDir: join(home, '.app'), workspaceRoots: [join(home, 'src', 'existing')], protectedPaths: [] } }))
  })

  it('refuses createWorkingDirectory without a workingDirectory', async () => {
    await refused({ name: 'Bad', createWorkingDirectory: true }, /needs a workingDirectory/)
  })
})

describe('create_project: name idempotency', () => {
  it('a second call with the same normalised name is refused and names the existing project', async () => {
    const first = await createProjectFromTool({ name: 'Muskeg Hub' }, deps())
    for (const again of ['Muskeg Hub', 'muskeg hub', '  MUSKEG-HUB!! ']) {
      await expect(createProjectFromTool({ name: again }, deps())).rejects.toThrow(new RegExp(`already exists \\(slug: ${first.slug}, id: ${first.id}\\)`))
    }
    expect(slugs()).toEqual(['muskeg-hub'])
    expect(normalizedProjectName('Muskeg  Hub')).toBe('muskeg-hub')
  })

  it('concurrent calls create one project', async () => {
    const results = await Promise.allSettled([
      createProjectFromTool({ name: 'Race' }, deps()),
      createProjectFromTool({ name: 'Race' }, deps()),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(slugs()).toEqual(['race'])
    expect(pending.size).toBe(0)
  })

  it('a failed creation does not leave the name blocked', async () => {
    await refused({ name: 'Retry', workingDirectory: '/etc' }, /refused/)
    expect((await createProjectFromTool({ name: 'Retry' }, deps())).slug).toBe('retry')
  })
})

describe('create_project: input limits', () => {
  const L = CREATE_PROJECT_LIMITS
  it('rejects oversized or malformed fields', async () => {
    await refused({ name: '' }, /name is required/)
    await refused({ name: ' \n ' }, /name is required/)
    await refused({ name: 'x'.repeat(L.name + 1) }, /name is too long/)
    await refused({ name: 'A', description: 'x'.repeat(L.description + 1) }, /description is too long/)
    await refused({ name: 'A', details: 'x'.repeat(L.details + 1) }, /details is too long/)
    await refused({ name: 'A', initialMemory: 'x'.repeat(L.initialMemory + 1) }, /initialMemory is too long/)
    await refused({ name: 'A', details: 5 as never }, /details must be a string/)
    await refused({ name: 'A', mode: 'swarm' as never }, /Unknown mode/)
    await refused({ name: 'A', color: 'red' }, /color/)
    await refused({ name: 'A', color: '#12345' }, /color/)
  })

  it('bounds the context files (count, each, total, shape)', async () => {
    const file = (i: number, chars = 10) => ({ filename: `f${i}.md`, content: 'x'.repeat(chars) })
    await refused({ name: 'A', contextFiles: Array.from({ length: L.contextFiles + 1 }, (_, i) => file(i)) }, /At most 10/)
    await refused({ name: 'A', contextFiles: [file(1, L.contextFileChars + 1)] }, /too large/)
    await refused({ name: 'A', contextFiles: Array.from({ length: 6 }, (_, i) => file(i, 190_000)) }, /too large in total/)
    await refused({ name: 'A', contextFiles: [{ filename: '  ', content: 'x' }] }, /empty filename/)
    await refused({ name: 'A', contextFiles: [{ filename: 'a' } as never] }, /filename and content/)
    await refused({ name: 'A', contextFiles: 'x' as never }, /must be a list/)
  })

  it('rate-limits one session', async () => {
    limiter = new SlidingWindowLimiter(2, 1000)
    let now = 0
    const d = () => deps({ now: () => now })
    await createProjectFromTool({ name: 'One' }, d())
    await createProjectFromTool({ name: 'Two' }, d())
    await expect(createProjectFromTool({ name: 'Three' }, d())).rejects.toThrow(/Too many projects/)
    expect(slugs().sort()).toEqual(['one', 'two'])
    // another session has its own budget; the window slides
    await createProjectFromTool({ name: 'Four' }, deps({ caller: { id: 'other' }, now: () => now }))
    now = 1500
    await createProjectFromTool({ name: 'Three' }, d())
  })
})

describe('create_project: orchestration (S11, S12)', () => {
  const modeOf = async (caller: PermissionMode, workspaceDefault: PermissionMode) => {
    requests = []
    const result = await createProjectFromTool({ name: `P ${caller} ${workspaceDefault}`, mode: 'orchestration' }, deps({
      caller: { permissionMode: caller, llmConnection: 'conn', model: 'm', thinkingLevel: 'low' },
      workspaceDefaultPermissionMode: workspaceDefault,
    }))
    expect(result).toMatchObject({ mode: 'orchestration', orchestratorSessionId: 'orch_1' })
    expect(requests).toHaveLength(1)
    return requests[0]!
  }

  it('starts an orchestrator at the stricter of the caller\'s and the workspace default mode', async () => {
    expect((await modeOf('ask', 'allow-all')).permissionMode).toBe('ask')
    expect((await modeOf('allow-all', 'ask')).permissionMode).toBe('ask')
    expect((await modeOf('allow-all', 'allow-all')).permissionMode).toBe('allow-all')
    expect((await modeOf('guarded', 'allow-all')).permissionMode).toBe('guarded')
    expect((await modeOf('ask', 'guarded')).permissionMode).toBe('ask')
  })

  it('passes the caller\'s connection and model, is never private, and has no first message', async () => {
    const requester = await modeOf('ask', 'ask')
    expect(requester).toMatchObject({ llmConnection: 'conn', model: 'm', thinkingLevel: 'low', isPrivate: false })
    expect(Object.keys(requester).sort()).toEqual(['isPrivate', 'llmConnection', 'model', 'permissionMode', 'thinkingLevel'])
  })

  it('keeps the project and reports a warning when the orchestrator cannot start', async () => {
    failOrchestrator = 'no connection configured'
    const result = await createProjectFromTool({ name: 'Orch', mode: 'orchestration', workingDirectory: '~/src/existing' }, deps())
    expect(result.mode).toBe('standard')
    expect(result.orchestratorSessionId).toBeUndefined()
    expect(result.warnings.join(' ')).toMatch(/standard mode.*no connection configured/)
    expect(loadProject(root, 'orch')).not.toBeNull()
    expect(broadcasts).toBe(1)
  })
})

describe('SlidingWindowLimiter', () => {
  it('counts per key inside the window only', () => {
    const l = new SlidingWindowLimiter(2, 100)
    expect([l.take('a', 0), l.take('a', 10), l.take('a', 20), l.take('b', 20)]).toEqual([true, true, false, true])
    expect(l.take('a', 105)).toBe(true)
    l.forget('a')
    expect(l.take('a', 106)).toBe(true)
  })
})
