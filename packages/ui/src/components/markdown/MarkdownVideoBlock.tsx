/**
 * MarkdownVideoBlock - Renders ```video-preview code blocks as an inline video player.
 *
 *   ```video-preview
 *   { "src": "/absolute/path/to/video.mp4", "title": "Generated video" }
 *   ```
 *
 * Local files are read as binary through the platform (works in the web UI) and played from a
 * blob URL; http(s) sources are played directly.
 */
import * as React from 'react'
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

export function MarkdownVideoBlock({ code, className }: { code: string; className?: string }) {
  const { onReadFileBinary } = usePlatform()
  const spec = React.useMemo(() => parseSpec(code), [code])
  const [url, setUrl] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    setUrl(null)
    setError(null)
    if (!spec) return
    if (/^https?:\/\//i.test(spec.src)) {
      setUrl(spec.src)
      return
    }
    if (!onReadFileBinary) {
      setError('Video preview is not available here.')
      return
    }
    let objectUrl: string | null = null
    let cancelled = false
    onReadFileBinary(spec.src).then(bytes => {
      if (cancelled) return
      const ext = spec.src.split('.').pop()?.toLowerCase() ?? 'mp4'
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: VIDEO_TYPES[ext] ?? 'video/mp4' }))
      setUrl(objectUrl)
    }).catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the video.')
    })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [spec, onReadFileBinary])

  if (!spec) {
    return <pre className={cn('text-label text-destructive', className)}>Invalid video-preview block: expected {'{ "src": "/path/to/video.mp4" }'}</pre>
  }

  return (
    <figure className={cn('flex flex-col gap-1.5', className)}>
      {error ? (
        <div className="rounded-md bg-destructive-tint p-3 text-label text-destructive">{error}</div>
      ) : url ? (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          className="max-h-[480px] w-full rounded-md bg-black object-contain"
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md bg-fill-hover text-label text-tertiary">
          Loading video…
        </div>
      )}
      <figcaption className="truncate text-label text-tertiary" title={spec.src}>
        {spec.title ? `${spec.title} — ` : ''}{spec.src.split('/').pop()}
      </figcaption>
    </figure>
  )
}
