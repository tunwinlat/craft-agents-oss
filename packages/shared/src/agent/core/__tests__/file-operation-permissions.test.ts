/**
 * Deletes and moves (Codex patches, `fileOperation`) in Ask and Guarded mode, and the Guarded
 * "inside the project" check following symlinks. Follow-ups to #17.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver } from '../../mode-manager.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { applyGuardedModeCheck, getGuardedModeCall, type GuardedModeCall, type GuardedModeCheck } from '../guarded-mode.ts';
import { getFileWriteRememberKey } from '../permission-remember.ts';
import { shouldPromptInAskMode, type FileOperation, type PreToolUseInput } from '../pre-tool-use.ts';

const SESSION = 'file-operation-permissions-test';
const originalConfigDir = process.env.CRAFT_CONFIG_DIR;
let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'file-op-perms-')));
  mkdirSync(join(dir, 'config', 'permissions'), { recursive: true });
  writeFileSync(join(dir, 'config', 'permissions', 'default.json'), JSON.stringify({
    version: '2026-09-27', allowedBashPatterns: [], allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
  }));
  process.env.CRAFT_CONFIG_DIR = join(dir, 'config');
  permissionsConfigCache.clear();
  for (const sub of ['project', 'outside', 'workspace', 'plans', 'data']) mkdirSync(join(dir, sub));
  cleanupModeState(SESSION);
  initializeModeState(SESSION, 'guarded');
  setGuardedModeActiveResolver(() => true);
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = originalConfigDir;
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
  setGuardedModeActiveResolver(null);
  rmSync(dir, { recursive: true, force: true });
});

function ctx(toolName: string, input: Record<string, unknown>, fileOperation?: FileOperation): PreToolUseInput {
  return {
    toolName,
    input,
    sessionId: SESSION,
    permissionMode: 'guarded',
    workspaceRootPath: join(dir, 'workspace'),
    workspaceId: 'ws',
    workingDirectory: join(dir, 'project'),
    plansFolderPath: join(dir, 'plans'),
    dataFolderPath: join(dir, 'data'),
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: false,
    permissionManager: { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false },
    ...(fileOperation && { fileOperation }),
  };
}

/** A permission manager that has remembered exactly `keys`. */
function remembering(...keys: string[]) {
  return { isCommandWhitelisted: (key: string) => keys.includes(key), getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false };
}

describe('Ask: deletes and move sources are never covered by "Always Allow"', () => {
  const context = () => ({ workspaceRootPath: join(dir, 'workspace'), activeSourceSlugs: [] });

  it('after "Always Allow" for Edit <dir>/a, a delete of <dir>/b still prompts with the delete text and no remember key', () => {
    const a = join(dir, 'project', 'a.ts');
    const b = join(dir, 'project', 'b.ts');
    const manager = remembering(getFileWriteRememberKey(a));
    expect(shouldPromptInAskMode('Edit', { file_path: b }, manager, context())).toBeNull(); // same folder: remembered
    expect(shouldPromptInAskMode('Edit', { file_path: b }, manager, context(), undefined, undefined, { kind: 'delete' })).toEqual({
      promptType: 'file_write', description: `Delete: ${b}`, command: b, remember: undefined,
    });
  });

  it('the source of a move prompts and is not rememberable; the destination is a write', () => {
    const src = join(dir, 'project', 'a.ts');
    const dest = join(dir, 'project', 'b.ts');
    const manager = remembering(getFileWriteRememberKey(src));
    expect(shouldPromptInAskMode('Edit', { file_path: src }, manager, context(), undefined, undefined, { kind: 'move-from', to: dest }))
      .toMatchObject({ description: `Move: ${src} → ${dest}`, remember: undefined });
    // The destination is a write into an approved folder.
    expect(shouldPromptInAskMode('Write', { file_path: dest }, manager, context(), undefined, undefined, { kind: 'move-to', from: src })).toBeNull();
    // Not approved: it prompts with the move text and may be remembered as a write.
    expect(shouldPromptInAskMode('Write', { file_path: dest }, remembering(), context(), undefined, undefined, { kind: 'move-to', from: src }))
      .toMatchObject({ description: `Move: ${src} → ${dest}`, remember: { kind: 'command', key: getFileWriteRememberKey(dest) } });
  });

  it('plain writes keep their prompt and folder key', () => {
    const file = join(dir, 'project', 'a.ts');
    expect(shouldPromptInAskMode('Edit', { file_path: file }, remembering(), context())).toEqual({
      promptType: 'file_write', description: `Edit: ${file}`, command: file, remember: { kind: 'command', key: getFileWriteRememberKey(file) },
    });
  });
});

