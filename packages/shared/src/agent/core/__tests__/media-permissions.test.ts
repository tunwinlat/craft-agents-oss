import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState } from '../../mode-manager.ts';
import { registerSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } from '../../session-scoped-tool-callback-registry.ts';
import { mediaInputAllowedDirs } from '../../../media/input-dirs.ts';
import { getSessionAttachmentsPath, getSessionDataPath } from '../../../sessions/storage.ts';
import {
  canonicalJson, describeMediaCall, getMediaRememberKey, runPreToolUseChecks, shouldPromptInAskMode,
  type MediaInputContext, type PermissionManagerLike, type PreToolUseInput,
} from '../pre-tool-use.ts';

// #32: the Ask prompt for media tools shows what is sent (resolved input image), with which model
// and options, and "Always allow" covers only calls with the same model and options.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const SESSION = 'media-perm-session';
const context = { workspaceRootPath: '/tmp/ws' };
const fake = (allowed: (key: string) => boolean): PermissionManagerLike => ({
  isCommandWhitelisted: key => allowed(key.toLowerCase()),
  getBaseCommand: (command: string) => command.split(' ')[0] ?? command,
  isDomainWhitelisted: () => false,
});
const none = fake(() => false);

let root: string;
let workspace: string;
let project: string;
let outside: string;
let media: MediaInputContext;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-media-perm-')));
  workspace = join(root, 'ws');
  project = join(root, 'project');
  outside = join(root, 'outside');
  const data = getSessionDataPath(workspace, SESSION);
  for (const dir of [join(data, 'media'), getSessionAttachmentsPath(workspace, SESSION), project, outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, 'cat.png'), PNG);
  writeFileSync(join(outside, 'passport.png'), PNG);
  symlinkSync(join(project, 'cat.png'), join(project, 'alias.png'));
  media = { dataFolderPath: data, allowedDirs: mediaInputAllowedDirs(workspace, SESSION, project), baseDir: project };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  cleanupModeState(SESSION);
});

describe('media Ask prompt description', () => {
  it('shows the tool, the resolved input path, the model and the options', () => {
    const prompt = shouldPromptInAskMode('mcp__session__edit_image', {
      prompt: 'make it brighter', image: 'alias.png', model: 'qwen-edit', options: { size: '1024x1024', n: 2 },
    }, none, context, undefined, undefined, undefined, media);
    expect(prompt).toMatchObject({ promptType: 'api_mutation', remember: { kind: 'command' } });
    // The symlink is shown as the file that is really read; options are compact, sorted JSON.
    expect(prompt!.description).toBe(
      `Edit an image · image: ${join(project, 'cat.png')} · model: qwen-edit · options: {"n":2,"size":"1024x1024"} — make it brighter`,
    );
    expect(prompt!.command).toContain(`Image: ${join(project, 'cat.png')}`);
    expect(prompt!.command).toContain('Model: qwen-edit');
    expect(prompt!.command).toContain('Options: {"n":2,"size":"1024x1024"}');
    expect(prompt!.command).toContain('Prompt: make it brighter');
  });

  it('says "default" without a model and {} without options; no image line for generate_image', () => {
    const prompt = shouldPromptInAskMode('mcp__session__generate_image', { prompt: 'a fox' }, none, context, undefined, undefined, undefined, media);
    expect(prompt!.description).toBe('Generate an image · model: default · options: {} — a fox');
    const video = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'waves', options: { duration: '5s' } }, none, context);
    expect(video!.description).toBe('Generate a video · model: default · options: {"duration":"5s"} — waves');
  });

  it('shows the raw path and says it will be rejected when it is outside the allowed folders', () => {
    const outsidePath = join(outside, 'passport.png');
    const prompt = shouldPromptInAskMode('mcp__session__edit_image', { prompt: 'brighter', image: outsidePath }, none, context, undefined, undefined, undefined, media);
    expect(prompt!.description).toContain(`image: ${outsidePath} (will be rejected: Image is outside the folders media tools may read`);
    const missing = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'pan', image: '~/nope/missing.png' }, none, context, undefined, undefined, undefined, media);
    expect(missing!.description).toContain('image: ~/nope/missing.png (will be rejected: Image not found');
  });

  it('resolves "last" / omitted to the most recent generated image', () => {
    const generated = join(media.dataFolderPath, 'media', 'image-1.png');
    writeFileSync(generated, PNG);
    writeFileSync(join(media.dataFolderPath, 'media', 'index.json'), JSON.stringify([
      { path: generated, kind: 'image', mimeType: 'image/png', model: 'm', connection: 'c', prompt: 'x', createdAt: 1 },
    ]));
    const omitted = shouldPromptInAskMode('mcp__session__edit_image', { prompt: 'night' }, none, context, undefined, undefined, undefined, media);
    expect(omitted!.description).toContain(`image: ${generated} (most recent generated image)`);
    const last = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'zoom', image: 'last' }, none, context, undefined, undefined, undefined, media);
    expect(last!.description).toContain(`image: ${generated} (most recent generated image)`);
    rmSync(join(media.dataFolderPath, 'media', 'index.json'));
    const none2 = shouldPromptInAskMode('mcp__session__edit_image', { prompt: 'night' }, none, context, undefined, undefined, undefined, media);
    expect(none2!.description).toContain('none yet: will be rejected');
  });

  it('escapes control and bidi characters so agent-supplied values cannot fake prompt lines', () => {
    const { description, details } = describeMediaCall('generate_image', {
      prompt: 'x', model: 'cheap\nOptions: {}', options: { note: 'a‮b' },
    });
    expect(description).toContain('model: cheap\\u000aOptions: {}');
    expect(details.split('\n')[0]).toBe('Model: cheap\\u000aOptions: {}');
    expect(description).toContain('\\u202e');
    expect(description).not.toContain('‮');
  });

  it('truncates long options', () => {
    const { description, details } = describeMediaCall('generate_image', { prompt: 'x', options: { negative_prompt: 'n'.repeat(5000) } });
    expect(description.length).toBeLessThan(600);
    expect(description).toContain('…');
    expect(details.length).toBeLessThan(2600);
    expect(details).toContain('…');
  });
});

