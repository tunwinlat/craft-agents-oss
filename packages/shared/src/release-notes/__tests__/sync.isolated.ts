import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Isolated: points CONFIG_DIR at a temp dir (read once at import) and chdirs away from the repo
// so getBundledAssetsDir() only finds the fixture bundle we set up.
const root = mkdtempSync(join(tmpdir(), 'release-notes-sync-'))
const configDir = join(root, 'config')
const syncedDir = join(configDir, 'release-notes')
const bundleRoot = join(root, 'app')
const bundleDir = join(bundleRoot, 'resources', 'release-notes')
mkdirSync(syncedDir, { recursive: true })
mkdirSync(bundleDir, { recursive: true })
process.env.CRAFT_CONFIG_DIR = configDir
const previousCwd = process.cwd()
process.chdir(root)

const note = (v: string) => `# v${v}\n\n- ${v}\n`

// What an older build left behind in ~/.craft-agent/release-notes/
for (const v of ['0.2.30', '0.16.3', '1.0.0', '1.0.2']) writeFileSync(join(syncedDir, `${v}.md`), note(v))
writeFileSync(join(syncedDir, 'next.md'), '# pending')
// The new bundle
writeFileSync(join(bundleDir, '1.0.1.md'), note('1.0.1'))
writeFileSync(join(bundleDir, 'next.md'), '# pending')

const { setBundledAssetsRoot } = await import('../../utils/paths.ts')
const rn = await import('../index.ts')

afterAll(() => {
  process.chdir(previousCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('initializeReleaseNotes', () => {
  it('fallback dir without a bundle never shows stale 0.x or newer notes', () => {
    // No bundle registered yet: notes are read from the synced dir as-is.
    rn.__resetReleaseNotesForTests()
    expect(rn.getReleaseNotesList('1.0.1').map(n => n.version)).toEqual(['1.0.1', '1.0.0'])
    expect(rn.getReleaseNotesList('1.0.1')[0]).toEqual(rn.buildFallbackReleaseNote('1.0.1'))
    rn.initializeReleaseNotes() // no bundle ⇒ no sync, no pruning
    expect(readdirSync(syncedDir).sort()).toEqual(['0.16.3.md', '0.2.30.md', '1.0.0.md', '1.0.2.md', 'next.md'])
  })

  it('syncs bundled notes and prunes stale upstream 0.x notes only', () => {
    rn.__resetReleaseNotesForTests()
    setBundledAssetsRoot(bundleRoot)
    rn.initializeReleaseNotes()
    // 0.x removed; 1.0.0 / 1.0.2 (other Muskeg Hub versions) and next.md untouched; 1.0.1 written.
    expect(readdirSync(syncedDir).sort()).toEqual(['1.0.0.md', '1.0.1.md', '1.0.2.md', 'next.md'])
    // The bundle is the source: only 1.0.1 is listed.
    expect(rn.getReleaseNotesList('1.0.1').map(n => n.version)).toEqual(['1.0.1'])
    expect(rn.getLatestReleaseVersion('1.0.1')).toBe('1.0.1')
  })
})
