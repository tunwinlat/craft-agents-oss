import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_DIR_KNOWN_PROTECTED_ENTRIES, getProtectedReadPaths, isProtectedReadPath, resolveThroughExistingAncestor,
} from '../protected-paths.ts';

// A disposable config dir laid out like a real one (dummy files only).
let dir: string;
let config: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'craft-protected-')));
  config = join(dir, 'config');
  for (const d of ['codex', 'workspaces/ws/sessions/s1/plans', 'workspaces/ws/skills/a', 'docs', 'permissions', 'themes', 'tool-icons', 'logs', 'run']) {
    mkdirSync(join(config, d), { recursive: true });
  }
  for (const f of ['credentials.enc', 'config.json', 'config.json.bak-2026', 'drafts.json', 'preferences.json', 'codex/auth.json', 'docs/sources.md', 'brand-new-secret.json']) {
    writeFileSync(join(config, f), 'dummy');
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('getProtectedReadPaths', () => {
  it('denies every top-level config entry except the readable ones, plus known secrets that do not exist yet', () => {
    const paths = getProtectedReadPaths({ configDir: config, codexHome: join(config, 'codex') });
    for (const name of ['codex', 'credentials.enc', 'config.json', 'config.json.bak-2026', 'drafts.json', 'preferences.json', 'logs', 'run', 'brand-new-secret.json']) {
      expect(paths).toContain(join(config, name));
    }
    for (const name of ['workspaces', 'docs', 'permissions', 'themes', 'tool-icons']) {
      expect(paths).not.toContain(join(config, name));
    }
    expect(paths).toContain(join(config, '.server.lock')); // known, not created yet
    expect(paths).toContain(join(config, 'credentials.enc.legacy-craft-v2.bak')); // migration backups
    expect(paths).toContain(join(config, 'credentials.enc.legacy-craft-v1.bak'));
    expect(CONFIG_DIR_KNOWN_PROTECTED_ENTRIES).toContain('credentials.enc');
    expect(paths).toEqual([...new Set(paths)].sort());
  });

  it('adds a Codex profile outside the config dir and the systemd credentials dir, in literal and real form', () => {
    const real = join(dir, 'real-profile');
    mkdirSync(real);
    const link = join(dir, 'profile-link');
    symlinkSync(real, link);
    const creds = join(dir, 'creds');
    mkdirSync(creds);
    const paths = getProtectedReadPaths({ configDir: config, codexHome: link, credentialsDir: creds });
    expect(paths).toContain(link);
    expect(paths).toContain(real);
    expect(paths).toContain(creds);
  });

  it('covers a symlinked config dir by its real path too', () => {
    const link = join(dir, 'config-link');
    symlinkSync(config, link);
    const paths = getProtectedReadPaths({ configDir: link });
    expect(paths).toContain(join(link, 'credentials.enc'));
    expect(paths).toContain(join(config, 'credentials.enc'));
  });

  it('still protects the known names when the config dir does not exist', () => {
    const missing = join(dir, 'nope');
    const paths = getProtectedReadPaths({ configDir: missing });
    expect(paths).toContain(join(missing, 'credentials.enc'));
    expect(paths).toContain(join(missing, 'codex'));
  });

  it('ignores relative inputs', () => {
    expect(getProtectedReadPaths({ configDir: 'relative/dir', codexHome: 'x' })).toEqual([]);
  });
});

describe('isProtectedReadPath', () => {
  it('matches protected files, directories and anything inside them, not their readable siblings', () => {
    const paths = getProtectedReadPaths({ configDir: config, codexHome: join(config, 'codex') });
    expect(isProtectedReadPath(join(config, 'codex/auth.json'), paths)).toBe(true);
    expect(isProtectedReadPath(join(config, 'credentials.enc'), paths)).toBe(true);
    expect(isProtectedReadPath(join(config, 'logs/new.log'), paths)).toBe(true); // not created yet
    expect(isProtectedReadPath(join(config, 'docs/sources.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces/ws/skills/a'), paths)).toBe(false);
    expect(isProtectedReadPath(config, paths)).toBe(false); // listing the dir itself is allowed
    // `credentials.enc.*` and `config.json.*` are protected by name prefix even when absent
    expect(isProtectedReadPath(join(config, 'credentials.enc.txt'), paths)).toBe(true);
    // a different name in the same dir is not covered by the prefix rule (and is not on disk)
    expect(isProtectedReadPath(join(config, 'credentials.encx'), paths)).toBe(false);
  });

  it('resolves relative paths, dot segments and symlinks to protected files', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    expect(isProtectedReadPath('../credentials.enc', paths, { cwd: join(config, 'docs') })).toBe(true);
    expect(isProtectedReadPath(join(config, 'docs/../credentials.enc'), paths)).toBe(true);
    const link = join(config, 'workspaces/ws/innocent');
    symlinkSync(join(config, 'credentials.enc'), link);
    expect(isProtectedReadPath(link, paths)).toBe(true);
    const dirLink = join(dir, 'outside-link');
    symlinkSync(join(config, 'codex'), dirLink);
    expect(isProtectedReadPath(join(dirLink, 'auth.json'), paths)).toBe(true);
  });

  it('is case-insensitive only where the filesystem usually is', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    const upper = join(config, 'CREDENTIALS.ENC');
    expect(isProtectedReadPath(upper, paths, { platform: 'darwin' })).toBe(true);
    expect(isProtectedReadPath(upper, paths, { platform: 'linux' })).toBe(false);
  });
});

describe('resolveThroughExistingAncestor', () => {
  it('keeps the missing tail on the real path of the nearest existing ancestor', () => {
    const link = join(dir, 'cfg-link');
    symlinkSync(config, link);
    expect(resolveThroughExistingAncestor(join(link, 'a/b.txt'))).toBe(join(config, 'a/b.txt'));
  });
});

describe('extra config dirs and name prefixes', () => {
  it('protects an extra config dir with the same rules, including its codex profile', () => {
    const other = join(dir, 'other-config');
    for (const d of ['codex', 'workspaces/ws/messaging/whatsapp-auth', 'docs']) mkdirSync(join(other, d), { recursive: true });
    writeFileSync(join(other, 'config.json'), 'dummy');
    const paths = getProtectedReadPaths({ configDir: config, extraConfigDirs: [other] });
    for (const name of ['codex', 'config.json', 'credentials.enc', 'logs']) expect(paths).toContain(join(other, name));
    expect(paths).toContain(join(other, 'workspaces', 'ws', 'messaging', 'whatsapp-auth'));
    expect(paths).not.toContain(join(other, 'docs'));
    expect(paths).toContain(join(config, 'config.json'));
  });

  it('refuses absent config.json.* and credentials.enc.* names next to a protected entry, and what is under them', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    for (const name of ['config.json.bak-2099-01-01', 'config.json.tmp', 'credentials.enc.corrupt-9', 'credentials.enc.x/y', 'config.json.d/z']) {
      expect(isProtectedReadPath(join(config, name), paths)).toBe(true);
    }
    expect(isProtectedReadPath(join(config, 'CONFIG.JSON.bak-1'), paths, { platform: 'darwin' })).toBe(true);
  });

  it('leaves similar names elsewhere readable', () => {
    const paths = getProtectedReadPaths({ configDir: config });
    expect(isProtectedReadPath(join(dir, 'config.json.bak'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces', 'ws', 'config.json.bak'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'docs', 'credentials.enc.md'), paths)).toBe(false);
    expect(isProtectedReadPath(join(config, 'workspaces', 'ws', 'notes.md'), paths)).toBe(false);
  });
});
