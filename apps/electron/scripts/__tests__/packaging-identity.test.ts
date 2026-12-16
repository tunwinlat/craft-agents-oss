import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

// Guards the fork's packaging identity (TRADEMARK.md: own name, own bundle ID) and the
// "no upstream update feed" decision (updates come only from tunwinlat/muskeg-hub releases).
// electron-builder reads these files at package time, so a bad merge from upstream would
// otherwise only show up in a packaged build.
const electronDir = join(import.meta.dir, '..', '..')
const builder = Bun.YAML.parse(readFileSync(join(electronDir, 'electron-builder.yml'), 'utf8')) as Record<string, any>
const pkg = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8'))

describe('electron-builder packaging identity', () => {
  it('uses the Muskeg Hub app ID and product name', () => {
    expect(builder.appId).toBe('ca.pocotech.muskeg-hub')
    expect(builder.productName).toBe('Muskeg Hub')
  })

  it("updates only from this fork's public GitHub releases, with no credentials or signer pin", () => {
    // Full release contract: docs/releasing.md and scripts/release/__tests__/install-identity.test.ts
    expect(builder.publish).toEqual({ provider: 'github', owner: 'tunwinlat', repo: 'muskeg-hub' })
    expect(JSON.stringify(builder.publish)).not.toMatch(/token|private/i)
    // Unsigned builds: a publisherName would make electron-updater reject every update.
    expect(builder.win.publisherName).toBeUndefined()
    expect(builder.win.signtoolOptions?.publisherName).toBeUndefined()
    expect(builder.win.verifyUpdateCodeSignature).toBeUndefined()
  })

  it('keeps static artifact names that latest*.yml and the install scripts rely on', () => {
    // No ${version}: the names are the same in every release.
    expect(builder.win.artifactName).toBe('Muskeg-Hub-${arch}.${ext}') // Muskeg-Hub-x64.exe
    expect(builder.linux.artifactName).toBe('Muskeg-Hub-${arch}.${ext}') // Muskeg-Hub-x86_64.AppImage
    expect(builder.mac.artifactName).toBe('Muskeg-Hub-${arch}.${ext}')
    expect(builder.dmg.artifactName).toBe('Muskeg-Hub-${arch}.dmg')
  })

  it('registers only muskeghub://, never the upstream craftagents:// scheme', () => {
    // craftagents:// belongs to upstream Craft Agents; registering it (Info.plist, .desktop
    // MimeType) made whichever app was installed or launched last receive its links.
    const schemes = (builder.protocols as Array<{ schemes: string[] }>).flatMap((p) => p.schemes)
    expect(schemes).toEqual(['muskeghub'])
    for (const section of [builder.mac, builder.win, builder.linux, builder.nsis]) {
      expect(section?.protocols).toBeUndefined()
    }
    expect(builder.linux.mimeTypes ?? []).not.toContain('x-scheme-handler/craftagents')
  })

  it('names the Linux executable, desktop file and WM class consistently', () => {
    expect(builder.linux.executableName).toBe('muskeg-hub')
    expect(pkg.desktopName).toBe('muskeg-hub.desktop')
    expect(builder.linux.desktop.entry.StartupWMClass).toBe(builder.productName)
  })

  it('names every artifact Muskeg-Hub-*', () => {
    for (const section of [builder.mac, builder.dmg, builder.win, builder.linux]) {
      expect(section.artifactName).toStartWith('Muskeg-Hub-')
    }
  })

  it('uses the Muskie label in the macOS Apple Events usage string', () => {
    expect(builder.mac.extendInfo.NSAppleEventsUsageDescription).toBe(
      "Muskie reads the address of the page you're on when you call it from a browser.",
    )
    expect(builder.mac.extendInfo.NSLocalNetworkUsageDescription).toStartWith('Muskeg Hub ')
  })

  it('sizes the DMG window to the 1x background image', () => {
    // PNG IHDR: width and height are big-endian uint32 at byte offsets 16 and 20.
    const png = readFileSync(join(electronDir, 'resources', 'dmg-background.png'))
    expect(builder.dmg.window).toEqual({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) })
  })

  it('carries no upstream-only identifiers', () => {
    const raw = readFileSync(join(electronDir, 'electron-builder.yml'), 'utf8')
    expect(raw).not.toContain('lukilabs')
    expect(raw).not.toContain('thecraftagents.com')
    expect(raw).not.toContain('support@craft.do')
    expect(raw).not.toContain('Craft Docs')
  })

  it('names PoCo Technologies Canada Ltd. as the copyright holder and package maintainer', () => {
    expect(builder.copyright).toBe('Copyright © 2026 PoCo Technologies Canada Ltd.')
    expect(builder.linux.maintainer).toBe('PoCo Technologies Canada Ltd. <noreply@pocotech.ca>')
    expect(pkg.author).toEqual({ name: 'PoCo Technologies Canada Ltd.', email: 'noreply@pocotech.ca', url: 'https://pocotech.ca' })
  })
})
