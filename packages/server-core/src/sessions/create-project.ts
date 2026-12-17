/**
 * `create_project`: the server side of creating a workspace project from chat
 * (docs/design/project-orchestration.md §6, security review S1, S4, S11, S12, S19).
 *
 * Pure of the session store: `SessionManager` builds the dependencies (who the caller is, where the
 * workspace lives, which paths are protected) and forwards. Everything is validated before anything
 * is written, and a partial failure after the project exists is reported as warnings, never as a
 * silent success or an automatic rollback of folders the user may now rely on.
 */

import {
  appendProjectMemoryEntry,
  createProject,
  createValidatedWorkingDirectory,
  getProjectAssetsPath,
  getProjectPath,
  loadWorkspaceProjects,
  sanitizeAssetFilename,
  uploadProjectAsset,
  validateProjectWorkingDirectory,
  WorkingDirectoryError,
  type WorkingDirectoryContext,
} from '@craft-agent/shared/projects'
import { clampPermissionMode, type PermissionMode } from '@craft-agent/shared/agent'
import { slugifyName } from '@craft-agent/shared/utils/slug'
import type { CreateProjectToolInput, CreateProjectToolResult } from '@craft-agent/session-tools-core'
import type { ProjectOrchestration, OrchestratorRequester } from './orchestration'

export const CREATE_PROJECT_LIMITS = {
  name: 80,
  description: 500,
  details: 8_000,
  initialMemory: 4_000,
  contextFiles: 10,
  contextFileChars: 200_000,
  contextTotalChars: 1_000_000,
} as const

/** `create_project` calls one session may make per window (S19). */
export const CREATE_PROJECT_RATE = { max: 5, windowMs: 60 * 60 * 1000 } as const

export class CreateProjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CreateProjectError'
  }
}

/** Sliding-window counter per key (a session id). */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()
  constructor(private readonly max: number, private readonly windowMs: number) {}

  /** Records an attempt; false when the key is over its budget. */
  take(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs)
    if (recent.length >= this.max) {
      this.hits.set(key, recent)
      return false
    }
    recent.push(now)
    this.hits.set(key, recent)
    return true
  }

  forget(key: string): void {
    this.hits.delete(key)
  }
}

export interface CreateProjectCaller {
  id: string
  name?: string
  isPrivate?: boolean
  /** The session, or an ancestor, is delegated work (team/member sessions and anything they spawned). */
  inDelegatedLineage: boolean
  /** Nobody watches it: automation runs (`triggeredBy`), CLI runs, hidden and mini sessions. */
  unattended: boolean
  /** The caller's effective permission mode. */
  permissionMode: PermissionMode
  llmConnection?: string
  model?: string
  thinkingLevel?: OrchestratorRequester['thinkingLevel']
}

export interface CreateProjectDeps {
  workspace: { id: string; rootPath: string }
  caller: CreateProjectCaller
  /** The workspace's default permission mode (what a user's "New chat" gets). */
  workspaceDefaultPermissionMode: PermissionMode
  /** What the working-directory rules need to know about this install. */
  directoryContext: Omit<WorkingDirectoryContext, 'mode'>
  orchestration: Pick<ProjectOrchestration, 'ensureOrchestratorSession'>
  limiter: SlidingWindowLimiter
  /** Names being created right now in this process (workspace root + normalised name). */
  pendingNames: Set<string>
  now?: () => number
  /** Tell clients the project list changed. */
  broadcast: () => void
}

/** Single line, no control characters, collapsed whitespace. */
function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function normalizedProjectName(name: string): string {
  return slugifyName(oneLine(name), 'project')
}

/** Caller restrictions (S4, S12): checked first, before anything is read or written. */
export function assertMayCreateProject(caller: CreateProjectCaller, mode: 'standard' | 'orchestration'): void {
  if (caller.isPrivate) {
    throw new CreateProjectError('A private session cannot create a project: projects are visible to every session and the sidebar, so private context would leak. Ask the user to create the project from the Projects page, or continue in a normal session.')
  }
  if (caller.inDelegatedLineage) {
    throw new CreateProjectError('Team and member sessions (and sessions they started) cannot create projects. Put what you found in your report and let the session that assigned the work decide.')
  }
  if (mode === 'orchestration' && caller.unattended) {
    throw new CreateProjectError('An orchestration project cannot be started from an unattended session (an automation run, a background or hidden session). Create a standard project, or let the user switch it on.')
  }
}

