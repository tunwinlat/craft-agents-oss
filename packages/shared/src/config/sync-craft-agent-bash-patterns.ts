#!/usr/bin/env bun

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getCraftAgentReadOnlyBashPatterns } from './cli-domains.ts'

interface AllowedBashEntry {
  pattern: string
  comment?: string
}

interface PermissionsConfig {
  version?: string
  allowedBashPatterns?: AllowedBashEntry[]
  [key: string]: unknown
}

// Only the legacy `craft-agent` entries are generated. `muskeg-hub` is intentionally never
// allow-listed (the bare name is also the desktop launcher, so it must always prompt):
// a re-sync neither generates `^muskeg-hub` entries nor keeps stray ones in the bundled file.
function isCraftAgentPattern(entry: AllowedBashEntry): boolean {
  return typeof entry.pattern === 'string' && entry.pattern.startsWith('^craft-agent\\s')
}

function isMuskegHubPattern(entry: AllowedBashEntry): boolean {
  return typeof entry.pattern === 'string' && /^\^?\(?muskeg-hub/.test(entry.pattern)
}

export function syncCraftAgentPatterns(config: PermissionsConfig): PermissionsConfig {
  const patterns = config.allowedBashPatterns ?? []
  const firstCraftIndex = patterns.findIndex(isCraftAgentPattern)

  const withoutCraft = patterns.filter(entry => !isCraftAgentPattern(entry) && !isMuskegHubPattern(entry))
  const generated = getCraftAgentReadOnlyBashPatterns()

  // Position of the first craft-agent entry among the entries that are kept
  const insertAt = firstCraftIndex >= 0
    ? patterns.slice(0, firstCraftIndex).filter(entry => !isMuskegHubPattern(entry)).length
    : withoutCraft.length
  const nextAllowedBashPatterns = [
    ...withoutCraft.slice(0, insertAt),
    ...generated,
    ...withoutCraft.slice(insertAt),
  ]

  return {
    ...config,
    allowedBashPatterns: nextAllowedBashPatterns,
  }
}

function main() {
  const targetPath = process.argv[2]
    ? resolve(process.argv[2])
    : resolve(process.cwd(), 'apps/electron/resources/permissions/default.json')

  const config = JSON.parse(readFileSync(targetPath, 'utf-8')) as PermissionsConfig
  const nextConfig = syncCraftAgentPatterns(config)

  writeFileSync(targetPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf-8')
  process.stdout.write(`Synced Muskeg Hub CLI (legacy craft-agent alias) bash patterns in ${targetPath}\n`)
}

if (import.meta.main) {
  main()
}
