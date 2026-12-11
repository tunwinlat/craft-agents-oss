import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyCodexSignedFixtureIsolation } from './signed-fixture-preflight';
import { attestSignedFixtureRoot, attestSignedPilotRoot, SIGNED_FIXTURE_CONFIG, SIGNED_PILOT_CONFIG } from './signed-fixture-policy';

const threadId = '018f60d3-5f51-7e58-a9d7-0aa1760046c0';

function responses(pilot = false) {
  const layer = Bun.TOML.parse(pilot ? SIGNED_PILOT_CONFIG : SIGNED_FIXTURE_CONFIG) as { features: Record<string, boolean> };
  return {
    'config/read': {
      config: { openai_base_url: null, ...layer, sandbox_mode: null, plugins: {}, model_providers: {}, profiles: {},
        permissions: { craft_fixture: {
          extends: null, credentials: null,
          filesystem: { ':minimal': 'read', '/fixture': 'read', '/runtime/codex': 'read', glob_scan_max_depth: null },
          network: { enabled: false, proxy_url: null },
        } } },
      layers: [
        { name: { type: 'user', file: '/profile/config.toml', profile: null }, config: layer },
        { name: { type: 'system', file: '/etc/codex/config.toml' }, config: {} },
      ],
    },
    'thread/start': {
      thread: {
        id: threadId, sessionId: threadId, status: { type: 'idle' }, ephemeral: !pilot, cwd: '/fixture', cliVersion: '0.175.0',
        parentThreadId: null, attachedToThreadId: null, forkedFromId: null, projectId: null, path: null as string | null,
        canAcceptDirectInput: true, modelProvider: 'openai', turns: [],
        environments: [{ environmentId: 'local', cwd: '/fixture', runtimeWorkspaceRoots: ['/fixture'] }],
      },
      approvalPolicy: 'never', approvalsReviewer: 'user', cwd: '/fixture', modelProvider: 'openai',
      runtimeWorkspaceRoots: ['/fixture'], instructionSources: [] as string[], disabledPluginIds: [],
      activePermissionProfile: { id: 'craft_fixture', extends: null },
      sandbox: { type: 'readOnly', networkAccess: false },
    },
    'mcpServerStatus/list': { data: [] as unknown[], nextCursor: null },
  };
}

function fakeRpc(reply: ReturnType<typeof responses> & { 'thread/resume'?: ReturnType<typeof responses>['thread/start'] } = responses()) {
  const calls: Array<[string, object | undefined]> = [];
  return {
    calls,
    request: async (method: string, params?: object) => {
      calls.push([method, params]);
      if (!Object.hasOwn(reply, method)) throw new Error('Unexpected preflight RPC');
      return reply[method as keyof typeof reply];
    },
  };
}

test('only attests pinned configuration, the disposable root, and empty MCP inventory', async () => {
  const rpc = fakeRpc();
  await attestSignedFixtureRoot(rpc);
  expect(rpc.calls).toEqual([
    ['config/read', { cwd: '/fixture', includeLayers: true }],
    ['thread/start', {
      cwd: '/fixture', runtimeWorkspaceRoots: ['/fixture'], permissions: 'craft_fixture',
      approvalPolicy: 'never', ephemeral: true,
    }],
    ['mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' }],
  ]);
});

const configRejections: Array<[string, (reply: ReturnType<typeof responses>['config/read']) => void]> = [
  ['an extra project layer', reply => reply.layers.push({ name: { type: 'project', file: '/fixture/.codex/config.toml' }, config: {} })],
  ['a changed raw config', reply => { Object.assign(reply.layers[0]!.config, { web_search: 'live' }); }],
  ['a broadened read root', reply => { Object.assign(reply.config.permissions.craft_fixture.filesystem, { '/profile': 'read' }); }],
  ['an enabled proxy', reply => { reply.config.permissions.craft_fixture.network.enabled = true; }],
  ['a remote feature', reply => { reply.config.features = { ...reply.config.features, remote_control: true }; }],
];
for (const [label, change] of configRejections) {
  test(`does not create a root with ${label}`, async () => {
    const reply = responses();
    change(reply['config/read']);
    const rpc = fakeRpc(reply);
    await expect(attestSignedFixtureRoot(rpc)).rejects.toThrow('configuration');
    expect(rpc.calls.map(([method]) => method)).toEqual(['config/read']);
  });
}

