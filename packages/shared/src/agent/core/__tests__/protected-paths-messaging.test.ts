/**
 * WhatsApp linked-device (Baileys) keys live at `workspaces/<id>/messaging/whatsapp-auth/`, under the
 * otherwise readable `workspaces/` entry, and in the legacy `<workspace root>/messaging/` of a
 * workspace outside the config dir. Agent reads must be refused there; the rest of a workspace stays readable.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProtectedReadPaths, isProtectedReadPath } from '../protected-paths.ts';
import { isAgentReadOfProtectedPath } from '../current-protected-paths.ts';

let dir: string;
let config: string;
let legacyRoot: string;
const savedEnv = process.env.CRAFT_CONFIG_DIR;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'craft-protected-wa-')));
  config = join(dir, 'config');
  legacyRoot = join(dir, 'legacy-ws');
  mkdirSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth'), { recursive: true });
  mkdirSync(join(config, 'workspaces', 'ws1', 'sessions'), { recursive: true });
  mkdirSync(join(legacyRoot, 'messaging', 'whatsapp-auth'), { recursive: true });
  writeFileSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), 'dummy');
  writeFileSync(join(config, 'workspaces', 'ws1', 'messaging', 'bindings.json'), '[]');
  writeFileSync(join(config, 'workspaces', 'ws1', 'notes.md'), 'note');
  writeFileSync(join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'), 'dummy');
  writeFileSync(join(legacyRoot, 'notes.md'), 'note');
  writeFileSync(join(config, 'config.json'), JSON.stringify({ workspaces: [{ id: 'legacy', name: 'legacy', rootPath: legacyRoot }] }));
  process.env.CRAFT_CONFIG_DIR = config;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});

describe('WhatsApp auth state is protected', () => {
  it('getProtectedReadPaths lists workspaces/<id>/messaging/whatsapp-auth for every workspace dir and each given root', () => {
    mkdirSync(join(config, 'workspaces', 'ws2'));
    const paths = getProtectedReadPaths({ configDir: config, workspaceRoots: [legacyRoot] });
    expect(paths).toContain(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth'));
    expect(paths).toContain(join(config, 'workspaces', 'ws2', 'messaging', 'whatsapp-auth'));
    expect(paths).toContain(join(legacyRoot, 'messaging', 'whatsapp-auth'));
    // the rest of the workspace stays out of the list
    expect(paths).not.toContain(join(config, 'workspaces'));
    expect(paths).not.toContain(join(config, 'workspaces', 'ws1'));
    expect(paths).not.toContain(join(config, 'workspaces', 'ws1', 'messaging'));
  });

  it('does not fail without a workspaces dir or workspace roots', () => {
    rmSync(join(config, 'workspaces'), { recursive: true });
    expect(() => getProtectedReadPaths({ configDir: config })).not.toThrow();
  });

  it('refuses the keys and allows the rest of the workspace (isProtectedReadPath)', () => {
    const protectedPaths = getProtectedReadPaths({ configDir: config, workspaceRoots: [legacyRoot] });
    for (const p of [
      join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'),
      join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'pre-key-9.json'), // not created yet
      join(config, 'workspaces', 'ws1', 'sessions', '..', 'messaging', 'whatsapp-auth', 'creds.json'),
      join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'),
    ]) {
      expect(isProtectedReadPath(p, protectedPaths)).toBe(true);
    }
    for (const p of [
      join(config, 'workspaces', 'ws1', 'notes.md'),
      join(config, 'workspaces', 'ws1', 'messaging', 'bindings.json'),
      join(legacyRoot, 'notes.md'),
    ]) {
      expect(isProtectedReadPath(p, protectedPaths)).toBe(false);
    }
  });

  it('refuses a symlink to the keys', () => {
    const link = join(dir, 'link-to-creds');
    symlinkSync(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'), link);
    expect(isProtectedReadPath(link, getProtectedReadPaths({ configDir: config }))).toBe(true);
  });

  it('isAgentReadOfProtectedPath (the agent read check) covers both locations, workspaces read from config.json', () => {
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'ws1', 'notes.md'))).toBe(false);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'notes.md'))).toBe(false);
  });

  it('a missing or malformed config.json only drops the legacy locations', () => {
    writeFileSync(join(config, 'config.json'), '{not json');
    expect(isAgentReadOfProtectedPath(join(config, 'workspaces', 'ws1', 'messaging', 'whatsapp-auth', 'creds.json'))).toBe(true);
    expect(isAgentReadOfProtectedPath(join(legacyRoot, 'notes.md'))).toBe(false);
  });
});
