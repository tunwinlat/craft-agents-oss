import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  checkRelease,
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
