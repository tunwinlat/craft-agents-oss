/**
 * scripts/release/verify/prepare-candidate.ts: turns a checkout into a release-path verification
 * candidate for a throwaway repository (docs/releasing.md, "Release path verification").
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  bumpLockfile,
  candidateNotes,
  isRealRepo,
  normalizeRepo,
  retargetBuilderYml,
  retargetCheckRelease,
} from '../verify/prepare-candidate.ts'

const ROOT = join(import.meta.dir, '..', '..', '..')
const SCRIPT = join(ROOT, 'scripts/release/verify/prepare-candidate.ts')

function run(...args: string[]) {
  const p = Bun.spawnSync(['bun', SCRIPT, ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' })
  return { code: p.exitCode, stderr: p.stderr.toString() }
}

describe('prepare-candidate', () => {
  it('retargets only the publish block of electron-builder.yml', () => {
    const real = readFileSync(join(ROOT, 'apps/electron/electron-builder.yml'), 'utf8')
    const out = retargetBuilderYml(real, 'someone', 'muskeg-hub-verify-x')
    expect(out).toContain('publish:\n  provider: github\n  owner: someone\n  repo: muskeg-hub-verify-x\n')
    // Nothing else changes.
    expect(out.replace('owner: someone', 'owner: tunwinlat').replace('repo: muskeg-hub-verify-x', 'repo: muskeg-hub')).toBe(real)
  })

  it('retargets EXPECTED_FEED in check-release.ts', () => {
    const real = readFileSync(join(ROOT, 'scripts/release/check-release.ts'), 'utf8')
    const out = retargetCheckRelease(real, 'someone', 'muskeg-hub-verify-x')
    expect(out).toMatch(/EXPECTED_FEED = \{\s*provider: 'github',\s*owner: 'someone',\s*repo: 'muskeg-hub-verify-x',\s*updaterCacheDirName: 'muskeg-hub-updater'/)
  })

  it('refuses inputs it cannot retarget', () => {
    expect(() => retargetBuilderYml('appId: x\n', 'a', 'b')).toThrow(/publish/)
    expect(() => retargetCheckRelease('export const X = 1', 'a', 'b')).toThrow(/EXPECTED_FEED/)
    expect(() => bumpLockfile('{ "workspaces": {} }', '1.0.1', '1.0.2')).toThrow(/packages/)
  })

  it('bumps only the workspace versions in bun.lock', () => {
    const lock = [
      '{',
      '  "workspaces": {',
      '    "": {',
      '      "name": "root",',
      '      "version": "1.0.1",',
      '    },',
      '  },',
      '  "packages": {',
      '    "dep": ["dep@1.0.1", "", {}, "sha512-x"],',
      '    "other": { "version": "1.0.1" },',
      '  }',
      '}',
    ].join('\n')
    const out = bumpLockfile(lock, '1.0.1', '1.0.2')
    expect(out).toContain('      "version": "1.0.2",')
    expect(out).toContain('"dep@1.0.1"')
    expect(out).toContain('"other": { "version": "1.0.1" }')
  })

  it('bumps all 13 workspace version lines of the real bun.lock', () => {
    const real = readFileSync(join(ROOT, 'bun.lock'), 'utf8')
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string
    const out = bumpLockfile(real, version, '9.9.9')
    expect(out.match(/^ {6}"version": "9\.9\.9",$/gm)?.length).toBe(real.match(new RegExp(`^ {6}"version": "${version.replace(/\./g, '\\.')}",$`, 'gm'))?.length)
  })

  it('writes a candidate note that is marked TEST ONLY and keeps only sections with bullets', () => {
    const next = '# Pending\n\nIntro.\n\n## Features\n\n## Improvements\n\n- Better thing\n\n## Bug Fixes\n\n## Breaking Changes\n'
    const out = candidateNotes(next, '1.0.2', 'origin/main abc')
    expect(out.split('\n')[0]).toBe('Verification candidate 1.0.2 (origin/main abc). TEST ONLY: built for release-path verification in a throwaway repository, not a Muskeg Hub release.')
    expect(out).toContain('## Improvements\n\n- Better thing')
    expect(out).not.toContain('## Features')
    expect(out).not.toContain('Intro.')
    // An empty next.md still produces a note with content (release:check rejects heading-only notes).
    expect(candidateNotes('# P\n\n## Features\n', '1.0.3', 'x')).toMatch(/^- /m)
  })

  it('treats owner/repo.git and any case as the real repository', () => {
    for (const r of ['tunwinlat/muskeg-hub', 'tunwinlat/muskeg-hub.git', 'TunWinLat/Muskeg-Hub.GIT', 'tunwinlat/muskeg-hub.git.git']) {
      expect(isRealRepo(r)).toBe(true)
    }
    for (const r of ['tunwinlat/muskeg-hub-verify-102', 'tunwinlat/muskeg-hub-verify-102.git', 'someone/muskeg-hub', 'tunwinlat/muskeg-hubgit']) {
      expect(isRealRepo(r)).toBe(false)
    }
    expect(normalizeRepo('someone/throwaway.git')).toBe('someone/throwaway')
    expect(normalizeRepo('someone/throwaway')).toBe('someone/throwaway')
  })

  it('refuses to target the real repository and bad inputs, without touching files', () => {
    const before = readFileSync(join(ROOT, 'apps/electron/electron-builder.yml'), 'utf8')
    for (const args of [
      ['1.0.2', 'tunwinlat/muskeg-hub'],
      ['1.0.2', 'TunWinLat/Muskeg-Hub'],
      ['1.0.2', 'tunwinlat/muskeg-hub.git'],
      ['1.0.2', 'TunWinLat/Muskeg-Hub.GIT'],
      ['v1.0.2', 'someone/throwaway'],
      ['1.0.2-rc.1', 'someone/throwaway'],
      ['1.0.2', 'not a repo'],
      ['1.0.2'],
    ]) {
      const r = run(...args)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('prepare-candidate:')
    }
    expect(run('1.0.2', 'tunwinlat/muskeg-hub').stderr).toContain('refusing')
    expect(run('1.0.2', 'tunwinlat/muskeg-hub.git').stderr).toContain('refusing')
    expect(readFileSync(join(ROOT, 'apps/electron/electron-builder.yml'), 'utf8')).toBe(before)
  })
})
