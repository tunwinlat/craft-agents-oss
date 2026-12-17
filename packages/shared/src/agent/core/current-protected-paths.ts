/**
 * The protected read paths of this Craft server right now (`protected-paths.ts`): its config dir
 * secrets, the Native Codex profile and the systemd credentials directory. For checks on what an
 * agent asks Craft to read (tool calls, call_llm attachments); Craft's own reads never use this.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConfigDir } from '../../config/paths.ts';
import { expandPath } from '../../utils/paths.ts';
import { nativeCodexProfileDir } from '../backend/codex/setup.ts';
import { getProtectedReadPaths, isProtectedReadPath } from './protected-paths.ts';

/**
 * Registered workspace roots, read straight from the config file. Not `getWorkspaces()`: this runs
 * on every protected-path check and must not load workspace configs or create folders.
 */
export function registeredWorkspaceRoots(configDir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf-8')) as { workspaces?: Array<{ rootPath?: unknown }> };
    return (Array.isArray(parsed.workspaces) ? parsed.workspaces : [])
      .map(w => (typeof w?.rootPath === 'string' ? expandPath(w.rootPath) : ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Recomputed per call (one directory listing), so new entries and env changes apply at once. */
export function currentProtectedReadPaths(): string[] {
  const configDir = resolveConfigDir();
  return getProtectedReadPaths({
    configDir,
    codexHome: nativeCodexProfileDir(configDir),
    credentialsDir: process.env.CREDENTIALS_DIRECTORY,
    workspaceRoots: registeredWorkspaceRoots(configDir),
  });
}

/** Whether an agent-requested read of `path` would reach one of them (symlinks and `..` resolved on disk). */
export function isAgentReadOfProtectedPath(path: string, cwd?: string): boolean {
  return isProtectedReadPath(path, currentProtectedReadPaths(), cwd ? { cwd } : {});
}