describe('effective model (the chat\'s media picker wins, D7)', () => {
  const selection = { 'image-edit': { connection: 'venice', model: 'qwen-edit' }, 'image-to-video': { connection: 'venice', model: 'wan-i2v' } };
  const withPicker = () => ({ ...media, selection });

  it('shows the picker\'s model and that the requested one is ignored', () => {
    const prompt = shouldPromptInAskMode('mcp__session__edit_image', { prompt: 'p', image: 'cat.png', model: 'gpt-image-2' }, none, context, undefined, undefined, undefined, withPicker());
    expect(prompt!.description).toContain('model: qwen-edit on venice (picked in this chat; requested gpt-image-2 ignored)');
    const same = shouldPromptInAskMode('mcp__session__edit_image', { prompt: 'p', image: 'cat.png' }, none, context, undefined, undefined, undefined, withPicker());
    expect(same!.description).toContain('model: qwen-edit on venice (picked in this chat)');
    // The requested model is ignored, so it does not change the key either.
    expect(prompt!.remember).toEqual(same!.remember);
  });

  it('uses the picker choice for the call\'s role only', () => {
    const t2v = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'p', model: 'veo' }, none, context, undefined, undefined, undefined, withPicker());
    expect(t2v!.description).toContain('model: veo ·');
    const i2v = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'p', model: 'veo', image: 'cat.png' }, none, context, undefined, undefined, undefined, withPicker());
    expect(i2v!.description).toContain('model: wan-i2v on venice (picked in this chat; requested veo ignored)');
  });

  it('keys on the picker choice: changing it re-prompts', () => {
    const input = { prompt: 'p', image: 'cat.png' };
    const a = getMediaRememberKey('edit_image', input, selection);
    expect(getMediaRememberKey('edit_image', input, { 'image-edit': { connection: 'venice', model: 'flux-kontext-pro' } })).not.toBe(a);
    expect(getMediaRememberKey('edit_image', input, { 'image-edit': { connection: 'openai', model: 'qwen-edit' } })).not.toBe(a);
    expect(getMediaRememberKey('edit_image', input)).not.toBe(a);
  });
});

describe('reserved option keys', () => {
  it('are shown as rejected in the prompt', () => {
    const prompt = shouldPromptInAskMode('mcp__session__generate_video', { prompt: 'p', options: { image_url: 'https://x/y.png', duration: '5s' } }, none, context);
    expect(prompt!.description).toContain('options: {"duration":"5s","image_url":"https://x/y.png"} (will be rejected: These options can\'t be set: image_url');
  });
});

