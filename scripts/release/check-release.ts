#!/usr/bin/env bun
/**
 * Release gate for the GitHub release workflow (contract: docs/releasing.md).
 *
 *   bun run release:check v1.0.1 > release-notes.md
 *
 * Given a tag `vX.Y.Z` it checks that:
 *   1. the tag is a plain `vX.Y.Z` (prerelease tags are not released yet, see docs/releasing.md);
 *   2. every workspace package.json that follows the app version (the root plus `apps/*` and
 *      `packages/*`, except INDEPENDENTLY_VERSIONED) has `"version": "X.Y.Z"`;
 *   3. `apps/electron/resources/release-notes/X.Y.Z.md` exists and has content beyond headings.
 *
 * On success it prints the notes file verbatim on stdout (the GitHub Release body) and exits 0.
 * On failure it prints every problem on stderr and exits 1. Diagnostics always go to stderr, so
 * stdout can be redirected straight into the release body file.
 *
 * Options: `--root <dir>` checks another checkout (used by the tests with a temp fixture).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'

/** Workspace packages with their own version line; never bumped with the app. */
export const INDEPENDENTLY_VERSIONED = ['packages/session-mcp-server'] as const

/** Where the per-version release notes live (also bundled into the app). */
export const RELEASE_NOTES_DIR = 'apps/electron/resources/release-notes'

const TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const PRERELEASE_TAG_RE = /^v\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/

export interface PackageVersion {
  /** package.json path relative to the root, e.g. `apps/electron/package.json` */
  path: string
  version: string | undefined
}

export interface ReleaseCheckResult {
  ok: boolean
  tag: string
  /** `X.Y.Z` parsed from the tag, or null when the tag is malformed */
  version: string | null
  errors: string[]
  /** package.json files that must carry the release version */
  packages: PackageVersion[]
  /** Notes file relative to the root (null when the tag is malformed) */
  notesPath: string | null
  /** Notes file contents when it exists and is valid, else null */
  notes: string | null
}

/** Parse `vX.Y.Z` into `X.Y.Z`, or null. */
export function parseReleaseTag(tag: string): string | null {
  const match = TAG_RE.exec(tag.trim())
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

/**
 * Package.json files that follow the app version: the root plus every workspace matched by the
 * root `workspaces` globs (only `dir/*` patterns are used in this repo), minus
 * INDEPENDENTLY_VERSIONED.
 */
export function listVersionedPackageJsons(rootDir: string): string[] {
  const rootPkg = readJson(join(rootDir, 'package.json'))
  const patterns = Array.isArray(rootPkg.workspaces) ? (rootPkg.workspaces as string[]) : []
  const found = new Set<string>(['package.json'])
  for (const pattern of patterns) {
    if (!pattern.endsWith('/*') || pattern.slice(0, -2).includes('*')) {
      throw new Error(`Unsupported workspaces pattern "${pattern}" (expected "dir/*")`)
    }
    const base = pattern.slice(0, -2)
    const baseAbs = join(rootDir, base)
    if (!existsSync(baseAbs)) continue
    for (const entry of readdirSync(baseAbs).sort()) {
      const dir = `${base}/${entry}`
      if ((INDEPENDENTLY_VERSIONED as readonly string[]).includes(dir)) continue
      const pkgPath = join(rootDir, dir, 'package.json')
      if (statSync(join(rootDir, dir)).isDirectory() && existsSync(pkgPath)) {
        found.add(`${dir}/package.json`)
      }
    }
  }
  return [...found]
}

/** True when the notes have content beyond Markdown headings and blank lines. */
export function hasNotesContent(markdown: string): boolean {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line !== '' && !line.startsWith('#') && !/^<!--.*-->$/.test(line))
}

export function checkRelease(tag: string, rootDir: string): ReleaseCheckResult {
  const errors: string[] = []
  const version = parseReleaseTag(tag)
  const result: ReleaseCheckResult = {
    ok: false,
    tag,
    version,
    errors,
    packages: [],
    notesPath: null,
    notes: null,
  }

  if (!version) {
    if (PRERELEASE_TAG_RE.test(tag.trim())) {
      errors.push(
        `Tag "${tag}" is a prerelease tag. Only stable vX.Y.Z tags are released for now (docs/releasing.md, "Channels and prereleases").`,
      )
    } else {
      errors.push(`Tag "${tag}" is not of the form vX.Y.Z (for example v1.0.1).`)
    }
    return result
  }

  for (const path of listVersionedPackageJsons(rootDir)) {
    let pkgVersion: string | undefined
    try {
      const v = readJson(join(rootDir, path)).version
      pkgVersion = typeof v === 'string' ? v : undefined
    } catch (err) {
      errors.push(`${path}: cannot read (${(err as Error).message})`)
      continue
    }
    result.packages.push({ path, version: pkgVersion })
    if (pkgVersion !== version) {
      errors.push(`${path}: version is ${pkgVersion ?? '(missing)'}, expected ${version} from tag ${tag}`)
    }
  }

  const notesPath = `${RELEASE_NOTES_DIR}/${version}.md`
  result.notesPath = notesPath
  const notesAbs = join(rootDir, notesPath)
  if (!existsSync(notesAbs)) {
    errors.push(
      `${notesPath} is missing. Move the bullets from ${RELEASE_NOTES_DIR}/next.md into it (docs/releasing.md, "Release notes").`,
    )
  } else {
    const notes = readFileSync(notesAbs, 'utf8')
    if (!hasNotesContent(notes)) {
      errors.push(`${notesPath} has no content beyond headings.`)
    } else {
      result.notes = notes
    }
  }

  result.ok = errors.length === 0
  return result
}

function parseArgs(argv: string[]): { tag?: string; root: string } {
  let tag: string | undefined
  let root = resolve(import.meta.dir, '..', '..')
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--root') {
      const value = argv[++i]
      if (!value) throw new Error('--root needs a directory')
      root = resolve(value)
    } else if (arg === '-h' || arg === '--help') {
      return { root }
    } else if (!tag) {
      tag = arg
    } else {
      throw new Error(`Unexpected argument: ${arg}`)
    }
  }
  return { tag, root }
}

export function main(argv: string[]): number {
  let args: { tag?: string; root: string }
  try {
    args = parseArgs(argv)
  } catch (err) {
    console.error(`release:check: ${(err as Error).message}`)
    return 2
  }
  if (!args.tag) {
    console.error('Usage: bun run release:check vX.Y.Z [--root <dir>] > release-notes.md')
    return 2
  }

  const result = checkRelease(args.tag, args.root)
  const where = relative(process.cwd(), args.root) || '.'
  if (!result.ok) {
    console.error(`release:check: ${result.tag} FAILED (${where})`)
    for (const error of result.errors) console.error(`  - ${error}`)
    return 1
  }
  console.error(
    `release:check: ${result.tag} OK (${where}): ${result.packages.length} package.json files at ${result.version}, notes ${result.notesPath}`,
  )
  process.stdout.write(result.notes!.endsWith('\n') ? result.notes! : `${result.notes}\n`)
  return 0
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)))
}