function validateInput(input: CreateProjectToolInput): void {
  const L = CREATE_PROJECT_LIMITS
  const name = oneLine(typeof input.name === 'string' ? input.name : '')
  if (!name) throw new CreateProjectError('name is required.')
  if (name.length > L.name) throw new CreateProjectError(`name is too long (max ${L.name} characters).`)
  const bounded: Array<[string, unknown, number]> = [
    ['description', input.description, L.description],
    ['details', input.details, L.details],
    ['initialMemory', input.initialMemory, L.initialMemory],
  ]
  for (const [field, value, max] of bounded) {
    if (value === undefined) continue
    if (typeof value !== 'string') throw new CreateProjectError(`${field} must be a string.`)
    if (value.length > max) throw new CreateProjectError(`${field} is too long (max ${max} characters).`)
  }
  if (input.mode !== undefined && input.mode !== 'standard' && input.mode !== 'orchestration') {
    throw new CreateProjectError(`Unknown mode ${JSON.stringify(input.mode)}. Use standard or orchestration.`)
  }
  if (input.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(input.color)) {
    throw new CreateProjectError('color must be #rrggbb.')
  }
  if (input.createWorkingDirectory !== undefined && typeof input.createWorkingDirectory !== 'boolean') {
    throw new CreateProjectError('createWorkingDirectory must be true or false.')
  }
  if (input.createWorkingDirectory && !input.workingDirectory) {
    throw new CreateProjectError('createWorkingDirectory needs a workingDirectory.')
  }
  const files = input.contextFiles ?? []
  if (!Array.isArray(files)) throw new CreateProjectError('contextFiles must be a list.')
  if (files.length > L.contextFiles) throw new CreateProjectError(`At most ${L.contextFiles} context files.`)
  let total = 0
  for (const file of files) {
    if (!file || typeof file.filename !== 'string' || typeof file.content !== 'string') {
      throw new CreateProjectError('Every context file needs a filename and content (text).')
    }
    if (!file.filename.trim()) throw new CreateProjectError('A context file has an empty filename.')
    if (file.content.length > L.contextFileChars) throw new CreateProjectError(`Context file ${JSON.stringify(file.filename.slice(0, 60))} is too large (max ${L.contextFileChars} characters).`)
    total += file.content.length
  }
  if (total > L.contextTotalChars) throw new CreateProjectError(`Context files are too large in total (max ${L.contextTotalChars} characters).`)
}

