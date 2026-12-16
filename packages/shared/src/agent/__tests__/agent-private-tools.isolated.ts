import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
const configDir = mkdtempSync(join(tmpdir(), 'agent-private-config-'));
process.env.CRAFT_CONFIG_DIR = configDir;
copyFileSync(join(import.meta.dir, '../../../../../apps/electron/resources/config-defaults.json'), join(configDir, 'config-defaults.json'));
afterAll(() => rmSync(configDir, { recursive: true, force: true }));

const { collectEvents, createMockBackendConfig, createMockSession, createMockWorkspace } = await import('./test-utils.ts');

const realSdk = await import('@anthropic-ai/claude-agent-sdk');
let runHook: (options: Options) => Promise<void>;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...realSdk,
  query: ({ options }: { options: Options }) => (async function* () {
    await runHook(options);
    yield {
      type: 'result', subtype: 'success', session_id: 'sdk-test', result: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    };
  })(),
}));

const { ClaudeAgent } = await import('../claude-agent.ts');
const { PiAgent } = await import('../pi-agent.ts');

let root: string;
let privateDir: string;
let project: string;
let projectFile: string;
let privateFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'private-tools-'));
  privateDir = join(root, 'sessions', 'private');
  project = join(root, 'project');
  for (const folder of [privateDir, project, join(root, 'sessions', 'private-public')]) mkdirSync(folder, { recursive: true });
  projectFile = join(project, 'public.txt');
  privateFile = join(privateDir, 'transcript.txt');
  writeFileSync(projectFile, 'synthetic public file');
  writeFileSync(privateFile, 'synthetic private file');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function config(getPrivateToolFolders: () => Promise<readonly string[]>) {
  return createMockBackendConfig({
    workspace: createMockWorkspace({ rootPath: root }),
    session: createMockSession({ workspaceRootPath: root, workingDirectory: project, sdkCwd: project, permissionMode: 'allow-all' }),
    getPrivateToolFolders,
    skipConfigWatcher: true,
  });
}

function deniedCalls(searchTool: string) {
  const paths = [privateFile, relative(project, privateFile)];
  if (process.platform !== 'win32') {
    const child = join(privateDir, 'child');
    const alias = join(project, 'linked');
    mkdirSync(child);
    symlinkSync(child, alias, 'dir');
    paths.push(alias + '/../transcript.txt');
  }
  return [
    ...paths.map(path => ['Read', { file_path: path, path }] as const),
    ['Grep', { path: privateDir, pattern: 'synthetic' }],
    [searchTool, { path: privateDir, pattern: '*.txt' }],
    ['Write', { file_path: join(privateDir, 'new.txt'), path: join(privateDir, 'new.txt'), content: 'fixture' }],
  ] as const;
}

test('Claude pre-tool hook denies protected file operations and accepts public and authorized reads/searches', async () => {
  let protectedFolders = [privateDir];
  const denied = deniedCalls('Glob');
  const results: unknown[] = [];
  runHook = async (options) => {
    const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(hook).toBeDefined();
    let id = 0;
    const call = (tool_name: string, tool_input: unknown) => hook!({
      hook_event_name: 'PreToolUse', session_id: 'sdk-test', transcript_path: privateFile,
      cwd: project, tool_name, tool_input, tool_use_id: String(++id),
    }, String(id), { signal: new AbortController().signal });

    for (const [name, input] of denied) results.push(await call(name, input));
    results.push(await call('Glob', { path: root, pattern: '**/*.txt' }));
    results.push(await call('Read', { file_path: projectFile }));
    results.push(await call('Grep', { path: join(root, 'sessions', 'private-public'), pattern: 'public' }));
    protectedFolders = [];
    results.push(await call('Read', { file_path: privateFile }));
    results.push(await call('Glob', { path: privateDir, pattern: '*.txt' }));
  };
  const agent = new ClaudeAgent(config(async () => protectedFolders));
  try {
    const events = await collectEvents(agent.chat('Test local file permissions'));
    expect(events.filter(event => event.type === 'error' || event.type === 'typed_error')).toEqual([]);
    const deniedCount = denied.length + 1;
    expect(results).toHaveLength(deniedCount + 4);
    for (const result of results.slice(0, deniedCount)) {
      expect(result).toMatchObject({ decision: 'block', reason: expect.stringMatching(/private session/i) });
    }
    for (const result of results.slice(deniedCount)) expect(result).toMatchObject({ continue: true });
  } finally {
    agent.destroy();
  }
});

