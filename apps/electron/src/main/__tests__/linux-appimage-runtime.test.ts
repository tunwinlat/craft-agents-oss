/**
 * Guards the AppImage runtime choice (#90) and the assumptions src/main/linux-sandbox.ts (#89) makes
 * about electron-builder's generated AppRun. If an electron-builder upgrade changes either, this fails
 * and the sandbox preflight needs a second look.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parse } from 'yaml'
import { generateAppRunScript } from 'app-builder-lib/out/targets/appimage/appImageUtil'

const builderConfigPath = join(import.meta.dir, '..', '..', '..', 'electron-builder.yml')
const config = parse(readFileSync(builderConfigPath, 'utf8')) as {
  toolsets?: { appimage?: string | null }
  linux?: { executableArgs?: string[] }
}

describe('AppImage toolset (#90)', () => {
  it('builds with a static type-2 runtime, not the legacy libfuse.so.2 one', () => {
    const version = config.toolsets?.appimage
    // "0.0.0" (also what a missing key means) is the deprecated FUSE 2 runtime that dlopens libfuse.so.2.
    expect(version).toBeTruthy()
    expect(version).not.toBe('0.0.0')
    expect(['1.0.2', '1.0.3']).toContain(version as string)
  })

  it('keeps --no-sandbox out of the desktop entry', () => {
    // electron-builder only adds the flag by default for toolset 0.0.0; the explicit list keeps it out for good.
    expect(config.linux?.executableArgs).toEqual([])
  })
})

describe('electron-builder AppRun (what linux-sandbox.ts relies on)', () => {
  const appRun = generateAppRunScript({
    DesktopFileName: 'muskeg-hub.desktop',
    ExecutableName: 'muskeg-hub',
    ProductName: 'Muskeg Hub',
    ProductFilename: 'Muskeg Hub',
    ResourceName: 'appimagekit-muskeg-hub',
  })

  it('probes user namespaces with `unshare -Ur true`, the probe linux-sandbox.ts repeats', () => {
    expect(appRun).toContain('unshare -Ur true')
  })

  it('does not pass --no-sandbox unless the probe fails', () => {
    // The default must be empty, so an unconditional --no-sandbox is caught.
    expect(appRun).toContain('NO_SANDBOX=()')
    expect(appRun.indexOf('NO_SANDBOX=()')).toBeLessThan(appRun.indexOf('unshare -Ur true 2>'))
    expect(appRun.match(/NO_SANDBOX=\(--no-sandbox\)/g)).toHaveLength(1)
  })

  it('adds --no-sandbox itself when the probe fails, and not when the caller already passed it', () => {
    expect(appRun).toContain('NO_SANDBOX=(--no-sandbox)')
    expect(appRun).toMatch(/\[ \$HAVE_NO_SANDBOX -eq 0 \] && ! unshare -Ur true/)
    expect(appRun).toContain('if [ "$arg" = --no-sandbox ]')
  })

  it('launches the app binary with that flag ahead of the user arguments', () => {
    expect(appRun).toContain('exec "$BIN" "${NO_SANDBOX[@]}" "${args[@]}"')
  })
})
