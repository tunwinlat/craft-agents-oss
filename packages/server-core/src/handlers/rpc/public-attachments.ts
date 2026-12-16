import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import type { StoredAttachment } from '@craft-agent/core/types'

const UPLOAD_TTL_MS = 15 * 60_000
type Upload = {
  clientId: string
  sessionId: string
  claimed: boolean
  timeout: ReturnType<typeof setTimeout>
  removeFiles: () => void
}

const uploadsByManager = new WeakMap<object, Map<string, Upload>>()

/** Only files created by the upload handler are eligible for rollback. */
export function recordPublicUpload(
  manager: object,
  clientId: string,
  sessionId: string,
  id: string,
  paths: readonly string[],
  warn: (message: string) => void,
): void {
  const files = paths.flatMap(path => {
    try {
      const { dev, ino } = lstatSync(path)
      return [{ path, canonicalPath: realpathSync(path), dev, ino }]
    } catch {
      return []
    }
  })
  const removeFiles = () => {
    for (const { path, canonicalPath, dev, ino } of files) {
      try {
        const current = lstatSync(path)
        if (current.dev === dev && current.ino === ino && realpathSync(path) === canonicalPath) unlinkSync(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn('Could not remove a rejected public-only attachment file.')
      }
    }
  }

  let uploads = uploadsByManager.get(manager)
  if (!uploads) {
    uploads = new Map()
    uploadsByManager.set(manager, uploads)
  }
  const pending = uploads
  const timeout = setTimeout(() => {
    const upload = pending.get(id)
    if (!upload || upload.claimed) return
    pending.delete(id)
    upload.removeFiles()
  }, UPLOAD_TTL_MS)
  timeout.unref()
  pending.set(id, { clientId, sessionId, claimed: false, timeout, removeFiles })
}

/** Claim once so a concurrent rejected send cannot remove a file from an admitted message. */
export function claimPublicUploads(
  manager: object,
  clientId: string,
  sessionId: string,
  attachments: readonly StoredAttachment[] | undefined,
) {
  const uploads = uploadsByManager.get(manager)
  if (!uploads || !Array.isArray(attachments)) return undefined

  const claimed = new Map<string, Upload>()
  for (const attachment of attachments) {
    const id = attachment?.id
    const upload = uploads.get(id)
    if (!upload) continue
    if (upload.clientId !== clientId || upload.sessionId !== sessionId || upload.claimed) {
      throw new Error('Attachment not available.')
    }
    claimed.set(id, upload)
  }
  if (claimed.size === 0) return undefined

  for (const upload of claimed.values()) {
    upload.claimed = true
    clearTimeout(upload.timeout)
  }
  return {
    finish(removeFiles: boolean) {
      for (const [id, upload] of claimed) {
        uploads.delete(id)
        if (removeFiles) upload.removeFiles()
      }
    },
  }
}