describe('Guarded: deletes and moves inside the project are checked', () => {
  it('a plain write inside the project is not checked; a delete or move there is, with the operation in its arguments', () => {
    const a = join(dir, 'project', 'a.ts');
    const b = join(dir, 'project', 'b.ts');
    expect(getGuardedModeCall('Edit', { file_path: a }, ctx('Edit', {}))).toBeNull();
    expect(getGuardedModeCall('Edit', { file_path: a }, ctx('Edit', {}, { kind: 'delete' }))).toEqual({
      toolName: 'Edit', promptType: 'file_write', description: `Delete: ${a}`, command: a,
      arguments: { file_path: a, operation: 'delete' }, workingDirectory: join(dir, 'project'),
    });
    expect(getGuardedModeCall('Edit', { file_path: a }, ctx('Edit', {}, { kind: 'move-from', to: b }))).toMatchObject({
      description: `Move: ${a} → ${b}`, arguments: { file_path: a, operation: 'move', from: a, to: b },
    });
    expect(getGuardedModeCall('Write', { file_path: b }, ctx('Write', {}, { kind: 'move-to', from: a }))).toMatchObject({
      description: `Move: ${a} → ${b}`, arguments: { file_path: b, operation: 'move', from: a, to: b },
    });
    // The same goes for the session folders.
    const plan = join(dir, 'plans', 'p.md');
    expect(getGuardedModeCall('Write', { file_path: plan }, ctx('Write', {}))).toBeNull();
    expect(getGuardedModeCall('Edit', { file_path: plan }, ctx('Edit', {}, { kind: 'delete' }))).toMatchObject({ arguments: { operation: 'delete' } });
  });

  it('a delete outside the project always asks, without the model, and says it deletes', () => {
    const file = join(dir, 'outside', 'x');
    expect(getGuardedModeCall('Edit', { file_path: file }, ctx('Edit', {}, { kind: 'delete' }))).toMatchObject({
      description: `Delete: ${file}`, alwaysAsk: 'outside_workspace',
    });
  });

  it('the check sees the operation, and a flagged delete becomes a prompt that says so', async () => {
    const file = join(dir, 'project', 'a.ts');
    const seen: GuardedModeCall[] = [];
    const check: GuardedModeCheck = { isActive: () => true, check: async call => { seen.push(call); return { risks: ['irreversible'] }; } };
    const result = await applyGuardedModeCheck({ type: 'allow' }, ctx('Edit', { file_path: file }, { kind: 'delete' }), check);
    expect(seen.map(call => call.arguments)).toEqual([{ file_path: file, operation: 'delete' }]);
    expect(result).toMatchObject({ type: 'prompt', promptType: 'file_write', description: `Guarded mode (hard to undo) · Delete: ${file}`, command: file });
    // A plain in-project edit still runs without asking the model.
    expect(await applyGuardedModeCheck({ type: 'allow' }, ctx('Edit', { file_path: file }), check)).toEqual({ type: 'allow' });
    expect(seen).toHaveLength(1);
  });
});

describe('Guarded: "inside the project" follows symlinks', () => {
  it('a symlink inside the working directory, plans or data folder that points outside counts as outside', () => {
    for (const folder of ['project', 'plans', 'data']) {
      symlinkSync(join(dir, 'outside'), join(dir, folder, 'link'));
      const viaLink = join(dir, folder, 'link', 'x.txt');
      expect(getGuardedModeCall('Write', { file_path: viaLink }, ctx('Write', {}))).toMatchObject({ alwaysAsk: 'outside_workspace' });
      // A new file in a folder that does not exist yet, under the link, is outside too.
      expect(getGuardedModeCall('Write', { file_path: join(dir, folder, 'link', 'new', 'y.txt') }, ctx('Write', {}))).toMatchObject({ alwaysAsk: 'outside_workspace' });
      // A symlinked file pointing outside.
      writeFileSync(join(dir, 'outside', `${folder}.rc`), '');
      symlinkSync(join(dir, 'outside', `${folder}.rc`), join(dir, folder, 'rc'));
      expect(getGuardedModeCall('Edit', { file_path: join(dir, folder, 'rc') }, ctx('Edit', {}))).toMatchObject({ alwaysAsk: 'outside_workspace' });
    }
  });

  it('a symlink that stays inside, a working directory reached through a link, and a folder not created yet are inside', () => {
    mkdirSync(join(dir, 'project', 'src'));
    symlinkSync(join(dir, 'project', 'src'), join(dir, 'project', 'alias'));
    expect(getGuardedModeCall('Write', { file_path: join(dir, 'project', 'alias', 'a.ts') }, ctx('Write', {}))).toBeNull();

    symlinkSync(join(dir, 'project'), join(dir, 'project-link'));
    const linked = { ...ctx('Write', {}), workingDirectory: join(dir, 'project-link') };
    expect(getGuardedModeCall('Write', { file_path: join(dir, 'project', 'a.ts') }, linked)).toBeNull();
    expect(getGuardedModeCall('Write', { file_path: join(dir, 'project-link', 'a.ts') }, linked)).toBeNull();

    const notYet = { ...ctx('Write', {}), plansFolderPath: join(dir, 'sessions', 's1', 'plans') };
    expect(getGuardedModeCall('Write', { file_path: join(dir, 'sessions', 's1', 'plans', 'p.md') }, notYet)).toBeNull();
  });
});
