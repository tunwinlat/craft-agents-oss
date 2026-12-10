import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createWebuiHandler } from '../packages/server-core/src/webui/http-server'
import { createNativeCodexPilot, openIsolatedCodexProfile } from '../packages/server-core/src/webui/native-codex-pilot'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const webuiDir = required('CRAFT_CODEX_PILOT_WEBUI_DIR')
const executable = required('CRAFT_CODEX_PILOT_BINARY')
const profile = required('CRAFT_CODEX_PILOT_PROFILE')
const publicOrigin = required('CRAFT_CODEX_PILOT_ORIGIN')
const port = Number(required('CRAFT_CODEX_PILOT_PORT'))
const password = process.env.CRAFT_WEBUI_PASSWORD ?? required('CRAFT_SERVER_TOKEN')
if (!isAbsolute(webuiDir) || !existsSync(join(webuiDir, 'login.html'))) throw new Error('Build or provide Craft Web UI login assets')
if (!isAbsolute(executable) || !existsSync(executable) || !isAbsolute(profile)) throw new Error('A bundled executable and isolated profile are required')
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid pilot port')

const pilot = createNativeCodexPilot({ publicOrigin, openClient: () => openIsolatedCodexProfile(executable, profile) })
const web = createWebuiHandler({
  webuiDir,
  password,
  secret: randomBytes(32).toString('hex'), // Separate cookie-signing key; never share existing app sessions.
  secureCookies: true,
  wsProtocol: 'wss',
  wsPort: 443,
  getHealthCheck: () => ({ status: 'ok' }),
  logger: { info: console.info, warn: console.warn, error: console.error },
  nativeCodexPilot: pilot,
})

const server = Bun.serve({
  hostname: '127.0.0.1', port,
  fetch(req) {
    const { pathname } = new URL(req.url)
    if (pathname === '/') return Response.redirect('/codex-pilot', 302)
    if (pilot.matches(pathname) || pathname === '/login' || pathname === '/api/auth' ||
        pathname === '/api/auth/logout' || pathname === '/favicon.ico' || pathname.startsWith('/login-assets/')) {
      return web.fetch(req)
    }
    return new Response('Not Found', { status: 404 })
  },
})
console.info(`Native Codex authentication pilot listening on loopback port ${server.port}`)
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => { web.dispose(); server.stop(true) })
}