describe('media "Always allow" scope', () => {
  const key = (tool: string, input: Record<string, unknown>) => getMediaRememberKey(tool, input);

  it('is equal for identical calls (option key order, prompt and image path do not matter)', () => {
    const a = key('edit_image', { prompt: 'one', image: '/a.png', model: 'm', options: { n: 1, size: '512x512', extra: { b: 1, a: 2 } } });
    const b = key('edit_image', { prompt: 'two', image: '/b.png', model: 'm', options: { extra: { a: 2, b: 1 }, size: '512x512', n: 1 } });
    expect(a).toBe(b);
    expect(key('generate_image', { prompt: 'p' })).toBe(key('generate_image', { prompt: 'q', options: {} }));
    expect(a).toMatch(/^media:edit_image:[0-9a-f]{64}$/);
  });

  it('differs when the model or any option differs', () => {
    const base = { prompt: 'p', model: 'wan', options: { duration: '5s', resolution: '720p' } };
    const k = key('generate_video', base);
    expect(key('generate_video', { ...base, model: 'veo' })).not.toBe(k);
    expect(key('generate_video', { ...base, model: undefined })).not.toBe(k);
    expect(key('generate_video', { ...base, options: { duration: '20s', resolution: '720p' } })).not.toBe(k);
    expect(key('generate_video', { ...base, options: { duration: '5s', resolution: '1080p' } })).not.toBe(k);
    expect(key('generate_video', { ...base, options: { duration: '5s' } })).not.toBe(k);
    expect(key('generate_video', { ...base, image: 'last' })).not.toBe(k); // image→video vs text→video
    // Execution treats any non-empty string as an image (whitespace = the last image), and so does the key.
    expect(key('generate_video', { ...base, image: '  ' })).toBe(key('generate_video', { ...base, image: 'last' }));
    expect(key('generate_video', { ...base, image: '' })).toBe(k);
    expect(key('generate_image', { prompt: 'p', options: { n: 1 } })).not.toBe(key('generate_image', { prompt: 'p', options: { n: 10 } }));
    expect(key('generate_image', { prompt: 'p' })).not.toBe(key('edit_image', { prompt: 'p' }));
  });

  it('auto-allows an identical call after "Always allow" and re-prompts when the cost changes', () => {
    const first = { prompt: 'a fox', options: { n: 1 } };
    const remembered = shouldPromptInAskMode('mcp__session__generate_image', first, none, context)!.remember;
    expect(remembered).toEqual({ kind: 'command', key: key('generate_image', first) });
    const pm = fake(k => remembered?.kind === 'command' && k === remembered.key.toLowerCase());
    expect(shouldPromptInAskMode('mcp__session__generate_image', { prompt: 'a cat', options: { n: 1 } }, pm, context)).toBeNull();
    expect(shouldPromptInAskMode('mcp__session__generate_image', { prompt: 'a cat', options: { n: 10 } }, pm, context)).not.toBeNull();
    expect(shouldPromptInAskMode('mcp__session__generate_image', { prompt: 'a cat', model: 'pricey', options: { n: 1 } }, pm, context)).not.toBeNull();
    // The old tool-wide key no longer approves anything.
    expect(shouldPromptInAskMode('mcp__session__generate_image', first, fake(k => k === 'media:generate_image'), context)).not.toBeNull();
  });

  it('canonicalJson sorts keys at every level and keeps array order', () => {
    expect(canonicalJson({ b: [2, 1, { d: 1, c: 2 }], a: undefined, c: null })).toBe('{"b":[2,1,{"c":2,"d":1}],"c":null}');
  });
});

describe('runPreToolUseChecks wiring', () => {
  const input = (toolInput: Record<string, unknown>, workingDirectory = project): PreToolUseInput => ({
    toolName: 'mcp__session__edit_image',
    input: toolInput,
    sessionId: SESSION,
    permissionMode: 'ask',
    workspaceRootPath: workspace,
    workspaceId: 'ws',
    workingDirectory,
    dataFolderPath: media.dataFolderPath,
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: false,
    permissionManager: none,
  });
  const description = (result: ReturnType<typeof runPreToolUseChecks>) => (result.type === 'prompt' ? result.description : '');

  it('Ask mode resolves the image against the session folder and working directory', () => {
    cleanupModeState(SESSION);
    initializeModeState(SESSION, 'ask');
    const inside = runPreToolUseChecks(input({ prompt: 'brighter', image: 'cat.png', model: 'qwen-edit' }));
    expect(inside).toMatchObject({ type: 'prompt', promptType: 'api_mutation' });
    expect(description(inside)).toContain(`image: ${join(project, 'cat.png')} · model: qwen-edit`);
    expect(description(runPreToolUseChecks(input({ prompt: 'brighter', image: '../outside/passport.png' })))).toContain('will be rejected');
    // An attachment (a sibling of the data folder) is allowed (D1).
    const attachment = join(getSessionAttachmentsPath(workspace, SESSION), 'att.png');
    writeFileSync(attachment, PNG);
    expect(description(runPreToolUseChecks(input({ prompt: 'x', image: attachment })))).toContain(`image: ${attachment} · model: default`);
  });

  it('reads the live session info (working directory, media picker) that execution uses', () => {
    cleanupModeState(SESSION);
    initializeModeState(SESSION, 'ask');
    registerSessionScopedToolCallbacks(SESSION, {
      getSessionInfoFn: () => ({
        id: SESSION, name: 's', labels: [], status: 'todo', permissionMode: 'ask', createdAt: 0, isActive: true,
        workingDirectory: outside,
        mediaSelection: { 'image-edit': { connection: 'venice', model: 'qwen-edit' } },
      }) as never,
    });
    try {
      // The agent config still says `project`; the session now works in `outside`.
      const result = runPreToolUseChecks(input({ prompt: 'x', image: 'passport.png', model: 'other' }));
      expect(description(result)).toContain(`image: ${join(outside, 'passport.png')} · model: qwen-edit on venice (picked in this chat; requested other ignored)`);
    } finally {
      unregisterSessionScopedToolCallbacks(SESSION);
    }
  });
});
