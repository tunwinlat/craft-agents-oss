/**
 * MarkdownVideoBlock - Renders ```video-preview code blocks as an inline video player.
 *
 *   ```video-preview
 *   { "src": "/absolute/path/to/video.mp4", "title": "Generated video" }
 *   ```
 *
 * Source policy (a block is untrusted: the agent can be steered by fetched content to emit any `src`):
 *  - Local paths are read as binary through the platform callback, which validates the path (works in
 *    the web UI), and played from a blob URL.
 *  - `https:` links never load by themselves. The block shows a "Load video from <host>" button and
 *    only then hands the URL to <video>, so merely rendering a message makes no request to a remote host.
 *  - `http:` and every other scheme (javascript:, data:, file:, blob:, ...) are rejected with a message.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { usePlatform } from '../../context/PlatformContext'
import { cn } from '../../lib/utils'

interface VideoSpec {
  src: string
  title?: string
}

const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
}

function parseSpec(code: string): VideoSpec | null {
  try {
    const parsed = JSON.parse(code)
    if (parsed && typeof parsed.src === 'string' && parsed.src.trim()) {
      return { src: parsed.src.trim(), title: typeof parsed.title === 'string' ? parsed.title : undefined }
    }
  } catch { /* invalid JSON */ }
  return null
}

export type VideoSrcKind =
  | { kind: 'local'; path: string }
  | { kind: 'remote'; url: string; host: string }
  | { kind: 'rejected'; reason: 'insecure' | 'scheme' }

/** A Windows drive path (`C:\\x`, `C:/x`) is a local path, not a URL scheme. */
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i

/**
 * Decide what a `src` is. Only https links are remote; only scheme-less paths are local.
 * Anything else, including `http:`, protocol-relative `//host/x`, and `file:`/`data:`/`blob:`/
 * `javascript:`, is rejected so it can never reach a `<video>` element or the file reader.
 */
export function classifyVideoSrc(src: string): VideoSrcKind {
  const value = src.trim()
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) {
        return { kind: 'remote', url: url.href, host: url.host }
      }
    } catch { /* fall through */ }
    return { kind: 'rejected', reason: 'scheme' }
  }
  if (/^http:/i.test(value)) return { kind: 'rejected', reason: 'insecure' }
  if (value.startsWith('//')) return { kind: 'rejected', reason: 'scheme' }
  if (URL_SCHEME.test(value) && !WINDOWS_DRIVE.test(value)) return { kind: 'rejected', reason: 'scheme' }
  return { kind: 'local', path: value }
}

/** Placeholder for a remote video: nothing is fetched until the user presses the button. */
export function RemoteVideoPlaceholder({ loadLabel, notice, onLoad }: { loadLabel: string; notice: string; onLoad: () => void }) {
  return (
    <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-md bg-fill-hover p-3 text-center">
      <button
        type="button"
        onClick={onLoad}
        className="rounded-md bg-background px-3 py-1.5 text-label font-medium text-foreground shadow-minimal hover:bg-fill-pressed"
      >
        {loadLabel}
      </button>
      <p className="text-label-sm text-tertiary">{notice}</p>
    </div>
  )
}

export function MarkdownVideoBlock({ code, className }: { code: string; className?: string }) {
  const { t } = useTranslation()
  const { onReadFileBinary } = usePlatform()
  const spec = React.useMemo(() => parseSpec(code), [code])
  const source = React.useMemo(() => (spec ? classifyVideoSrc(spec.src) : null), [spec])
  const [url, setUrl] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  // The remote URL the user chose to load. Resets when the block's src changes.
  const [approvedUrl, setApprovedUrl] = React.useState<string | null>(null)

  const localPath = source?.kind === 'local' ? source.path : null
  const remoteUrl = source?.kind === 'remote' ? source.url : null
  const remoteApproved = remoteUrl !== null && approvedUrl === remoteUrl

  React.useEffect(() => {
    setUrl(null)
    setError(null)
    if (remoteApproved) {
      setUrl(remoteUrl)
      return
    }
    if (localPath === null) return
    if (!onReadFileBinary) {
      setError(t('media.video.unavailable'))
      return
    }
    let objectUrl: string | null = null
    let cancelled = false
    onReadFileBinary(localPath).then(bytes => {
      if (cancelled) return
      const ext = localPath.split('.').pop()?.toLowerCase() ?? 'mp4'
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: VIDEO_TYPES[ext] ?? 'video/mp4' }))
      setUrl(objectUrl)
    }).catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : t('media.video.loadFailed'))
    })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [localPath, remoteUrl, remoteApproved, onReadFileBinary, t])

  const captionId = React.useId()

  if (!spec || !source) {
    return <pre className={cn('text-label text-destructive', className)}>{t('media.video.invalid')}</pre>
  }

  const rejected = source.kind === 'rejected'
    ? t(source.reason === 'insecure' ? 'media.video.insecure' : 'media.video.unsupportedScheme')
    : null

  return (
    <figure className={cn('flex flex-col gap-1.5', className)}>
      {rejected ? (
        <div role="alert" className="rounded-md bg-destructive-tint p-3 text-label text-destructive">{rejected}</div>
      ) : error ? (
        <div role="alert" className="rounded-md bg-destructive-tint p-3 text-label text-destructive">{error}</div>
      ) : url ? (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          aria-labelledby={captionId}
          className="max-h-[480px] w-full rounded-md bg-black object-contain"
        />
      ) : source.kind === 'remote' ? (
        <RemoteVideoPlaceholder
          loadLabel={t('media.video.loadRemote', { host: source.host })}
          notice={t('media.video.remoteNotice', { host: source.host })}
          onLoad={() => setApprovedUrl(source.url)}
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md bg-fill-hover text-label text-tertiary">
          {t('media.video.loading')}
        </div>
      )}
      <figcaption id={captionId} className="truncate text-label text-tertiary" title={spec.src}>
        {spec.title
          ? `${spec.title} — ${spec.src.split('/').pop()}`
          : spec.src.split('/').pop() || t('media.video.fallbackName')}
      </figcaption>
    </figure>
  )
}
