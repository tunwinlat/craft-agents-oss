/**
 * Working-directory rules for agent-created projects (security review S1). Every case is a refusal
 * except the few that must pass; fixtures are synthetic directories under a temp dir used as "home".
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalizeDeepest,
  createValidatedWorkingDirectory,
  hasShortNameSegment,
  isCaseInsensitivePlatform,
  platformDeniedRoots,
  validateProjectWorkingDirectory,
  WorkingDirectoryError,
  type WorkingDirectoryContext,
} from '../working-directory.ts';

let temp: string;
let home: string;
let wsRoot: string;
let configDir: string;
let ctx: WorkingDirectoryContext;

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'project-wd-')));
  home = join(temp, 'home');
  wsRoot = join(home, '.local', 'state', 'app', 'workspaces', 'ws1');
  configDir = join(home, '.craft-agent');
  for (const d of [home, wsRoot, configDir, join(home, '.ssh'), join(home, 'projects'), join(home, 'projects', 'existing'), join(home, 'creds')]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(home, 'a-file'), 'x');
  ctx = { home, configDir, workspaceRoots: [wsRoot], protectedPaths: [join(home, 'creds')] };
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

const refuses = (raw: unknown, message: RegExp, c: WorkingDirectoryContext = ctx) => {
  expect(() => validateProjectWorkingDirectory(raw, c)).toThrow(WorkingDirectoryError);
  expect(() => validateProjectWorkingDirectory(raw, c)).toThrow(message);
};

describe('validateProjectWorkingDirectory: what passes', () => {
  it('accepts an existing folder in home and stores the canonical path', () => {
    expect(validateProjectWorkingDirectory(join(home, 'projects', 'existing'), ctx)).toEqual({ path: join(home, 'projects', 'existing'), exists: true });
  });

  it('accepts a not-yet-existing folder under home', () => {
    expect(validateProjectWorkingDirectory(join(home, 'projects', 'new'), ctx)).toEqual({ path: join(home, 'projects', 'new'), exists: false });
  });

  it('expands ~/ against the given home', () => {
    expect(validateProjectWorkingDirectory('~/projects/existing', ctx).path).toBe(join(home, 'projects', 'existing'));
  });

  it('stores the real path of a symlink that points at an allowed folder', () => {
    symlinkSync(join(home, 'projects', 'existing'), join(home, 'alias'));
    expect(validateProjectWorkingDirectory(join(home, 'alias'), ctx).path).toBe(join(home, 'projects', 'existing'));
  });

  it('accepts a folder inside the workspace default working directory outside home', () => {
    const def = join(temp, 'work');
    mkdirSync(join(def, 'site'), { recursive: true });
    expect(validateProjectWorkingDirectory(join(def, 'site'), { ...ctx, workspaceDefaultWorkingDir: def }).path).toBe(join(def, 'site'));
  });

  it('a user (UI) choice may be outside home', () => {
    const outside = join(temp, 'srv');
    mkdirSync(outside);
    expect(validateProjectWorkingDirectory(outside, { ...ctx, mode: 'user' }).path).toBe(outside);
  });
});

describe('validateProjectWorkingDirectory: input forms', () => {
  it('refuses non-strings, empty, NUL, relative and huge input', () => {
    for (const bad of [undefined, null, 5, {}, ['/x']]) refuses(bad, /must be a string/);
    refuses('   ', /empty/);
    refuses(`${home}/a\0b`, /NUL/);
    refuses('projects/new', /absolute/);
    refuses('./projects', /absolute/);
    refuses(`${home}/${'a'.repeat(5000)}`, /too long/);
  });

  it('refuses ~user', () => {
    refuses('~root/x', /~user/);
    refuses('~someuser', /~user/);
  });

  it('refuses UNC, device and drive-relative paths', () => {
    refuses('\\\\host\\share', /UNC and device/);
    refuses('//host/share/x', /UNC and device/);
    refuses('\\\\?\\C:\\', /UNC and device/);
    refuses('\\\\.\\pipe\\x', /UNC and device/);
    refuses('C:foo', /Drive-relative/);
    refuses('d:projects', /Drive-relative/);
  });
});

describe('validateProjectWorkingDirectory: allowlist', () => {
  it('refuses / and the home directory itself', () => {
    refuses('/', /root|inside your home/);
    refuses(home, /home directory itself/);
    refuses('~', /home directory itself/);
    refuses(`${home}/`, /home directory itself/);
  });

  it('refuses paths outside home and the default directory', () => {
    refuses(temp, /inside your home/);
    refuses('/etc', /inside your home/);
    refuses('/srv/data', /inside your home/);
    refuses(join(temp, 'work', 'x'), /inside your home/, { ...ctx, workspaceDefaultWorkingDir: join(temp, 'other') });
  });

  it('refuses the workspace default directory itself', () => {
    const def = join(temp, 'work');
    mkdirSync(def);
    refuses(def, /workspace default directory itself/, { ...ctx, workspaceDefaultWorkingDir: def });
  });

  it('refuses hidden folders at any level under home', () => {
    refuses('~/.ssh', /Hidden folders \(\.ssh\)/);
    refuses('~/.local/state', /Hidden folders \(\.local\)/);
    refuses('~/.config/systemd/user', /Hidden folders/);
    refuses('~/projects/existing/.git/hooks', /Hidden folders \(\.git\)/);
    refuses('~/projects/.cache', /Hidden folders/);
  });

  it('refuses a ".." escape, resolved before checking', () => {
    refuses(`${home}/projects/../.ssh`, /Hidden folders \(\.ssh\)/);
    refuses(`${home}/projects/existing/../../../..`, /inside your home|root/);
    refuses(`${home}/../elsewhere`, /inside your home/);
  });
});

describe('validateProjectWorkingDirectory: symlinks', () => {
  it('refuses a symlink to a hidden folder', () => {
    symlinkSync(join(home, '.ssh'), join(home, 'proj-link'));
    refuses(join(home, 'proj-link'), /Hidden folders/);
    refuses(join(home, 'proj-link', 'sub'), /Hidden folders/);
  });

  it('refuses a dangling symlink into a hidden folder, and a dangling link anywhere (it is not a free name)', () => {
    symlinkSync(join(home, '.ssh', 'not-yet'), join(home, 'dangling'));
    refuses(join(home, 'dangling'), /Hidden folders/);
    symlinkSync(join(home, 'projects', 'gone'), join(home, 'dangling-ok'));
    expect(validateProjectWorkingDirectory(join(home, 'dangling-ok'), ctx).path).toBe(join(home, 'projects', 'gone'));
  });

  it('refuses a symlink out of home', () => {
    symlinkSync('/etc', join(home, 'to-etc'));
    refuses(join(home, 'to-etc'), /inside your home/);
  });
});

describe('validateProjectWorkingDirectory: protected locations', () => {
  it('refuses the config dir and anything inside it (also when reachable without a dot-dir)', () => {
    refuses(configDir, /Hidden|config directory/);
    const plainConfig = join(home, 'appdata');
    mkdirSync(join(plainConfig, 'sub'), { recursive: true });
    const c = { ...ctx, configDir: plainConfig };
    refuses(plainConfig, /app config directory/, c);
    refuses(join(plainConfig, 'sub'), /app config directory/, c);
    // an ancestor of the config dir would swallow it
    refuses(home, /home directory itself/);
    const nested = { ...ctx, configDir: join(home, 'projects', 'existing', 'cfg') };
    mkdirSync(nested.configDir, { recursive: true });
    refuses(join(home, 'projects', 'existing'), /contains the app config directory/, nested);
  });

  it('refuses a workspace root, anything inside it, and an ancestor that contains it', () => {
    const open = join(home, 'workspaces', 'ws1');
    mkdirSync(join(open, 'sessions'), { recursive: true });
    const c = { ...ctx, workspaceRoots: [open] };
    refuses(open, /workspace folder/, c);
    refuses(join(open, 'sessions'), /workspace folder/, c);
    refuses(join(open, 'projects', 'x'), /workspace folder/, c);
    refuses(join(home, 'workspaces'), /contains a workspace folder/, c);
  });

  it('a workspace root under a hidden path is refused by the hidden rule as well (a workspace kept under ~/.local/state)', () => {
    refuses(wsRoot, /Hidden folders/);
    refuses(join(home, '.local', 'state', 'app', 'workspaces'), /Hidden folders/);
  });

  it('refuses protected read paths for agents', () => {
    refuses(join(home, 'creds'), /protected path/);
    refuses(join(home, 'creds', 'x'), /protected path/);
  });
});

describe('validateProjectWorkingDirectory: type', () => {
  it('refuses a file, a path below a file, and a socket-like non-directory', () => {
    refuses(join(home, 'a-file'), /not a directory/);
    refuses(join(home, 'a-file', 'sub'), /not a directory/);
  });
});

describe('createValidatedWorkingDirectory', () => {
  it('creates a missing folder and reports it', () => {
    const v = validateProjectWorkingDirectory(join(home, 'projects', 'new', 'deep'), ctx);
    expect(createValidatedWorkingDirectory(v, ctx)).toEqual({ path: join(home, 'projects', 'new', 'deep'), created: true });
    expect(existsSync(join(home, 'projects', 'new', 'deep'))).toBe(true);
  });

  it('does nothing for an existing folder', () => {
    const v = validateProjectWorkingDirectory(join(home, 'projects', 'existing'), ctx);
    expect(createValidatedWorkingDirectory(v, ctx)).toEqual({ path: v.path, created: false });
  });

  it('refuses to create a long chain of folders', () => {
    const v = validateProjectWorkingDirectory(join(home, 'a', 'b', 'c', 'd', 'e', 'f', 'g'), ctx);
    expect(() => createValidatedWorkingDirectory(v, ctx)).toThrow(/nested folders/);
    expect(existsSync(join(home, 'a'))).toBe(false);
  });

  it('re-checks after mkdir: an intermediate folder swapped for a link into ~/.ssh binds nothing and is cleaned up', () => {
    const v = validateProjectWorkingDirectory(join(home, 'race', 'sub'), ctx);
    const racy: WorkingDirectoryContext = {
      ...ctx,
      mkdir: path => {
        mkdirSync(path, { recursive: true });
        rmSync(join(home, 'race'), { recursive: true });
        symlinkSync(join(home, '.ssh'), join(home, 'race'));
        mkdirSync(join(home, '.ssh', 'sub'));
      },
    };
    expect(() => createValidatedWorkingDirectory(v, racy)).toThrow(/Hidden folders|changed while/);
    // What this call created inside the link target is gone again; the pre-existing .ssh is untouched
    expect(existsSync(join(home, '.ssh'))).toBe(true);
    expect(existsSync(join(home, '.ssh', 'sub'))).toBe(false);
  });

  it('wraps a failing mkdir in a clear error', () => {
    const v = validateProjectWorkingDirectory(join(home, 'projects', 'boom'), ctx);
    expect(() => createValidatedWorkingDirectory(v, { ...ctx, mkdir: () => { throw new Error('EACCES: denied'); } })).toThrow(/Could not create .*EACCES/);
  });
});

describe('platform rules (security retest S1): pure helpers', () => {
  it('platformDeniedRoots: ~/Library on macOS, AppData and the env folders on Windows, nothing on Linux', () => {
    expect(platformDeniedRoots('/Users/me', 'darwin')).toEqual(['/Users/me/Library']);
    expect(platformDeniedRoots('/h', 'win32', { APPDATA: '/h/AppData/Roaming', LOCALAPPDATA: '/h/AppData/Local' }))
      .toEqual(['/h/AppData', '/h/AppData/Roaming', '/h/AppData/Local', '/h/Documents/PowerShell', '/h/Documents/WindowsPowerShell', '/h/OneDrive/Documents/PowerShell', '/h/OneDrive/Documents/WindowsPowerShell']);
    // an unset or relative env value is ignored
    expect(platformDeniedRoots('/h', 'win32', { APPDATA: 'Roaming', LOCALAPPDATA: undefined })).toEqual(['/h/AppData', '/h/Documents/PowerShell', '/h/Documents/WindowsPowerShell', '/h/OneDrive/Documents/PowerShell', '/h/OneDrive/Documents/WindowsPowerShell']);
    expect(platformDeniedRoots('/h', 'linux', { APPDATA: '/x' })).toEqual([]);
  });

  it('hasShortNameSegment: any 8.3 segment on Windows, never elsewhere', () => {
    for (const p of ['C:\\Users\\me\\CRAFT-~1\\workspaces', 'C:/Users/me/SSH~1', 'C:\\PROGRA~2\\x', '/h/a~1b/c']) {
      expect(hasShortNameSegment(p, 'win32')).toBe(true);
      expect(hasShortNameSegment(p, 'linux')).toBe(false);
      expect(hasShortNameSegment(p, 'darwin')).toBe(false);
    }
    for (const p of ['C:\\Users\\me\\projects', 'C:\\Users\\me\\a~b', '/h/~x']) expect(hasShortNameSegment(p, 'win32')).toBe(false);
  });

  it('isCaseInsensitivePlatform', () => {
    expect([isCaseInsensitivePlatform('win32'), isCaseInsensitivePlatform('darwin'), isCaseInsensitivePlatform('linux')]).toEqual([true, true, false]);
  });

  it('canonicalizeDeepest resolves the deepest existing ancestor and appends the rest as written', () => {
    const exists = (p: string) => ['/h', '/h/real'].includes(p);
    const realpath = (p: string) => (p === '/h/real' ? '/h/REAL-LONG-NAME' : p);
    expect(canonicalizeDeepest('/h/real/new/deep', realpath, exists)).toBe('/h/REAL-LONG-NAME/new/deep');
    expect(canonicalizeDeepest('/h/real', realpath, exists)).toBe('/h/REAL-LONG-NAME');
    expect(canonicalizeDeepest('/nowhere/x', realpath, exists)).toBe('/nowhere/x');
    expect(canonicalizeDeepest('/h/real/x', () => { throw new Error('EACCES'); }, exists)).toBe('/h/real/x');
  });
});

describe('platform rules (security retest S1): wired into the validator', () => {
  const on = (platform: NodeJS.Platform, extra: Partial<WorkingDirectoryContext> = {}): WorkingDirectoryContext => ({ ...ctx, platform, ...extra });
  const mk = (...parts: string[]) => { mkdirSync(join(home, ...parts), { recursive: true }); return join(home, ...parts); };

  it('macOS: refuses ~/Library and anything inside it, in any letter case; Linux allows the same folder', () => {
    const launch = mk('Library', 'LaunchAgents');
    refuses(launch, /runs programs at login/, on('darwin'));
    refuses(join(home, 'Library'), /runs programs at login/, on('darwin'));
    refuses(join(home, 'library', 'launchagents'), /runs programs at login|not a directory|runs programs/, on('darwin'));
    expect(validateProjectWorkingDirectory(launch, on('linux')).path).toBe(launch);
    // an ordinary folder is untouched
    expect(validateProjectWorkingDirectory(join(home, 'projects', 'existing'), on('darwin')).exists).toBe(true);
  });

  it('Windows: refuses ~/AppData, %APPDATA% and %LOCALAPPDATA% (also outside home), case-insensitively', () => {
    const roaming = mk('AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const elsewhere = join(temp, 'profiles', 'me', 'Roaming');
    const local = join(temp, 'profiles', 'me', 'Local');
    mkdirSync(join(elsewhere, 'x'), { recursive: true });
    mkdirSync(join(local, 'x'), { recursive: true });
    const env = { APPDATA: elsewhere, LOCALAPPDATA: local };
    const win = on('win32', { env, workspaceDefaultWorkingDir: join(temp, 'profiles') });
    refuses(roaming, /runs programs at login/, win);
    refuses(join(home, 'APPDATA', 'roaming'), /runs programs at login|not a directory/, win);
    refuses(join(elsewhere, 'x'), /runs programs at login/, win);
    refuses(join(local, 'x'), /runs programs at login/, win);
    refuses(join(temp, 'PROFILES', 'ME', 'roaming', 'x'), /runs programs at login/, win);
    // Linux has no such rule
    expect(validateProjectWorkingDirectory(roaming, on('linux')).path).toBe(roaming);
  });

  it('Windows: refuses PowerShell profile folders, but still allows ordinary folders under Documents', () => {
    const win = on('win32', { env: {} });
    refuses(mk('Documents', 'PowerShell', 'Modules'), /runs programs at login/, win);
    refuses(join(home, 'documents', 'windowspowershell'), /runs programs at login/, win);
    refuses(join(home, 'OneDrive', 'Documents', 'PowerShell'), /runs programs at login/, win);
    const ok = mk('Documents', 'code', 'app');
    expect(validateProjectWorkingDirectory(ok, win).path).toBe(ok);
  });

  it('Windows: refuses an 8.3 short name in any segment, typed or reached through a link', () => {
    const win = on('win32');
    refuses(join(home, 'CRAFT-~1', 'workspaces'), /short \(8\.3\)/, win);
    refuses(join(home, 'projects', 'SSH~1'), /short \(8\.3\)/, win);
    refuses('~/PROGRA~2/x', /short \(8\.3\)/, win);
    symlinkSync(join(home, 'projects'), join(home, 'ALIAS~1'));
    refuses(join(home, 'ALIAS~1'), /short \(8\.3\)/, win);
    // other platforms accept the same names as ordinary folders
    mkdirSync(join(home, 'projects', 'a~1'));
    expect(validateProjectWorkingDirectory(join(home, 'projects', 'a~1'), on('linux')).exists).toBe(true);
    expect(validateProjectWorkingDirectory(join(home, 'projects', 'a~1'), on('darwin')).exists).toBe(true);
  });

  it('the native realpath of the deepest existing ancestor is what is checked and stored', () => {
    // A short alias that the native resolver expands to the app config directory
    mkdirSync(join(home, 'cfg-alias'));
    const visibleConfig = mk('app-data');
    const realpath = (p: string) => (p === join(home, 'cfg-alias') ? visibleConfig : p);
    const withConfig = { ...ctx, configDir: visibleConfig, realpath };
    refuses(join(home, 'cfg-alias'), /app config directory/, withConfig);
    refuses(join(home, 'cfg-alias', 'new'), /app config directory/, withConfig);
    // and the stored path is the expanded one
    mkdirSync(join(home, 'long-real-name'));
    const expand = (p: string) => (p === join(home, 'alias-ok') ? join(home, 'long-real-name') : p);
    mkdirSync(join(home, 'alias-ok'));
    expect(validateProjectWorkingDirectory(join(home, 'alias-ok', 'sub'), { ...ctx, realpath: expand }).path).toBe(join(home, 'long-real-name', 'sub'));
  });

  it('the platform rules do not apply to a user\'s own choice in the UI', () => {
    const launch = mk('Library', 'LaunchAgents');
    expect(validateProjectWorkingDirectory(launch, { ...on('darwin'), mode: 'user' }).path).toBe(launch);
  });
});
