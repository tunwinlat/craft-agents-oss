/**
 * The protected read paths of this Craft server right now (`protected-paths.ts`): its config dir
 * secrets, the Native Codex profile and the systemd credentials directory. For checks on what an
 * agent asks Craft to read (tool calls, call_llm attachments); Craft's own reads never use this.
 */
import { resolveConfigDir } from '../../config/paths.ts';
import { nativeCodexProfileDir } from '../backend/codex/setup.ts';
import { getProtectedReadPaths, isProtectedReadPath } from './protected-paths.ts';

/** Recomputed per call (one directory listing), so new entries and env changes apply at once. */
export function currentProtectedReadPaths(): string[] {
  const configDir = resolveConfigDir();
  return getProtectedReadPaths({
    configDir,
    codexHome: nativeCodexProfileDir(configDir),
    credentialsDir: process.env.CREDENTIALS_DIRECTORY,
  });
}

/** Whether an agent-requested read of `path` would reach one of them (symlinks and `..` resolved on disk). */
export function isAgentReadOfProtectedPath(path: string, cwd?: string): boolean {
  return isProtectedReadPath(path, currentProtectedReadPaths(), cwd ? { cwd } : {});
}