const rootRejections: Array<[string, (reply: ReturnType<typeof responses>['thread/start']) => void]> = [
  ['legacy-only permissions', reply => { Reflect.deleteProperty(reply, 'activePermissionProfile'); }],
  ['other named permissions', reply => { reply.activePermissionProfile.id = ':read-only'; }],
  ['tool network access', reply => { reply.sandbox.networkAccess = true; }],
  ['an unexpected environment', reply => { reply.thread.environments[0]!.environmentId = 'remote'; }],
  ['project instructions', reply => { reply.instructionSources.push('/fixture/AGENTS.md'); }],
  ['a different thread session', reply => { reply.thread.sessionId = 'other'; }],
];
for (const [label, change] of rootRejections) {
  test(`rejects root attestation with ${label}`, async () => {
    const reply = responses();
    change(reply['thread/start']);
    const rpc = fakeRpc(reply);
    await expect(attestSignedFixtureRoot(rpc)).rejects.toThrow('root policy');
    expect(rpc.calls.map(([method]) => method)).toEqual(['config/read', 'thread/start']);
  });
}

test('rejects nonempty MCP inventory', async () => {
  const reply = responses();
  reply['mcpServerStatus/list'].data.push({ name: 'synthetic' });
  await expect(attestSignedFixtureRoot(fakeRpc(reply))).rejects.toThrow('MCP inventory');
});

test('refuses PATH lookup and unpinned executables', async () => {
  await expect(verifyCodexSignedFixtureIsolation('codex')).rejects.toThrow('absolute Linux x64 executable');
  const dir = await mkdtemp('/tmp/craft-codex-pin-test-');
  try {
    const marker = join(dir, 'not-codex');
    await writeFile(marker, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await expect(verifyCodexSignedFixtureIsolation(marker)).rejects.toThrow('runtime pin');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('signed pilot uses the default model and starts a durable named root', async () => {
  const rpc = fakeRpc(responses(true));
  expect(await attestSignedPilotRoot(rpc)).toBe(threadId);
  expect(rpc.calls[1]).toEqual(['thread/start', {
    cwd: '/fixture', runtimeWorkspaceRoots: ['/fixture'], permissions: 'craft_fixture',
    approvalPolicy: 'never', ephemeral: false,
  }]);
});

test('signed resume accepts only the exact durable fixture root, without history or fallback', async () => {
  const reply = responses(true);
  reply['thread/start'].thread.path = `/profile/sessions/2026/12/10/rollout-2026-12-10T12-00-00-${threadId}.jsonl`;
  const rpc = fakeRpc({ ...reply, 'thread/resume': reply['thread/start'] });
  expect(await attestSignedPilotRoot(rpc, threadId)).toBe(threadId);
  expect(rpc.calls[1]).toEqual(['thread/resume', {
    cwd: '/fixture', runtimeWorkspaceRoots: ['/fixture'], permissions: 'craft_fixture',
    approvalPolicy: 'never', threadId, excludeTurns: true,
  }]);
  const otherId = '018f60d3-5f51-7e58-a9d7-0aa1760046c1';
  const mismatch = fakeRpc({ ...reply, 'thread/resume': reply['thread/start'] });
  await expect(attestSignedPilotRoot(mismatch, otherId)).rejects.toThrow('root policy');
  expect(mismatch.calls.map(([method]) => method)).toEqual(['config/read', 'thread/resume']);
});

const executable = process.env.CRAFT_TEST_CODEX_0175;
test.skipIf(!executable)('official 0.175.0: fake auth, dual namespace, descendant denials and root attestation',
  () => verifyCodexSignedFixtureIsolation(executable!), 35_000);
