import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { createHash } from 'crypto'
import {
  checkAppUpdateYml,
  checkRelease,
  checkUpdateManifest,
  hasNotesContent,
  listVersionedPackageJsons,
  parseReleaseTag,
} from '../check-release'

const SCRIPT = resolve(import.meta.dir, '..', 'check-release.ts')
const NOTES = '## Features\n\n- **Updates** — Muskeg Hub now updates itself.\n'

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2))
}

/** Minimal checkout: root + two app/package workspaces + the independent session-mcp-server. */
function makeFixture(root: string, version: string, opts: { notes?: string | null } = {}) {
  writeJson(join(root, 'package.json'), { name: 'root', version, workspaces: ['packages/*', 'apps/*'] })
  writeJson(join(root, 'apps/electron/package.json'), { name: '@x/electron', version })
  writeJson(join(root, 'packages/shared/package.json'), { name: '@x/shared', version })
  writeJson(join(root, 'packages/session-mcp-server/package.json'), { name: '@x/mcp', version: '0.13.6' })
  mkdirSync(join(root, 'packages/not-a-package'), { recursive: true })
  const notesDir = join(root, 'apps/electron/resources/release-notes')
  mkdirSync(notesDir, { recursive: true })
  writeFileSync(join(notesDir, 'next.md'), '# Pending Release Notes\n\n## Features\n')
  if (opts.notes !== null) writeFileSync(join(notesDir, `${version}.md`), opts.notes ?? NOTES)
}

