/**
 * MUSKEG_* / CRAFT_* automation environment variables.
 *
 * Covers the builders in utils.ts (prompt, webhook, script, page-script env),
 * the placeholder expansion of both prefixes, `MUSKEG_WH_*` webhook secrets
 * (conflict, alias-folded and raw-env cases) and that the server token and Web UI
 * secrets never come through under either prefix.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { join } from 'node:path';
import {
  buildPromptEnv,
  buildWebhookEnv,
  buildScriptEnv,
  buildBaseScriptEnv,
  expandEnvVars,
} from './utils.ts';
import { expandWebhookAction } from './webhook-utils.ts';
import { applyMuskegEnvAliases } from '../config/env-aliases.ts';
import type { WebhookAction } from './types.ts';

const SECRET_NAMES = [
  'CRAFT_SERVER_TOKEN',
  'CRAFT_SERVER_TOKEN_FILE',
  'CRAFT_WEBUI_PASSWORD',
  'CRAFT_WEBUI_SESSION_SECRET',
  'MUSKEG_SERVER_TOKEN',
  'MUSKEG_SERVER_TOKEN_FILE',
  'MUSKEG_WEBUI_PASSWORD',
  'MUSKEG_WEBUI_SESSION_SECRET',
];

const payload = {
  workspaceId: 'ws-1',
  timestamp: 1,
  sessionId: 'sess-1',
  sessionName: 'My session',
  label: 'urgent',
  oldState: 'todo',
  newState: 'done',
} as never;

/** Keys these tests touch in process.env; restored after each test. */
const TOUCHED = [...SECRET_NAMES, 'CRAFT_WH_FOO', 'MUSKEG_WH_FOO', 'CRAFT_WH_BAR', 'MUSKEG_WH_BAR', 'CRAFT_TEST_PASSTHROUGH', 'MUSKEG_TEST_PASSTHROUGH'];

