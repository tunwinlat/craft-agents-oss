import { basename } from 'node:path'

/** What a file read RPC reports about one read (#104). */
export interface FileReadLogEntry {
  /** The RPC, for example `readDataUrl`. */
  rpc: string
  /** Path of the file read. Only its base name is logged. */
  path: string
  /** Bytes the handler returns (size of the data URL for the data URL RPCs). */
  bytes: number
  /** Time for the whole handler, in milliseconds. */
  ms: number
  /** Part of `ms` spent on path validation and the Private check, before any file I/O. */
  checkMs: number
}

type DebugLogger = { debug: (...args: unknown[]) => void }

/**
 * Debug-level record of one file read RPC, so a slow or repeated image load can be traced from the
 * server log. Successful reads weren't logged before, which made #104 hard to investigate. The path is
 * reduced to its base name: folder names carry session ids and workspace layout. No content is logged.
 */
export function logFileRead(logger: DebugLogger, entry: FileReadLogEntry): void {
  logger.debug('[file-read]', {
    rpc: entry.rpc,
    file: basename(entry.path),
    bytes: entry.bytes,
    ms: Math.round(entry.ms),
    checkMs: Math.round(entry.checkMs),
  })
}
