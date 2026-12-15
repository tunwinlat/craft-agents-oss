#!/usr/bin/env bun
/**
 * Release gate for the GitHub release workflow (contract: docs/releasing.md).
 *
 *   bun run --silent release:check v1.0.1 > release-notes.md
 *   bun run --silent release:check v1.0.1 \
 *     --app-update-yml apps/electron/release/linux-unpacked/resources/app-update.yml \
 *     --manifest apps/electron/release/latest-linux.yml
 *   bun run --silent release:check --app-update-yml <path>        # feed check only
 *
 * With a tag `vX.Y.Z` it checks that:
 *   1. the tag is a plain `vX.Y.Z` (prerelease tags are not released yet, see docs/releasing.md);
 *   2. every workspace package.json that follows the app version (the root plus `apps/*` and
 *      `packages/*`, except INDEPENDENTLY_VERSIONED) has `"version": "X.Y.Z"`;
 *   3. `apps/electron/resources/release-notes/X.Y.Z.md` exists and has content beyond headings.
 *
 * Optional artifact checks (repeatable flags):
 *   --app-update-yml <path>  a packaged resources/app-update.yml holds exactly provider: github,
 *                            owner, repo and updaterCacheDirName (no token, no publisherName, no
 *                            other key). With --publisher-name it must instead also carry exactly
 *                            those publisher names (for when Windows builds are signed).
 *   --publisher-name <CN>    expected Windows signing publisher (repeat for rotation).
 *   --manifest <latest.yml>  an update manifest (latest.yml / latest-linux.yml) says version X.Y.Z
 *                            (needs a tag), names one file, and that file (next to the manifest,
 *                            or in --assets-dir) matches the manifest's sha512 and size.
 *   --assets-dir <dir>       where --manifest looks for installers (default: the manifest's dir).
 *
 * On success with a tag it prints the notes file verbatim on stdout (the GitHub Release body) and
 * exits 0. On failure it prints every problem on stderr and exits 1; usage errors exit 2.
 * Diagnostics always go to stderr, so stdout can be redirected straight into the release body.
 * `--root <dir>` checks another checkout (used by the tests with a temp fixture).
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'fs'
import { createHash } from 'crypto'
import { basename, dirname, join, relative, resolve } from 'path'

/** Workspace packages with their own version line; never bumped with the app. */
export const INDEPENDENTLY_VERSIONED = ['packages/session-mcp-server'] as const

/** Where the per-version release notes live (also bundled into the app). */
export const RELEASE_NOTES_DIR = 'apps/electron/resources/release-notes'

/** The update feed every packaged build must point at (electron-builder.yml `publish`). */
export const EXPECTED_FEED = {
  provider: 'github',
  owner: 'tunwinlat',
  repo: 'muskeg-hub',
  updaterCacheDirName: 'muskeg-hub-updater',
} as const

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

