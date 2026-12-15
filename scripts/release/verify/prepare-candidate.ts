#!/usr/bin/env bun
/**
 * Turn the current checkout into a release-path verification candidate for a THROWAWAY repository
 * (docs/releasing.md, "Release path verification"). Never commit the result to tunwinlat/muskeg-hub.
 *
 *   bun scripts/release/verify/prepare-candidate.ts <X.Y.Z> <owner/throwaway-repo> [--ref-label <text>]
 *
 * It edits the working tree only (commit and push it to the throwaway repository yourself):
 * 1. Retargets the update feed: `publish.owner/repo` in apps/electron/electron-builder.yml and
 *    EXPECTED_FEED in scripts/release/check-release.ts, so the packaged app updates from the
 *    throwaway repository and `release:check --app-update-yml` accepts it.
 * 2. Bumps every app-versioned package.json (docs/releasing.md section 1) to X.Y.Z.
 * 3. Writes apps/electron/resources/release-notes/X.Y.Z.md from next.md's bullets plus a marker line
 *    (unless the note already exists, e.g. a real version being rebuilt for the rehearsal).
 * 4. Rewrites the workspace `version` lines in bun.lock (what `bun install` would do), so the
 *    candidate passes `bun install --frozen-lockfile` with the CI-pinned bun.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..', '..')
const REAL_REPO = 'tunwinlat/muskeg-hub'
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
/** Versioned independently (docs/releasing.md section 1). */
const NOT_APP_VERSIONED = new Set(['packages/session-mcp-server'])

function die(msg: string): never {
  console.error(`prepare-candidate: ${msg}`)
  process.exit(2)
}

/** owner/repo as GitHub resolves it: a trailing `.git` (any case, repeated) names the same repository. */
export function normalizeRepo(repo: string): string {
  return repo.replace(/(\.git)+$/i, '')
}

/** GitHub owner and repository names are case-insensitive. */
export function isRealRepo(repo: string): boolean {
  return normalizeRepo(repo).toLowerCase() === REAL_REPO
}

export function retargetBuilderYml(text: string, owner: string, repo: string): string {
  const re = /(^publish:\n(?:[ \t]+.*\n)*?[ \t]+owner:[ \t]*)\S+(\n(?:[ \t]+.*\n)*?[ \t]+repo:[ \t]*)\S+/m
  if (!re.test(text)) throw new Error('publish.owner/repo not found in electron-builder.yml')
  return text.replace(re, `$1${owner}$2${repo}`)
}

export function retargetCheckRelease(text: string, owner: string, repo: string): string {
  const re = /(export const EXPECTED_FEED = \{[^}]*?owner: ')[^']+(',\s*repo: ')[^']+(')/
  if (!re.test(text)) throw new Error('EXPECTED_FEED not found in check-release.ts')
  return text.replace(re, `$1${owner}$2${repo}$3`)
}

/** Bump the workspace entries' versions (the "workspaces" block only, never package entries). */
export function bumpLockfile(text: string, from: string, to: string): string {
  const end = text.indexOf('\n  "packages": {')
  if (end < 0) throw new Error('bun.lock has no "packages" block')
  const head = text.slice(0, end).replace(new RegExp(`^(      "version": ")${from.replace(/\./g, '\\.')}(",)$`, 'gm'), `$1${to}$2`)
  return head + text.slice(end)
}

export function candidateNotes(nextMd: string, version: string, label: string): string {
  // Keep the next.md sections that have bullets; drop the intro paragraph and empty headings.
  const sections = nextMd.split(/^(?=## )/m).slice(1)
  const kept = sections.filter((s) => /^\s*[-*] /m.test(s)).map((s) => s.trim())
  const intro = `Verification candidate ${version} (${label}). TEST ONLY: built for release-path verification in a throwaway repository, not a Muskeg Hub release.`
  return [intro, ...(kept.length ? kept : ['## Improvements\n\n- No pending notes in next.md for this candidate.'])].join('\n\n') + '\n'
}

function appVersionedPackageJsons(): string[] {
  const out = ['package.json']
  for (const dir of ['apps', 'packages']) {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${name}`
      if (NOT_APP_VERSIONED.has(rel)) continue
      if (existsSync(join(ROOT, rel, 'package.json'))) out.push(`${rel}/package.json`)
    }
  }
  return out
}

function main() {
  const [version, feedArg, ...rest] = process.argv.slice(2)
  if (!version || !VERSION_RE.test(version)) die('usage: prepare-candidate.ts <X.Y.Z> <owner/repo> [--ref-label <text>]')
  if (!feedArg || !REPO_RE.test(feedArg)) die(`bad repository "${feedArg ?? ''}" (want owner/repo)`)
  const feed = normalizeRepo(feedArg)
  if (isRealRepo(feed)) die(`refusing to prepare a candidate for ${REAL_REPO}: candidates go to a throwaway repository`)
  const labelIdx = rest.indexOf('--ref-label')
  const label = labelIdx >= 0 ? (rest[labelIdx + 1] ?? die('--ref-label needs a value')) : 'local build'
  const [owner, repo] = feed.split('/')

  const yml = join(ROOT, 'apps/electron/electron-builder.yml')
  writeFileSync(yml, retargetBuilderYml(readFileSync(yml, 'utf8'), owner, repo))
  const chk = join(ROOT, 'scripts/release/check-release.ts')
  writeFileSync(chk, retargetCheckRelease(readFileSync(chk, 'utf8'), owner, repo))
  console.log(`feed -> github ${owner}/${repo}`)

  const fromVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string
  for (const rel of appVersionedPackageJsons()) {
    const p = join(ROOT, rel)
    const text = readFileSync(p, 'utf8')
    const next = text.replace(/^(\s*"version":\s*")[^"]+(")/m, `$1${version}$2`)
    if (next === text && !text.includes(`"version": "${version}"`)) die(`no "version" field in ${rel}`)
    writeFileSync(p, next)
  }
  console.log(`version -> ${version} in ${appVersionedPackageJsons().length} package.json files`)
  const lock = join(ROOT, 'bun.lock')
  writeFileSync(lock, bumpLockfile(readFileSync(lock, 'utf8'), fromVersion, version))

  const notesDir = join(ROOT, 'apps/electron/resources/release-notes')
  const note = join(notesDir, `${version}.md`)
  if (existsSync(note)) {
    console.log(`release note ${version}.md exists; kept`)
  } else {
    writeFileSync(note, candidateNotes(readFileSync(join(notesDir, 'next.md'), 'utf8'), version, label))
    console.log(`release note ${version}.md written`)
  }
  console.log('next: bun install --frozen-lockfile (must pass), then commit to the throwaway repository only')
}

if (import.meta.main) {
  try {
    main()
  } catch (e) {
    die((e as Error).message)
  }
}
