import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

// Guards the fork's packaging identity (TRADEMARK.md: own name, own bundle ID) and the
// "no upstream update feed" decision. electron-builder reads these files at package time,
// so a bad merge from upstream would otherwise only show up in a packaged build.
const electronDir = join(import.meta.dir, '..', '..')
const builder = Bun.YAML.parse(readFileSync(join(electronDir, 'electron-builder.yml'), 'utf8')) as Record<string, any>
const pkg = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8'))

describe('electron-builder packaging identity', () => {
  it('uses the Muskeg Hub app ID and product name', () => {
    expect(builder.appId).toBe('ca.pocotech.muskeg-hub')
    expect(builder.productName).toBe('Muskeg Hub')
  })

  it('has no update feed, so packaged builds never contact an update server', () => {
    expect(builder.publish).toBeNull()
  })

  it('registers muskeghub:// and keeps craftagents:// as a legacy alias', () => {
    const schemes = (builder.protocols as Array<{ schemes: string[] }>).flatMap((p) => p.schemes)
    expect(schemes).toEqual(expect.arrayContaining(['muskeghub', 'craftagents']))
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

  it('carries no upstream-only identifiers', () => {
    const raw = readFileSync(join(electronDir, 'electron-builder.yml'), 'utf8')
    expect(raw).not.toContain('lukilabs')
    expect(raw).not.toContain('thecraftagents.com')
    expect(raw).not.toContain('support@craft.do')
  })
})