function readYaml(path: string): unknown {
  return Bun.YAML.parse(readFileSync(path, 'utf8'))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

/**
 * Check a packaged `resources/app-update.yml`. Unsigned builds (no expected publishers): exactly
 * the EXPECTED_FEED keys and values. Signed builds: the same plus `publisherName` equal to the
 * expected list. Anything else (a token, `private`, a custom host, ...) is an error.
 */
export function checkAppUpdateYml(path: string, expectedPublishers: readonly string[] = []): string[] {
  const label = `app-update.yml (${path})`
  if (!existsSync(path)) return [`${label}: file not found`]
  let doc: unknown
  try {
    doc = readYaml(path)
  } catch (err) {
    return [`${label}: invalid YAML (${(err as Error).message})`]
  }
  if (!isRecord(doc)) return [`${label}: expected a YAML mapping`]

  const errors: string[] = []
  const allowed = new Set<string>(Object.keys(EXPECTED_FEED))
  if (expectedPublishers.length > 0) allowed.add('publisherName')
  for (const key of Object.keys(doc)) {
    if (!allowed.has(key)) {
      if (/token/i.test(key)) errors.push(`${label}: contains a token key "${key}"; feeds must never carry credentials`)
      else if (key === 'publisherName') {
        errors.push(`${label}: has publisherName ${JSON.stringify(doc[key])} but this build is unsigned, so every update would be rejected`)
      } else errors.push(`${label}: unexpected key "${key}" (allowed: ${[...allowed].join(', ')})`)
    }
  }
  for (const [key, value] of Object.entries(EXPECTED_FEED)) {
    if (doc[key] !== value) errors.push(`${label}: ${key} is ${JSON.stringify(doc[key])}, expected ${JSON.stringify(value)}`)
  }
  if (expectedPublishers.length > 0) {
    const actual = doc.publisherName
    const list = Array.isArray(actual) ? actual : actual == null ? [] : [actual]
    const same = list.length === expectedPublishers.length && expectedPublishers.every((name) => list.includes(name))
    if (!same) {
      errors.push(`${label}: publisherName is ${JSON.stringify(actual)}, expected ${JSON.stringify(expectedPublishers)}`)
    }
  }
  return errors
}

/** base64 sha512 of a file, streamed (installers are hundreds of MB). */
export function sha512Base64(path: string): string {
  const hash = createHash('sha512')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(8 * 1024 * 1024)
    let bytes: number
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('base64')
}

/**
 * Check an electron-builder update manifest against the release version and the installer it
 * names: `version`, a single `files` entry whose url equals `path`, matching top-level and
 * per-file sha512, and the installer's real sha512 and size.
 */
export function checkUpdateManifest(manifestPath: string, version: string, assetsDir?: string): string[] {
  const label = basename(manifestPath)
  if (!existsSync(manifestPath)) return [`${label}: file not found at ${manifestPath}`]
  let doc: unknown
  try {
    doc = readYaml(manifestPath)
  } catch (err) {
    return [`${label}: invalid YAML (${(err as Error).message})`]
  }
  if (!isRecord(doc)) return [`${label}: expected a YAML mapping`]

  const errors: string[] = []
  if (String(doc.version) !== version) errors.push(`${label}: version is ${JSON.stringify(doc.version)}, expected ${version}`)
  const files = Array.isArray(doc.files) ? doc.files.filter(isRecord) : []
  if (files.length !== 1) {
    errors.push(`${label}: expected exactly one entry in files, found ${files.length}`)
    return errors
  }
  const file = files[0]!
  const url = typeof file.url === 'string' ? file.url : ''
  if (!url || url.includes('/') || url.includes('\\')) {
    errors.push(`${label}: files[0].url must be a bare file name, got ${JSON.stringify(file.url)}`)
    return errors
  }
  if (doc.path !== url) errors.push(`${label}: path ${JSON.stringify(doc.path)} differs from files[0].url ${JSON.stringify(url)}`)
  if (doc.sha512 !== file.sha512) errors.push(`${label}: top-level sha512 differs from files[0].sha512`)

  const installer = join(assetsDir ?? dirname(manifestPath), url)
  if (!existsSync(installer)) {
    errors.push(`${label}: names ${url}, which is not at ${installer}`)
    return errors
  }
  const size = statSync(installer).size
  if (Number(file.size) !== size) errors.push(`${label}: size ${String(file.size)} but ${url} is ${size} bytes`)
  const actual = sha512Base64(installer)
  if (file.sha512 !== actual) errors.push(`${label}: sha512 does not match ${url} (file hashes to ${actual})`)
  return errors
}

interface CliArgs {
  tag?: string
  root: string
  appUpdateYmls: string[]
  publisherNames: string[]
  manifests: string[]
  assetsDir?: string
  help: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    root: resolve(import.meta.dir, '..', '..'),
    appUpdateYmls: [],
    publisherNames: [],
    manifests: [],
    help: false,
  }
  const value = (flag: string, i: number): string => {
    const v = argv[i]
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    switch (arg) {
      case '--root':
        args.root = resolve(value(arg, ++i))
        break
      case '--app-update-yml':
        args.appUpdateYmls.push(resolve(value(arg, ++i)))
        break
      case '--publisher-name':
        args.publisherNames.push(value(arg, ++i))
        break
      case '--manifest':
        args.manifests.push(resolve(value(arg, ++i)))
        break
      case '--assets-dir':
        args.assetsDir = resolve(value(arg, ++i))
        break
      case '-h':
      case '--help':
        args.help = true
        break
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
        if (args.tag) throw new Error(`Unexpected argument: ${arg}`)
        args.tag = arg
    }
  }
  return args
}

const USAGE = `Usage: bun run --silent release:check [vX.Y.Z] [--app-update-yml <path>]... [--publisher-name <CN>]...
                                    [--manifest <latest.yml>]... [--assets-dir <dir>] [--root <dir>]
A tag is required unless only --app-update-yml is given. See docs/releasing.md.`

export function main(argv: string[]): number {
  let args: CliArgs
  try {
    args = parseArgs(argv)
  } catch (err) {
    console.error(`release:check: ${(err as Error).message}\n${USAGE}`)
    return 2
  }
  if (args.help) {
    console.error(USAGE)
    return 0
  }
  if (!args.tag && (args.manifests.length > 0 || args.appUpdateYmls.length === 0)) {
    console.error(USAGE)
    return 2
  }

  const errors: string[] = []
  let result: ReleaseCheckResult | null = null
  if (args.tag) {
    result = checkRelease(args.tag, args.root)
    errors.push(...result.errors)
  }
  for (const path of args.appUpdateYmls) errors.push(...checkAppUpdateYml(path, args.publisherNames))
  if (result?.version) {
    for (const path of args.manifests) errors.push(...checkUpdateManifest(path, result.version, args.assetsDir))
  }

  const where = relative(process.cwd(), args.root) || '.'
  const subject = args.tag ?? 'app-update.yml'
  if (errors.length > 0) {
    console.error(`release:check: ${subject} FAILED (${where})`)
    for (const error of errors) console.error(`  - ${error}`)
    return 1
  }
  const parts: string[] = []
  if (result) parts.push(`${result.packages.length} package.json files at ${result.version}, notes ${result.notesPath}`)
  if (args.appUpdateYmls.length) parts.push(`${args.appUpdateYmls.length} app-update.yml ok`)
  if (args.manifests.length) parts.push(`${args.manifests.length} manifest(s) match their installers`)
  console.error(`release:check: ${subject} OK (${where}): ${parts.join('; ')}`)
  if (result?.notes) process.stdout.write(result.notes.endsWith('\n') ? result.notes : `${result.notes}\n`)
  return 0
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)))
}