describe('MUSKEG_* automation env', () => {
  const saved: Record<string, string | undefined> = {};
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    for (const key of TOUCHED) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    for (const key of TOUCHED) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('event variables', () => {
    const PAIRS = [
      ['EVENT', 'LabelAdd'],
      ['SESSION_ID', 'sess-1'],
      ['SESSION_NAME', 'My session'],
      ['WORKSPACE_ID', 'ws-1'],
      ['LABEL', 'urgent'],
      ['OLD_STATE', 'todo'],
      ['NEW_STATE', 'done'],
    ] as const;

    it('prompt env has every event variable under both prefixes with equal values', () => {
      const env = buildPromptEnv('LabelAdd', payload);
      for (const [name, value] of PAIRS) {
        expect(env[`MUSKEG_${name}`]).toBe(value);
        expect(env[`CRAFT_${name}`]).toBe(value);
      }
      expect(env.MUSKEG_EVENT_DATA).toBe(env.CRAFT_EVENT_DATA);
      expect(env.MUSKEG_SESSION_METADATA).toBe(env.CRAFT_SESSION_METADATA);
      // every CRAFT_X has a MUSKEG_X twin and vice versa
      const craft = Object.keys(env).filter((k) => k.startsWith('CRAFT_')).map((k) => k.slice(6)).sort();
      const muskeg = Object.keys(env).filter((k) => k.startsWith('MUSKEG_')).map((k) => k.slice(7)).sort();
      expect(muskeg).toEqual(craft);
    });

    it('scheduler tick time variables come under both prefixes', () => {
      const env = buildScriptEnv('SchedulerTick', { workspaceId: 'ws-1', timestamp: 1 } as never, { workspaceRootPath: '/ws' });
      expect(env.CRAFT_LOCAL_TIME).toMatch(/^\d{2}:\d{2}$/);
      expect(env.MUSKEG_LOCAL_TIME).toBe(env.CRAFT_LOCAL_TIME!);
      expect(env.CRAFT_LOCAL_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(env.MUSKEG_LOCAL_DATE).toBe(env.CRAFT_LOCAL_DATE!);
    });

    it('a payload field cannot smuggle a server secret into the env', () => {
      const env = buildPromptEnv('LabelAdd', { ...(payload as object), serverToken: 'leak', webuiPassword: 'leak' } as never);
      for (const name of SECRET_NAMES) expect(env[name]).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('"leak"');
    });
  });

  describe('reserved-name collisions', () => {
    it('payload fields cannot override webhook secrets, in script or webhook env', () => {
      process.env.CRAFT_WH_A = 'real-secret';
      const evil = { ...(payload as object), whA: 'attacker', wh_b: 'x' } as never;
      for (const env of [
        buildScriptEnv('LabelAdd', evil, { workspaceRootPath: '/ws' }),
        buildWebhookEnv('LabelAdd', evil),
      ]) {
        expect(env.CRAFT_WH_A).toBe('real-secret');
        expect(env.MUSKEG_WH_A).toBe('real-secret');
        expect(env.CRAFT_WH_B).toBeUndefined();
        expect(env.MUSKEG_WH_B).toBeUndefined();
      }
      // the prompt env never had secrets; the payload field must not inject a lookalike
      const prompt = buildPromptEnv('LabelAdd', evil);
      expect(prompt.CRAFT_WH_A).toBeUndefined();
      expect(prompt.MUSKEG_WH_A).toBeUndefined();
    });

    it('payload fields cannot set page, workspace-path or event variables', () => {
      const evil = {
        ...(payload as object),
        pageDataDir: '/etc', pageDir: '/etc', pageSlug: 'x', workspacePath: '/etc', eventData: 'x', event: 'Fake',
      } as never;
      const noPage = buildScriptEnv('LabelAdd', evil, { workspaceRootPath: '/ws' });
      for (const name of ['PAGE_DATA_DIR', 'PAGE_DIR', 'PAGE_SLUG']) {
        expect(noPage[`CRAFT_${name}`]).toBeUndefined();
        expect(noPage[`MUSKEG_${name}`]).toBeUndefined();
      }
      expect(noPage.CRAFT_WORKSPACE_PATH).toBe('/ws');
      expect(noPage.MUSKEG_WORKSPACE_PATH).toBe('/ws');
      expect(noPage.CRAFT_EVENT).toBe('LabelAdd');
      expect(noPage.MUSKEG_EVENT).toBe('LabelAdd');
      expect(noPage.CRAFT_EVENT_DATA).toContain('"label":"urgent"');
      // and in prompt/webhook env too
      expect(buildPromptEnv('LabelAdd', evil).CRAFT_PAGE_DIR).toBeUndefined();
      expect(buildWebhookEnv('LabelAdd', evil, {}).CRAFT_EVENT).toBe('LabelAdd');
    });
  });

  describe('prefix length guard', () => {
    it('a bare MUSKEG_WH_ / CRAFT_WH_ key is ignored', () => {
      const env = buildWebhookEnv('LabelAdd', payload, { MUSKEG_WH_: 'x', CRAFT_WH_: 'y', MUSKEG_WH_OK: 'ok' });
      expect(env.CRAFT_WH_).toBeUndefined();
      expect(env.MUSKEG_WH_).toBeUndefined();
      expect(env.CRAFT_WH_OK).toBe('ok');
      expect(buildWebhookEnv('LabelAdd', payload, { MUSKEG_WH_: 'x' }).CRAFT_WH_).toBeUndefined();
    });
  });

  describe('own-property lookup', () => {
    it('${__proto__} and ${constructor} (and bare forms) expand to an empty string', () => {
      const env = buildPromptEnv('LabelAdd', payload);
      expect(expandEnvVars('[${__proto__}][${constructor}][${toString}][$constructor][$__proto__][${hasOwnProperty}]', env)).toBe('[][][][][][]');
      expect(expandEnvVars('${__proto__}', {})).toBe('');
    });
  });

  describe('script and page-script env', () => {
    it('buildScriptEnv sets workspace and page vars under both prefixes', () => {
      const env = buildScriptEnv('LabelAdd', payload, { workspaceRootPath: '/ws', page: 'dash' });
      const pageDir = join('/ws', 'pages', 'dash');
      expect(env.CRAFT_WORKSPACE_PATH).toBe('/ws');
      expect(env.MUSKEG_WORKSPACE_PATH).toBe('/ws');
      expect(env.CRAFT_PAGE_SLUG).toBe('dash');
      expect(env.MUSKEG_PAGE_SLUG).toBe('dash');
      expect(env.CRAFT_PAGE_DIR).toBe(pageDir);
      expect(env.MUSKEG_PAGE_DIR).toBe(pageDir);
      expect(env.CRAFT_PAGE_DATA_DIR).toBe(join(pageDir, 'data'));
      expect(env.MUSKEG_PAGE_DATA_DIR).toBe(join(pageDir, 'data'));
      expect(env.MUSKEG_EVENT).toBe('LabelAdd');
      expect(env.CRAFT_EVENT).toBe('LabelAdd');
    });

    it('buildBaseScriptEnv (page actions) has both prefixes and no event context', () => {
      const env = buildBaseScriptEnv({ workspaceRootPath: '/ws', page: 'dash' });
      expect(env.MUSKEG_PAGE_DATA_DIR).toBe(join('/ws', 'pages', 'dash', 'data'));
      expect(env.CRAFT_PAGE_DATA_DIR).toBe(join('/ws', 'pages', 'dash', 'data'));
      expect(env.MUSKEG_WORKSPACE_PATH).toBe('/ws');
      expect(env.MUSKEG_EVENT).toBeUndefined();
      expect(env.CRAFT_EVENT).toBeUndefined();
    });

    it('does not mirror arbitrary pass-through CRAFT_* vars (explicit allowlist, no generic copy)', () => {
      process.env.CRAFT_TEST_PASSTHROUGH = 'yes';
      const env = buildScriptEnv('LabelAdd', payload, { workspaceRootPath: '/ws' });
      expect(env.CRAFT_TEST_PASSTHROUGH).toBe('yes');
      expect(env.MUSKEG_TEST_PASSTHROUGH).toBeUndefined();
    });

    it('never passes the server token or Web UI secrets, under either prefix', () => {
      for (const name of SECRET_NAMES) process.env[name] = `value-of-${name}`;
      for (const env of [
        buildScriptEnv('LabelAdd', payload, { workspaceRootPath: '/ws', page: 'p' }),
        buildBaseScriptEnv({ workspaceRootPath: '/ws', page: 'p' }),
      ]) {
        for (const name of SECRET_NAMES) expect(env[name]).toBeUndefined();
        expect(Object.values(env).some((v) => v.startsWith('value-of-'))).toBe(false);
      }
    });

    it('MUSKEG_WH_* webhook secrets reach scripts as both names; CRAFT_WH_* too', () => {
      process.env.MUSKEG_WH_FOO = 'from-muskeg';
      process.env.CRAFT_WH_BAR = 'from-craft';
      const env = buildScriptEnv('LabelAdd', payload, { workspaceRootPath: '/ws' });
      expect(env.CRAFT_WH_FOO).toBe('from-muskeg');
      expect(env.MUSKEG_WH_FOO).toBe('from-muskeg');
      expect(env.CRAFT_WH_BAR).toBe('from-craft');
      expect(env.MUSKEG_WH_BAR).toBe('from-craft');
    });
  });

  describe('prompt expansion', () => {
    it('expands $MUSKEG_X and ${CRAFT_X} (and the braced/bare forms of both)', () => {
      const env = buildPromptEnv('LabelAdd', payload);
      expect(expandEnvVars('$MUSKEG_LABEL ${MUSKEG_LABEL} $CRAFT_LABEL ${CRAFT_LABEL}', env)).toBe('urgent urgent urgent urgent');
      expect(expandEnvVars('${MUSKEG_OLD_STATE} -> ${CRAFT_NEW_STATE} in $MUSKEG_SESSION_NAME', env)).toBe('todo -> done in My session');
    });

    it('never expands webhook secrets or the server token, under either prefix', () => {
      process.env.MUSKEG_WH_FOO = 'wh-secret';
      process.env.CRAFT_WH_BAR = 'wh-secret';
      for (const name of SECRET_NAMES) process.env[name] = `value-of-${name}`;
      const env = buildPromptEnv('LabelAdd', payload);
      const names = ['MUSKEG_WH_FOO', 'CRAFT_WH_FOO', 'MUSKEG_WH_BAR', 'CRAFT_WH_BAR', ...SECRET_NAMES];
      const text = names.map((n) => `[\${${n}}][$${n}]`).join('');
      expect(expandEnvVars(text, env)).toBe('[][]'.repeat(names.length));
    });
  });

  describe('webhook env and expansion', () => {
    const action = (url: string): WebhookAction => ({ type: 'webhook', url });

    it('event variables expand under both prefixes in url, headers and body', () => {
      const env = buildWebhookEnv('LabelAdd', payload, {});
      const expanded = expandWebhookAction(
        {
          type: 'webhook',
          url: 'https://x.test/${MUSKEG_LABEL}/${CRAFT_LABEL}',
          headers: { 'X-A': '${MUSKEG_SESSION_ID}', 'X-B': '${CRAFT_SESSION_ID}' },
          body: { l: '${MUSKEG_NEW_STATE}', c: '${CRAFT_NEW_STATE}' },
        },
        env,
      );
      expect(expanded.url).toBe('https://x.test/urgent/urgent');
      expect(expanded.headers).toEqual({ 'X-A': 'sess-1', 'X-B': 'sess-1' });
      expect(expanded.body).toEqual({ l: 'done', c: 'done' });
    });

    it('CRAFT_WH_FOO resolves as both ${CRAFT_WH_FOO} and ${MUSKEG_WH_FOO}', () => {
      const env = buildWebhookEnv('LabelAdd', payload, { CRAFT_WH_FOO: 'https://hook.test/a' });
      expect(expandWebhookAction(action('${CRAFT_WH_FOO}'), env).url).toBe('https://hook.test/a');
      expect(expandWebhookAction(action('${MUSKEG_WH_FOO}'), env).url).toBe('https://hook.test/a');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('raw MUSKEG_WH_FOO (alias layer did not run) resolves under both names', () => {
      const env = buildWebhookEnv('LabelAdd', payload, { MUSKEG_WH_FOO: 'https://hook.test/m' });
      expect(expandWebhookAction(action('${MUSKEG_WH_FOO}'), env).url).toBe('https://hook.test/m');
      expect(expandWebhookAction(action('${CRAFT_WH_FOO}'), env).url).toBe('https://hook.test/m');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('MUSKEG_WH_FOO folded into CRAFT_WH_FOO by the startup alias layer resolves under both names', () => {
      const fake: Record<string, string | undefined> = { MUSKEG_WH_FOO: 'https://hook.test/folded', PATH: '/bin' };
      applyMuskegEnvAliases(fake);
      expect(fake.MUSKEG_WH_FOO).toBeUndefined();
      expect(fake.CRAFT_WH_FOO).toBe('https://hook.test/folded');
      const env = buildWebhookEnv('LabelAdd', payload, fake);
      expect(expandWebhookAction(action('${MUSKEG_WH_FOO}'), env).url).toBe('https://hook.test/folded');
      expect(expandWebhookAction(action('${CRAFT_WH_FOO}'), env).url).toBe('https://hook.test/folded');
    });

    it('both set and different: CRAFT_WH_* wins and the warning names keys, never values', () => {
      const env = buildWebhookEnv('LabelAdd', payload, {
        CRAFT_WH_FOO: 'craft-secret-value',
        MUSKEG_WH_FOO: 'muskeg-secret-value',
      });
      expect(env.CRAFT_WH_FOO).toBe('craft-secret-value');
      expect(env.MUSKEG_WH_FOO).toBe('craft-secret-value');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0]![0]);
      expect(message).toContain('MUSKEG_WH_FOO');
      expect(message).not.toContain('craft-secret-value');
      expect(message).not.toContain('muskeg-secret-value');
    });

    it('the conflict warning is printed once, not on every event', () => {
      const raw = { CRAFT_WH_BAR: 'a-value', MUSKEG_WH_BAR: 'b-value' };
      buildWebhookEnv('LabelAdd', payload, raw);
      buildWebhookEnv('LabelAdd', payload, raw);
      buildWebhookEnv('LabelAdd', payload, raw);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('both set and equal: no warning; empty MUSKEG_WH_* never overrides; empty CRAFT_WH_* is filled', () => {
      let env = buildWebhookEnv('LabelAdd', payload, { CRAFT_WH_FOO: 'same', MUSKEG_WH_FOO: 'same' });
      expect(env.MUSKEG_WH_FOO).toBe('same');
      env = buildWebhookEnv('LabelAdd', payload, { CRAFT_WH_FOO: 'keep', MUSKEG_WH_FOO: '' });
      expect(env.CRAFT_WH_FOO).toBe('keep');
      env = buildWebhookEnv('LabelAdd', payload, { CRAFT_WH_FOO: '', MUSKEG_WH_FOO: 'filled' });
      expect(env.CRAFT_WH_FOO).toBe('filled');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('reads process.env by default', () => {
      process.env.MUSKEG_WH_FOO = 'from-process';
      const env = buildWebhookEnv('LabelAdd', payload);
      expect(env.CRAFT_WH_FOO).toBe('from-process');
      expect(env.MUSKEG_WH_FOO).toBe('from-process');
    });

    it('never includes the server token, Web UI secrets or other env, under either prefix', () => {
      const raw: Record<string, string> = { PATH: '/bin', ANTHROPIC_API_KEY: 'sk-x', CRAFT_TEST_PASSTHROUGH: 'x', MUSKEG_TEST_PASSTHROUGH: 'x' };
      for (const name of SECRET_NAMES) raw[name] = `value-of-${name}`;
      const env = buildWebhookEnv('LabelAdd', payload, raw);
      for (const name of SECRET_NAMES) expect(env[name]).toBeUndefined();
      expect(env.PATH).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CRAFT_TEST_PASSTHROUGH).toBeUndefined();
      expect(Object.values(env).some((v) => v.startsWith('value-of-'))).toBe(false);
      // and a webhook config cannot pull them in
      const expanded = expandWebhookAction(action('${MUSKEG_SERVER_TOKEN}${CRAFT_SERVER_TOKEN}${CRAFT_WEBUI_PASSWORD}'), env);
      expect(expanded.url).toBe('');
    });

    it('a WH_ look-alike of a server secret is not special: only *_WH_* names are read', () => {
      const env = buildWebhookEnv('LabelAdd', payload, { CRAFT_WH_SERVER_TOKEN: 'user-defined', CRAFT_SERVER_TOKEN: 'real' });
      expect(env.CRAFT_WH_SERVER_TOKEN).toBe('user-defined');
      expect(env.CRAFT_SERVER_TOKEN).toBeUndefined();
    });
  });
});
