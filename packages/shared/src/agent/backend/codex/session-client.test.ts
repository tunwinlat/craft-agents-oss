import { expect, test } from 'bun:test';
import { buildCodexEnv } from './session-client.ts';

const host = { executable: '/x/codex', profileDir: '/p/codex', pathDirs: ['/x'], disabledFeatures: [] };
const source = {
  HOME: '/home/u', PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'C.UTF-8', GIT_SSH_COMMAND: 'ssh',
  SSH_AUTH_SOCK: '/run/user/1/agent', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus', XDG_RUNTIME_DIR: '/run/user/1',
  CRAFT_SERVER_TOKEN: 'secret',
};

test('standard env keeps agent sockets; restricted drops ssh-agent, session bus, and XDG runtime dir', () => {
  const standard = buildCodexEnv(host, source);
  expect(standard).toMatchObject({ SSH_AUTH_SOCK: source.SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS: source.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: '/run/user/1', TMPDIR: '/tmp', CODEX_HOME: '/p/codex', PATH: '/x:/usr/bin' });
  expect(standard.CRAFT_SERVER_TOKEN).toBeUndefined();

  const restricted = buildCodexEnv(host, source, { restricted: true, tmpDir: '/tmp/craft-codex-abc' });
  expect(restricted.SSH_AUTH_SOCK).toBeUndefined();
  expect(restricted.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  expect(restricted.XDG_RUNTIME_DIR).toBeUndefined();
  expect(restricted).toMatchObject({ TMPDIR: '/tmp/craft-codex-abc', LANG: 'C.UTF-8', GIT_SSH_COMMAND: 'ssh', HOME: '/home/u' });
  // A private TMPDIR overrides the inherited one in the standard profile too.
  expect(buildCodexEnv(host, source, { tmpDir: '/tmp/craft-codex-def' }).TMPDIR).toBe('/tmp/craft-codex-def');
});
