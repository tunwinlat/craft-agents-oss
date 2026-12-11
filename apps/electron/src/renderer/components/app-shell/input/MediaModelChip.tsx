import * as React from 'react'
import { Check, ImageIcon } from 'lucide-react'
import type { MediaModelChoice, MediaRole, MediaRoleChoices } from '@craft-agent/shared/media/types'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { COMPOSER_CHIP } from './composer-styles'

interface MediaModelChipProps {
  sessionId?: string
  /** Icon only (narrow composer). */
  compact?: boolean
  disabled?: boolean
  /** Changes when connections change (their media models may have too). */
  refreshKey?: unknown
}

const sameChoice = (a?: MediaModelChoice, b?: MediaModelChoice) =>
  !!a && !!b && a.connection === b.connection && a.model === b.model

function optionLabel(role: MediaRoleChoices, choice: MediaModelChoice | undefined): string | undefined {
  if (!choice) return undefined
  const option = role.options.find(o => sameChoice(o, choice))
  return option?.name ?? option?.model ?? choice.model
}

/**
 * Media model picker in the composer toolbar: per role (image, edit, text→video, image→video) the
 * model this chat uses. A picked model is always used for its role — the agent can't swap it — so
 * paid generation runs on the user's choice. "Automatic" uses the connection's default.
 * Shown only when some connection has media models.
 */
export function MediaModelChip({ sessionId, compact = false, disabled, refreshKey }: MediaModelChipProps) {
  const [roles, setRoles] = React.useState<MediaRoleChoices[]>([])
  const [open, setOpen] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    if (!sessionId || typeof window.electronAPI?.sessionCommand !== 'function') return
    try {
      setRoles(await window.electronAPI.sessionCommand(sessionId, { type: 'getMediaChoices' }) ?? [])
    } catch {
      // An older server without the media picker: keep the chip hidden.
      setRoles([])
    }
  }, [sessionId])

  React.useEffect(() => {
    setRoles([])
    void load()
  }, [load, refreshKey])

  React.useEffect(() => {
    if (open) {
      setError(null)
      void load()
    }
  }, [open, load])

  const pick = React.useCallback(async (role: MediaRole, choice: MediaModelChoice | null) => {
    if (!sessionId) return
    // Optimistic: show the pick right away
    setRoles(prev => prev.map(r => r.role === role ? { ...r, selected: choice ?? undefined } : r))
    try {
      setRoles(await window.electronAPI.sessionCommand(sessionId, { type: 'setMediaModel', role, choice }))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      void load()
    }
  }, [sessionId, load])

  if (roles.length === 0) return null

  const picked = roles.filter(r => r.selected)
  const multipleConnections = new Set(roles.flatMap(r => r.options.map(o => o.connection))).size > 1
  const primary = picked.find(r => r.role === 'image') ?? picked[0]
  const label = primary
    ? `${optionLabel(primary, primary.selected)}${picked.length > 1 ? ` +${picked.length - 1}` : ''}`
    : 'Media'
  const summary = roles
    .map(r => `${r.label}: ${r.selected ? optionLabel(r, r.selected) : `automatic (${optionLabel(r, r.automatic) ?? 'none'})`}`)
    .join(', ')

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Media models: ${summary}`}
          title={summary}
          className={cn(
            COMPOSER_CHIP,
            'shrink-0',
            picked.length > 0 && 'bg-accent-tint text-accent hover:bg-accent-tint hover:text-accent data-[state=open]:bg-accent-tint data-[state=open]:text-accent [&_svg]:text-accent',
          )}
        >
          <ImageIcon className="size-4 shrink-0" />
          {!compact && <span data-badge-label className="max-w-[10rem] truncate">{label}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} className="w-80 max-w-[calc(100vw-24px)] p-0">
        <div className="border-b border-border/50 px-3 py-2">
          <div className="text-label font-medium text-foreground">Media models for this chat</div>
          <p className="text-label-sm text-tertiary">A picked model is always used for that job.</p>
        </div>
        <div className="max-h-[60vh] overflow-y-auto py-1">
          {roles.map(role => (
            <div key={role.role} className="py-1">
              <div className="px-3 pb-0.5 pt-1 text-label-sm font-medium uppercase tracking-wide text-tertiary">{role.label}</div>
              <MediaOption
                selected={!role.selected}
                title="Automatic"
                detail={role.automatic ? optionLabel(role, role.automatic) : 'none set up'}
                onClick={() => void pick(role.role, null)}
              />
              {role.options.map(option => (
                <MediaOption
                  key={`${option.connection}/${option.model}`}
                  selected={sameChoice(role.selected, option)}
                  title={option.name ?? option.model}
                  detail={[option.name ? option.model : undefined, multipleConnections ? option.connectionName : undefined].filter(Boolean).join(' · ') || undefined}
                  onClick={() => void pick(role.role, { connection: option.connection, model: option.model })}
                />
              ))}
            </div>
          ))}
        </div>
        {error && <p className="border-t border-border/50 px-3 py-2 text-label text-destructive">{error}</p>}
      </PopoverContent>
    </Popover>
  )
}

function MediaOption({ selected, title, detail, onClick }: { selected: boolean; title: string; detail?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-fill-hover"
    >
      <Check className={cn('size-3.5 shrink-0 text-accent', !selected && 'invisible')} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-label text-foreground">{title}</span>
        {detail && <span className="block truncate text-label-sm text-tertiary">{detail}</span>}
      </span>
    </button>
  )
}