export async function createProjectFromTool(input: CreateProjectToolInput, deps: CreateProjectDeps): Promise<CreateProjectToolResult> {
  const { workspace, caller } = deps
  const mode = input.mode ?? 'standard'
  assertMayCreateProject(caller, mode)
  validateInput(input)

  const now = (deps.now ?? Date.now)()
  if (!deps.limiter.take(caller.id, now)) {
    throw new CreateProjectError(`Too many projects created from this session (limit ${CREATE_PROJECT_RATE.max} per hour). Ask the user before creating more.`)
  }

  const name = oneLine(input.name)
  const normalized = normalizedProjectName(name)
  const pendingKey = `${workspace.rootPath}\n${normalized}`

  // Idempotent on name: a retry (or a second call for the same project) finds the first
  const clash = loadWorkspaceProjects(workspace.rootPath)
    .find(p => !p.config.archivedAt && normalizedProjectName(p.config.name) === normalized)
  if (clash || deps.pendingNames.has(pendingKey)) {
    throw new CreateProjectError(clash
      ? `A project named "${clash.config.name}" already exists (slug: ${clash.config.slug}, id: ${clash.config.id}). Nothing was created. Use that project, or choose a different name if the user wants a second one.`
      : `A project named "${name}" is being created right now. Nothing was created by this call.`)
  }

  // Validate the folder before anything is written
  const dirCtx: WorkingDirectoryContext = { ...deps.directoryContext, mode: 'agent' }
  let validated: ReturnType<typeof validateProjectWorkingDirectory> | undefined
  if (input.workingDirectory !== undefined) {
    try {
      validated = validateProjectWorkingDirectory(input.workingDirectory, dirCtx)
    } catch (error) {
      throw new CreateProjectError(`workingDirectory refused: ${error instanceof Error ? error.message : String(error)} Nothing was created.`)
    }
    if (!validated.exists && !input.createWorkingDirectory) {
      throw new CreateProjectError(`${validated.path} does not exist. Ask the user whether to create it, then call again with createWorkingDirectory: true, or choose an existing folder. Nothing was created.`)
    }
  }

  deps.pendingNames.add(pendingKey)
  const warnings: string[] = []
  let workingDirectory: string | undefined
  let workingDirectoryCreated = false
  try {
    if (validated) {
      try {
        const made = createValidatedWorkingDirectory(validated, dirCtx)
        workingDirectory = made.path
        workingDirectoryCreated = made.created
      } catch (error) {
        const message = error instanceof WorkingDirectoryError ? error.message : String(error)
        throw new CreateProjectError(`workingDirectory refused: ${message} Nothing was bound.`)
      }
    }

    let config
    try {
      config = createProject(workspace.rootPath, {
        name,
        description: input.description?.trim() || undefined,
        details: input.details?.trim() || undefined,
        workingDirectory,
        color: input.color,
      })
    } catch (error) {
      throw new CreateProjectError(`The project record could not be written: ${error instanceof Error ? error.message : String(error)}.${workingDirectoryCreated ? ` The folder ${workingDirectory} was created and is still there.` : ''}`)
    }
    const slug = config.slug
    const folderPath = getProjectPath(workspace.rootPath, slug)
    const assetsPath = getProjectAssetsPath(workspace.rootPath, slug)

    // From here the project exists: problems become warnings
    const savedFiles: string[] = []
    for (const file of input.contextFiles ?? []) {
      try {
        // text only: never a source path an agent chose
        const asset = uploadProjectAsset(workspace.rootPath, slug, { filename: sanitizeAssetFilename(file.filename), text: file.content })
        savedFiles.push(asset.filename)
      } catch (error) {
        warnings.push(`Context file ${JSON.stringify(sanitizeAssetFilename(file.filename))} was not saved: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (input.initialMemory?.trim()) {
      try {
        const who = oneLine(caller.name || caller.id)
        appendProjectMemoryEntry(workspace.rootPath, slug, `${new Date(now).toISOString()} — created by ${who}`, input.initialMemory)
      } catch (error) {
        warnings.push(`The first memory note was not saved: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    let finalMode: 'standard' | 'orchestration' = 'standard'
    let orchestratorSessionId: string | undefined
    if (mode === 'orchestration') {
      try {
        // S11: the stricter of the caller's mode and the workspace default; never the delegation resolver
        const permissionMode = clampPermissionMode(deps.workspaceDefaultPermissionMode, caller.permissionMode)
        const started = await deps.orchestration.ensureOrchestratorSession(workspace.id, workspace.rootPath, slug, {
          permissionMode,
          llmConnection: caller.llmConnection,
          model: caller.model,
          thinkingLevel: caller.thinkingLevel,
          isPrivate: false,
        })
        finalMode = 'orchestration'
        orchestratorSessionId = started.sessionId
      } catch (error) {
        warnings.push(`The project was created in standard mode: the orchestrator could not be started (${error instanceof Error ? error.message : String(error)}). The user can switch orchestration on in the project's settings.`)
      }
    }

    deps.broadcast()
    return {
      id: config.id,
      slug,
      name: config.name,
      folderPath,
      assetsPath,
      ...(workingDirectory ? { workingDirectory } : {}),
      workingDirectoryCreated,
      mode: finalMode,
      ...(orchestratorSessionId ? { orchestratorSessionId } : {}),
      contextFiles: savedFiles,
      warnings,
    }
  } finally {
    deps.pendingNames.delete(pendingKey)
  }
}
