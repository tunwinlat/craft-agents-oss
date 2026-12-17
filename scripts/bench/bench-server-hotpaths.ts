#!/usr/bin/env bun
/**
 * In-process timing and heap cost of the server's per-session hot paths, using the real functions
 * (no server, no RPC):
 *   load      readSessionJsonl (read + split + JSON.parse) + storedToMessage on every message
 *             = what SessionManager.loadMessagesFromDisk does the first time a client opens a session
 *   enqueue   messageToStored on every message          = SessionManager.enqueuePersist, run on EVERY persist call
 *   write     JSON.stringify + path-portable replace + join of every line
 *             = SessionPersistenceQueue.write minus the file write (runs once per 500 ms of quiet)
 *   wire      JSON.stringify of the Session object the `sessions:getMessages` handler returns
 * and the retained JS heap per loaded session (heap delta after GC with the messages held live).
 *
 *   bun scripts/bench/bench-server-hotpaths.ts /path/to/fixture/workspaces/bench/sessions 261201-bench-0400 ...
 */
import { join, dirname } from 'node:path'
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { heapStats } from 'bun:jsc'
import { readSessionJsonl, makeSessionPathPortable } from '../../packages/shared/src/sessions/jsonl.ts'
import { storedToMessage, messageToStored } from '../../packages/core/src/types/message-mapper.ts'

const { sessionPersistenceQueue } = await import('../../packages/shared/src/sessions/storage.ts')
const [sessionsDir, ...ids] = process.argv.slice(2)
if (!sessionsDir || ids.length === 0) {
  console.error('usage: bun scripts/bench/bench-server-hotpaths.ts <sessionsDir> <sessionId>...')
  process.exit(2)
}

const heapMB = () => { Bun.gc(true); return heapStats().heapSize / 1048576 }
const timeIt = <T>(fn: () => T): [T, number] => { const t = performance.now(); const r = fn(); return [r, performance.now() - t] }
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

const held: unknown[] = []
/** Real SessionPersistenceQueue flush of a copy of the session: wall time, and the longest event-loop stall during it. */
async function flushCost(id: string, file: string, messages: ReturnType<typeof messageToStored>[]) {
  const ws = mkdtempSync(join(tmpdir(), 'bench-persist-'))
  const dir = join(ws, 'sessions', id)
  mkdirSync(dir, { recursive: true })
  copyFileSync(file, join(dir, 'session.jsonl'))
  const base = readSessionJsonl(join(dir, 'session.jsonl'))!
  const session = { ...base, workspaceRootPath: ws, messages }
  let maxLag = 0
  let last = performance.now()
  const iv = setInterval(() => { const now = performance.now(); maxLag = Math.max(maxLag, now - last - 1); last = now }, 1)
  const t0 = performance.now()
  sessionPersistenceQueue.enqueue(session as never)
  await sessionPersistenceQueue.flush(id)
  const wall = performance.now() - t0
  clearInterval(iv)
  rmSync(ws, { recursive: true, force: true })
  return { wall, maxLag }
}

console.log('session'.padEnd(26) + ['load ms', 'enqueue ms', 'write-CPU ms', 'wire JSON ms', 'retained MB', 'jsonl MB', 'flush ms', 'max stall ms'].map(s => s.padStart(14)).join(''))
for (const id of ids) {
  const file = join(sessionsDir, id, 'session.jsonl')
  const jsonlMB = (await Bun.file(file).size) / 1048576
  const before = heapMB()
  const [stored, tRead] = timeIt(() => readSessionJsonl(file)!)
  const [messages, tMap] = timeIt(() => stored.messages.map(storedToMessage))
  held.push(messages) // what ManagedSession.messages keeps resident
  // The StoredSession copy is garbage after load; drop it before measuring retention.
  const storedMsgs = stored.messages.length
  ;(stored as { messages: unknown }).messages = []
  const after = heapMB()

  const enq = Array.from({ length: 5 }, () => timeIt(() => messages.map(messageToStored))[1])
  const storedAgain = messages.map(messageToStored)
  const dir = dirname(file)
  const wr = Array.from({ length: 3 }, () => timeIt(() => {
    const lines = storedAgain.map(m => makeSessionPathPortable(JSON.stringify(m), dir))
    return lines.join('\n').length
  })[1])
  const wire = Array.from({ length: 3 }, () => timeIt(() => JSON.stringify({ id, messages }).length)[1])

  const fl = await flushCost(id, file, storedAgain)
  console.log(id.padEnd(26) + [tRead + tMap, median(enq), median(wr), median(wire), after - before, jsonlMB, fl.wall, fl.maxLag]
    .map(n => n.toFixed(1).padStart(14)).join('') + `   (${storedMsgs} msgs)`)
}
console.log(`total retained after ${ids.length} sessions: ${(heapMB()).toFixed(0)} MB JS heap (${held.length} held)`)
