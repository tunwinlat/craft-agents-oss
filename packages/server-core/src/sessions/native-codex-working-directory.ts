import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

interface NativeCodexWorkspaceOptions {
  /** Caller-level Craft selection, not a path supplied by a model or MCP tool. */
  workingDirectory?: string
  /** Absolute directories explicitly approved by the host operator. Never derive this from the prompt. */
  approvedRoots: readonly string[]
  /** Craft state, native Codex profile, and other paths that must never reach a native tool sandbox. */
  protectedRoots: readonly string[]
}

function contains(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/** Return only an approved canonical working directory. Never fall back to the beta fixture or home. */
export async function resolveNativeCodexWorkingDirectory(options: NativeCodexWorkspaceOptions): Promise<string> {
  if (!options.workingDirectory || !isAbsolute(options.workingDirectory) || options.approvedRoots.length === 0) {
    throw new Error('Choose an approved read-only working directory for Native Codex.')
  }
  try {
    const candidate = await realpath(options.workingDirectory)
    if (!(await lstat(candidate)).isDirectory()) throw new Error('Invalid working directory')
    const approved = await Promise.all(options.approvedRoots.map(async root => {
      if (!isAbsolute(root) || !(await lstat(root)).isDirectory()) throw new Error('Invalid approved root')
      return realpath(root)
    }))
    const protectedRoots = await Promise.all(options.protectedRoots.map(async root => {
      if (!isAbsolute(root)) throw new Error('Invalid protected root')
      return realpath(root)
    }))
    if (!approved.some(root => contains(root, candidate)) ||
        protectedRoots.some(root => contains(root, candidate) || contains(candidate, root))) {
      throw new Error('Unexpected mounted path')
    }
    return candidate
  } catch {
    // Do not reveal protected or denied host paths to the chat.
    throw new Error('The selected working directory is not approved for Native Codex.')
  }
}