test('Pi subprocess permission bridge denies private paths and allows scoped public and authorized tools', async () => {
  let protectedFolders = [privateDir];
  const agent = new PiAgent({ ...config(async () => protectedFolders), provider: 'pi' });
  const sent: Array<{ action: string; reason?: string }> = [];
  const bridge = agent as unknown as {
    send(message: { action: string; reason?: string }): void;
    handlePreToolUseRequest(req: { requestId: string; toolName: string; input: Record<string, unknown> }): Promise<void>;
  };
  bridge.send = (message) => { sent.push(message); };
  const call = async (toolName: string, input: Record<string, unknown>) => {
    await bridge.handlePreToolUseRequest({ requestId: String(sent.length), toolName, input });
    return sent.at(-1);
  };
  try {
    for (const [name, input] of deniedCalls('Find')) {
      expect(await call(name, input)).toMatchObject({ action: 'block', reason: expect.stringContaining('Private session files') });
    }
    expect(await call('Read', { path: '@' + pathToFileURL(privateFile).href }))
      .toMatchObject({ action: 'block' });
    expect(await call('Find', { path: root, pattern: '*.txt' })).toMatchObject({ action: 'block' });
    expect(await call('Ls', { path: join(root, 'sessions') })).toMatchObject({ action: 'block' });
    expect((await call('Read', { path: projectFile }))?.action).toMatch(/allow|modify/);
    expect((await call('Find', { path: join(root, 'sessions', 'private-public'), pattern: '*.txt' }))?.action).toMatch(/allow|modify/);
    protectedFolders = [];
    expect((await call('Read', { path: privateFile }))?.action).toMatch(/allow|modify/);
    expect((await call('Find', { path: privateDir, pattern: '*.txt' }))?.action).toMatch(/allow|modify/);
  } finally {
    agent.destroy();
  }
});

test.skipIf(process.platform === 'win32')('Claude and Pi file checks account for symlink aliases and physical parent traversal', async () => {
  const { privateToolDenial } = await import('../core/private-tool-access.ts');
  const alias = join(project, 'alias');
  mkdirSync(join(privateDir, 'child'));
  symlinkSync(join(privateDir, 'child'), alias, 'dir');
  const check = (toolName: string, input: Record<string, unknown>, pi: boolean) =>
    privateToolDenial(async () => [privateDir], { toolName, input, cwd: project, sessionDir: project, mode: 'allow-all', pi });

  for (const pi of [false, true]) {
    // Leave the literal .. intact so resolution also has to account for the link target.
    expect(await check('Read', { [pi ? 'path' : 'file_path']: alias + '/../transcript.txt' }, pi)).toContain('Private session files');
    expect(await check('Grep', { path: alias, pattern: 'synthetic' }, pi)).toContain('Private session files');
    expect(await check(pi ? 'Find' : 'Glob', { path: project, pattern: '**/*.txt' }, pi)).toContain('private session files');
    expect(await check('Grep', { path: join(root, 'sessions', 'private-public'), pattern: 'public' }, pi)).toBeUndefined();
  }
});

test.skipIf(process.platform === 'win32')('file authorization checks the path written by the shared input transform', async () => {
  const { expandToolPaths } = await import('../core/pre-tool-use.ts');
  const { privateToolDenial } = await import('../core/private-tool-access.ts');
  const originalCwd = process.cwd();
  process.chdir(root);
  try {
    const expandedHome = join(root, '~', homedir());
    mkdirSync(dirname(expandedHome), { recursive: true });
    symlinkSync(root, expandedHome, 'dir');
    const input = { file_path: '~${HOME}/sessions/private/transcript.txt' };
    expect(expandToolPaths('Read', input).input.file_path).toBe(join(expandedHome, 'sessions', 'private', 'transcript.txt'));
    const denial = await privateToolDenial(async () => [privateDir], {
      toolName: 'Read', input, cwd: project, sessionDir: project, mode: 'allow-all',
    });
    expect(denial).toContain('Private session files');
  } finally {
    process.chdir(originalCwd);
  }
});
