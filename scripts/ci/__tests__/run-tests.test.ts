import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Failure-path tests for scripts/ci/run-tests.sh. The runner is driven with a fake test command
 * (RUN_TESTS_CMD) and a fixture file list, so no real test file is executed and the runner cannot
 * recurse into itself.
 */
const RUNNER = resolve(import.meta.dir, '..', 'run-tests.sh')

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-tests-'))
  // Fake `bun test <path>`: paths containing "fail" fail; paths containing "flaky" fail once.
  writeFileSync(
    join(dir, 'fake.sh'),
    [
      '#!/usr/bin/env bash',
      'case "$1" in',
      `  *flaky*) m="${dir}/$(basename "$1").seen"; if [ -e "$m" ]; then exit 0; fi; touch "$m"; echo "flaky first run failed"; exit 1;;`,
      '  *fail*) echo "boom in $1"; exit 1;;',
      '  *) exit 0;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  )
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(files: string[], known: string[] = []) {
  writeFileSync(join(dir, 'files.txt'), files.join('\n') + '\n')
  writeFileSync(join(dir, 'known.txt'), known.join('\n') + '\n')
  const proc = Bun.spawnSync(['bash', RUNNER], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      RUN_TESTS_FILE_LIST: join(dir, 'files.txt'),
      RUN_TESTS_KNOWN_FAILING: join(dir, 'known.txt'),
      RUN_TESTS_CMD: `bash ${join(dir, 'fake.sh')}`,
      RUN_TESTS_JOBS: '2',
      RUN_TESTS_TIMEOUT: '20',
    },
  })
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() }
}

describe('scripts/ci/run-tests.sh', () => {
  it('passes when every file passes', () => {
    const r = run(['a/one.test.ts', 'b/two.test.ts'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('2 passed')
  })

  it('fails and names a file that fails and is not allowlisted', () => {
    const r = run(['a/one.test.ts', 'b/fail-me.test.ts'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('b/fail-me.test.ts')
    expect(r.out).toContain('boom in ./b/fail-me.test.ts')
  })

  it('accepts a failing file that is allowlisted (with a trailing reason)', () => {
    const r = run(['a/one.test.ts', 'b/fail-me.test.ts'], ['# comment', '', 'b/fail-me.test.ts  # known reason'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('1 known')
  })

  it('fails when an allowlisted file now passes, so the entry gets removed', () => {
    const r = run(['a/one.test.ts'], ['a/one.test.ts  # fixed'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('now pass')
    expect(r.out).toContain('a/one.test.ts')
  })

  it('fails when an allowlisted file does not exist', () => {
    const r = run(['a/one.test.ts'], ['gone/removed.test.ts  # stale'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('do not match any test file')
    expect(r.out).toContain('gone/removed.test.ts')
  })

  it('does not hide a failure behind an allowlisted file', () => {
    const r = run(['b/fail-me.test.ts', 'c/fail-too.test.ts'], ['b/fail-me.test.ts'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('c/fail-too.test.ts')
  })

  it('reports a file that passes only on retry as FLAKY without failing the run', () => {
    const r = run(['a/flaky-one.test.ts'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('FLAKY')
    expect(r.out).toContain('a/flaky-one.test.ts')
  })
})
