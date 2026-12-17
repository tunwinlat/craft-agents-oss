import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getCraftAgentReadOnlyBashPatterns } from '../src/config/cli-domains.ts'
import { syncCraftAgentPatterns } from '../src/config/sync-craft-agent-bash-patterns.ts'

type AllowedBashEntry = { pattern: string; comment?: string }

describe('permissions craft-agent allowlist sync', () => {
  it('keeps default.json craft-agent read-only rules aligned with shared CLI domain policy', () => {
    const permissionsPath = resolve(import.meta.dir, '../../../apps/electron/resources/permissions/default.json')
    const permissions = JSON.parse(readFileSync(permissionsPath, 'utf-8')) as {
      allowedBashPatterns?: AllowedBashEntry[]
    }

    const actual = (permissions.allowedBashPatterns ?? [])
      .filter(entry => typeof entry.pattern === 'string' && entry.pattern.startsWith('^craft-agent\\s'))
      .map(entry => ({ pattern: entry.pattern, comment: entry.comment ?? '' }))
      .sort((a, b) => a.pattern.localeCompare(b.pattern))

    const expected = getCraftAgentReadOnlyBashPatterns()
      .map(entry => ({ pattern: entry.pattern, comment: entry.comment }))
      .sort((a, b) => a.pattern.localeCompare(b.pattern))

    expect(actual).toEqual(expected)
  })

  it('never generates or ships ^muskeg-hub allow patterns (the bare name is the desktop launcher)', () => {
    const permissionsPath = resolve(import.meta.dir, '../../../apps/electron/resources/permissions/default.json')
    const permissions = JSON.parse(readFileSync(permissionsPath, 'utf-8')) as {
      allowedBashPatterns?: AllowedBashEntry[]
    }
    const generated = getCraftAgentReadOnlyBashPatterns()
    expect(generated.length).toBeGreaterThan(0)
    for (const entry of [...generated, ...(permissions.allowedBashPatterns ?? [])]) {
      expect(entry.pattern).not.toContain('muskeg-hub')
      expect(entry.comment ?? '').not.toContain('muskeg-hub')
    }
  })

  it('a re-sync is stable, emits only craft-agent entries and drops stray muskeg-hub entries', () => {
    const input = {
      version: 'x',
      allowedBashPatterns: [
        { pattern: '^ls\\b' },
        { pattern: '^muskeg-hub\\s+source\\s+list\\b' },
        { pattern: '^craft-agent\\s+old\\b' },
        { pattern: '^(muskeg-hub)\\s' },
        { pattern: '^rg\\b' },
      ],
    }
    const once = syncCraftAgentPatterns(input)
    const patterns = (once.allowedBashPatterns ?? []).map(entry => entry.pattern)
    expect(patterns.some(pattern => pattern.includes('muskeg-hub'))).toBe(false)
    expect(patterns.filter(pattern => pattern.startsWith('^craft-agent\\s')).length).toBe(getCraftAgentReadOnlyBashPatterns().length)
    expect(patterns[0]).toBe('^ls\\b')
    expect(patterns.at(-1)).toBe('^rg\\b')
    expect(syncCraftAgentPatterns(once)).toEqual(once)
  })
})