function runCli(args: string[]) {
  const proc = Bun.spawnSync(['bun', 'run', SCRIPT, ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-release-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('parseReleaseTag', () => {
  it('accepts vX.Y.Z only', () => {
    expect(parseReleaseTag('v1.0.1')).toBe('1.0.1')
    expect(parseReleaseTag('v10.20.30')).toBe('10.20.30')
    for (const bad of ['1.0.1', 'v1.0', 'v1.0.1-beta.1', 'v01.0.1', 'release-1.0.1', 'v1.0.1.2', '']) {
      expect(parseReleaseTag(bad)).toBeNull()
    }
  })
})

describe('hasNotesContent', () => {
  it('rejects heading-only templates', () => {
    expect(hasNotesContent('## Features\n\n## Bug Fixes\n')).toBe(false)
    expect(hasNotesContent('   \n')).toBe(false)
    expect(hasNotesContent(NOTES)).toBe(true)
  })
})

describe('checkRelease (fixture)', () => {
  it('passes when every versioned package matches and the notes exist', () => {
    makeFixture(root, '1.0.1')
    const result = checkRelease('v1.0.1', root)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.notes).toBe(NOTES)
    expect(result.notesPath).toBe('apps/electron/resources/release-notes/1.0.1.md')
    expect(result.packages.map((p) => p.path).sort()).toEqual([
      'apps/electron/package.json',
      'package.json',
      'packages/shared/package.json',
    ])
  })

  it('never requires the independently versioned session-mcp-server to match', () => {
    makeFixture(root, '1.0.1')
    expect(listVersionedPackageJsons(root)).not.toContain('packages/session-mcp-server/package.json')
  })

  it('fails when the notes file is missing', () => {
    makeFixture(root, '1.0.1', { notes: null })
    const result = checkRelease('v1.0.1', root)
    expect(result.ok).toBe(false)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('apps/electron/resources/release-notes/1.0.1.md is missing')
  })

  it('fails when the notes file only has headings', () => {
    makeFixture(root, '1.0.1', { notes: '## Features\n\n## Bug Fixes\n' })
    const result = checkRelease('v1.0.1', root)
    expect(result.ok).toBe(false)
    expect(result.errors[0]).toContain('no content beyond headings')
  })

  it('fails and names every package whose version does not match the tag', () => {
    makeFixture(root, '1.0.1')
    writeJson(join(root, 'packages/shared/package.json'), { name: '@x/shared', version: '0.16.3' })
    const result = checkRelease('v1.0.2', root)
    expect(result.ok).toBe(false)
    const text = result.errors.join('\n')
    expect(text).toContain('package.json: version is 1.0.1, expected 1.0.2')
    expect(text).toContain('packages/shared/package.json: version is 0.16.3, expected 1.0.2')
    expect(text).toContain('release-notes/1.0.2.md is missing')
  })

  it('rejects malformed and prerelease tags before reading anything', () => {
    expect(checkRelease('1.0.1', root).errors[0]).toContain('not of the form vX.Y.Z')
    expect(checkRelease('v1.0.2-beta.1', root).errors[0]).toContain('prerelease tag')
  })
})

describe('CLI', () => {
  it('pass path: exit 0, notes on stdout, summary on stderr', () => {
    makeFixture(root, '1.0.1')
    const { code, stdout, stderr } = runCli(['v1.0.1', '--root', root])
    expect(code).toBe(0)
    expect(stdout).toBe(NOTES)
    expect(stderr).toContain('v1.0.1 OK')
  })

  it('fail path: exit 1, nothing on stdout, reasons on stderr', () => {
    makeFixture(root, '1.0.1', { notes: null })
    const { code, stdout, stderr } = runCli(['v1.0.1', '--root', root])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('v1.0.1 FAILED')
    expect(stderr).toContain('1.0.1.md is missing')
  })

  it('usage error without a tag: exit 2', () => {
    expect(runCli([]).code).toBe(2)
  })
})

const FEED = 'owner: tunwinlat\nrepo: muskeg-hub\nprovider: github\nupdaterCacheDirName: muskeg-hub-updater\n'

describe('checkAppUpdateYml', () => {
  const write = (text: string) => {
    const path = join(root, 'app-update.yml')
    writeFileSync(path, text)
    return path
  }

  it('accepts exactly provider/owner/repo/updaterCacheDirName', () => {
    expect(checkAppUpdateYml(write(FEED))).toEqual([])
  })

  it('rejects a token', () => {
    const errors = checkAppUpdateYml(write(`${FEED}token: ghp_x\n`))
    expect(errors.join('\n')).toContain('token key "token"')
  })

  it('rejects publisherName while builds are unsigned', () => {
    const errors = checkAppUpdateYml(write(`${FEED}publisherName:\n  - Someone\n`))
    expect(errors.join('\n')).toContain('unsigned')
  })

  it('rejects any other key and wrong values', () => {
    const errors = checkAppUpdateYml(write(FEED.replace('muskeg-hub\n', 'craft-agents-oss\n') + 'releaseType: draft\n'))
    const text = errors.join('\n')
    expect(text).toContain('unexpected key "releaseType"')
    expect(text).toContain('repo is "craft-agents-oss"')
  })

  it('requires the expected publishers once builds are signed', () => {
    const path = write(`${FEED}publisherName:\n  - Current CN\n  - Next CN\n`)
    expect(checkAppUpdateYml(path, ['Current CN', 'Next CN'])).toEqual([])
    expect(checkAppUpdateYml(path, ['Current CN']).join('\n')).toContain('expected ["Current CN"]')
    expect(checkAppUpdateYml(write(FEED), ['Current CN']).join('\n')).toContain('publisherName is undefined')
  })

  it('reports a missing file', () => {
    expect(checkAppUpdateYml(join(root, 'nope.yml'))[0]).toContain('file not found')
  })
})

describe('checkUpdateManifest', () => {
  const INSTALLER = 'Muskeg-Hub-x86_64.AppImage'
  const content = Buffer.from('not really an AppImage\n')
  const sha = createHash('sha512').update(content).digest('base64')
  const manifest = (over: { version?: string; sha512?: string; size?: number; path?: string } = {}) => {
    writeFileSync(join(root, INSTALLER), content)
    const m = [
      `version: ${over.version ?? '1.0.1'}`,
      'files:',
      `  - url: ${INSTALLER}`,
      `    sha512: ${over.sha512 ?? sha}`,
      `    size: ${over.size ?? content.length}`,
      `path: ${over.path ?? INSTALLER}`,
      `sha512: ${over.sha512 ?? sha}`,
      "releaseDate: '2026-12-15T00:00:00.000Z'",
    ].join('\n')
    const path = join(root, 'latest-linux.yml')
    writeFileSync(path, `${m}\n`)
    return path
  }

  it('passes when version, name, size and sha512 match', () => {
    expect(checkUpdateManifest(manifest(), '1.0.1')).toEqual([])
  })

  it('fails on a version that does not match the tag', () => {
    expect(checkUpdateManifest(manifest({ version: '1.0.0' }), '1.0.1')[0]).toContain('version is')
  })

  it('fails when the installer changed after the build', () => {
    const other = createHash('sha512').update('something else').digest('base64')
    const text = checkUpdateManifest(manifest({ sha512: other, size: 3 }), '1.0.1').join('\n')
    expect(text).toContain('sha512 does not match')
    expect(text).toContain('size 3')
  })

  it('fails when path and url disagree or the installer is missing', () => {
    expect(checkUpdateManifest(manifest({ path: 'Muskeg-Hub-x64.AppImage' }), '1.0.1')[0]).toContain('differs from files[0].url')
    const path = manifest()
    rmSync(join(root, INSTALLER))
    expect(checkUpdateManifest(path, '1.0.1')[0]).toContain('which is not at')
  })
})

describe('CLI artifact checks', () => {
  it('checks only the feed when no tag is given; nothing on stdout', () => {
    const path = join(root, 'app-update.yml')
    writeFileSync(path, FEED)
    const ok = runCli(['--app-update-yml', path])
    expect(ok.code).toBe(0)
    expect(ok.stdout).toBe('')
    writeFileSync(path, `${FEED}token: x\n`)
    expect(runCli(['--app-update-yml', path]).code).toBe(1)
  })

  it('tag + feed + manifest: exit 0 and notes on stdout; a bad hash fails the whole run', () => {
    makeFixture(root, '1.0.1')
    const feed = join(root, 'app-update.yml')
    writeFileSync(feed, FEED)
    const installer = join(root, 'Muskeg-Hub-x64.exe')
    writeFileSync(installer, 'exe')
    const sha = createHash('sha512').update('exe').digest('base64')
    const latest = join(root, 'latest.yml')
    writeFileSync(latest, `version: 1.0.1\nfiles:\n  - url: Muskeg-Hub-x64.exe\n    sha512: ${sha}\n    size: 3\npath: Muskeg-Hub-x64.exe\nsha512: ${sha}\n`)
    const pass = runCli(['v1.0.1', '--root', root, '--app-update-yml', feed, '--manifest', latest])
    expect(pass.code).toBe(0)
    expect(pass.stdout).toBe(NOTES)
    writeFileSync(installer, 'tampered')
    const fail = runCli(['v1.0.1', '--root', root, '--app-update-yml', feed, '--manifest', latest])
    expect(fail.code).toBe(1)
    expect(fail.stdout).toBe('')
    expect(fail.stderr).toContain('sha512 does not match Muskeg-Hub-x64.exe')
  })

  it('a manifest without a tag is a usage error', () => {
    expect(runCli(['--manifest', join(root, 'latest.yml')]).code).toBe(2)
  })
})

describe('this checkout', () => {
  it('versions every app package together (only session-mcp-server is independent)', () => {
    const repoRoot = resolve(import.meta.dir, '..', '..', '..')
    const versions = new Set(
      listVersionedPackageJsons(repoRoot).map(
        (path) => (JSON.parse(readFileSync(join(repoRoot, path), 'utf8')) as { version: string }).version,
      ),
    )
    expect(versions.size).toBe(1)
  })
})
