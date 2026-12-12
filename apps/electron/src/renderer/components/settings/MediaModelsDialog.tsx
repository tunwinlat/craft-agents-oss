import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Download, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@craft-agent/ui'
import {
  DEFAULT_MEDIA_PATHS, MEDIA_ROLES, MEDIA_ROLE_LABELS,
  type MediaApiConfig, type MediaApiPaths, type MediaApiStyle, type MediaModelDefinition, type MediaRole,
} from '@craft-agent/shared/media/types'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useRegisterModal } from '@/context/ModalContext'
import { cn } from '@/lib/utils'

interface MediaConnection {
  slug: string
  name: string
  baseUrl?: string
  mediaModels?: MediaModelDefinition[]
  mediaApi?: MediaApiConfig
}

interface MediaModelsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  connection: MediaConnection | null
  isDefaultMedia: boolean
  onSaved: () => void
}

const PATH_LABELS: Record<keyof MediaApiPaths, string> = {
  imageGeneration: 'Image generation',
  imageEdit: 'Image edit',
  videoCreate: 'Video create / queue',
  videoRetrieve: 'Video status / retrieve',
}

function guessStyle(baseUrl?: string): MediaApiStyle {
  try { return baseUrl && /(^|\.)venice\.ai$/i.test(new URL(baseUrl).hostname) ? 'venice' : 'openai' } catch { return 'openai' }
}

const key = (m: MediaModelDefinition) => `${m.role}\u0000${m.id}`

/**
 * A connection's image/video models, each with what it does (generation, edit, text→video,
 * image→video), and the media API style. Chat models are unaffected.
 */
export function MediaModelsDialog({ open, onOpenChange, connection, isDefaultMedia, onSaved }: MediaModelsDialogProps) {
  useRegisterModal(open, () => onOpenChange(false))
  const [selectPortal, setSelectPortal] = useState<HTMLDivElement | null>(null)
  const [style, setStyle] = useState<MediaApiStyle>('openai')
  const [paths, setPaths] = useState<MediaApiPaths>({})
  const [showPaths, setShowPaths] = useState(false)
  const [models, setModels] = useState<MediaModelDefinition[]>([])
  const [discovered, setDiscovered] = useState<MediaModelDefinition[] | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [filter, setFilter] = useState('')
  const [manualId, setManualId] = useState('')
  const [manualRole, setManualRole] = useState<MediaRole>('image')
  const [defaultMedia, setDefaultMedia] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open || !connection) return
    setStyle(connection.mediaApi?.style ?? guessStyle(connection.baseUrl))
    setPaths(connection.mediaApi?.paths ?? {})
    setShowPaths(!!connection.mediaApi?.paths && Object.values(connection.mediaApi.paths).some(Boolean))
    setModels(connection.mediaModels ?? [])
    setDiscovered(null)
    setFilter('')
    setManualId('')
    setDefaultMedia(isDefaultMedia)
  }, [open, connection, isDefaultMedia])

  const selected = useMemo(() => new Set(models.map(key)), [models])

  const toggle = (model: MediaModelDefinition) => {
    setModels(prev => selected.has(key(model)) ? prev.filter(m => key(m) !== key(model)) : [...prev, model])
  }

  const discover = async () => {
    if (!connection) return
    setDiscovering(true)
    try {
      const result = await window.electronAPI.discoverConnectionMedia(connection.slug, { style, ...(hasPaths(paths) && { paths }) })
      if (!result.success) {
        toast.error('Could not fetch models', { description: result.error })
        return
      }
      setDiscovered(result.models ?? [])
      if ((result.models ?? []).length === 0) {
        toast.info('The provider did not report any image or video models', { description: 'Add them by ID below.' })
      }
    } finally {
      setDiscovering(false)
    }
  }

  const addManual = () => {
    const id = manualId.trim()
    if (!id) return
    const model = { id, role: manualRole }
    if (!selected.has(key(model))) setModels(prev => [...prev, model])
    setManualId('')
  }

  const save = async () => {
    if (!connection) return
    setSaving(true)
    try {
      const mediaApi: MediaApiConfig = { style, ...(hasPaths(paths) && { paths: cleanPaths(paths) }) }
      const result = await window.electronAPI.setConnectionMedia(connection.slug, { mediaModels: models, mediaApi })
      if (!result.success) {
        toast.error('Could not save media models', { description: result.error })
        return
      }
      if (defaultMedia !== isDefaultMedia) {
        await window.electronAPI.setDefaultMediaConnection(defaultMedia ? connection.slug : null)
      }
      toast.success('Media models saved')
      onSaved()
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  const query = filter.trim().toLowerCase()
  const visibleDiscovered = (discovered ?? []).filter(m => !query || m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[640px] max-h-[85vh] overflow-y-auto" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Media models — {connection?.name}</DialogTitle>
          <DialogDescription>
            Image and video models on this connection, by what they do. Chats ask for images, edits and videos with them;
            the chat model list is not affected.
          </DialogDescription>
        </DialogHeader>
        <div ref={setSelectPortal} />

        <div className="flex flex-col gap-5 text-label">
          {/* API style */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="font-medium">API style</div>
                <div className="text-tertiary">How requests are shaped. Venice style also fits providers that copy Venice's media API.</div>
              </div>
              <Select value={style} onValueChange={(v) => setStyle(v as MediaApiStyle)}>
                <SelectTrigger className="w-[180px]"><SelectValue /></SelectTrigger>
                <SelectContent container={selectPortal}>
                  <SelectItem value="venice">Venice</SelectItem>
                  <SelectItem value="openai">OpenAI compatible</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <button type="button" className="flex items-center gap-1 self-start text-secondary hover:text-foreground" onClick={() => setShowPaths(v => !v)}>
              {showPaths ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              Endpoint paths
            </button>
            {showPaths && (
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 pl-5">
                {(Object.keys(PATH_LABELS) as Array<keyof MediaApiPaths>).map(k => (
                  <PathRow key={k} label={PATH_LABELS[k]} value={paths[k] ?? ''} placeholder={DEFAULT_MEDIA_PATHS[style][k]}
                    onChange={(v) => setPaths(prev => ({ ...prev, [k]: v }))} />
                ))}
              </div>
            )}
          </section>

          {/* Current models */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <div className="font-medium">Models ({models.length})</div>
              <Button variant="secondary" size="sm" onClick={discover} disabled={discovering || !connection?.baseUrl}>
                {discovering ? <Spinner className="size-3.5" /> : <Download className="size-3.5" />}
                Fetch from provider
              </Button>
            </div>
            {models.length === 0 && <div className="text-tertiary">No media models yet. Fetch them from the provider or add one by ID.</div>}
            {MEDIA_ROLES.map(role => {
              const inRole = models.filter(m => m.role === role)
              if (inRole.length === 0) return null
              return (
                <div key={role} className="flex flex-col gap-1">
                  <div className="text-tertiary">{MEDIA_ROLE_LABELS[role]}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {inRole.map(m => (
                      <span key={key(m)} className="inline-flex items-center gap-1 rounded-full bg-fill-hover py-0.5 pl-2.5 pr-1">
                        <span className="font-mono text-[12px]">{m.id}</span>
                        <button type="button" aria-label={`Remove ${m.id}`} className="rounded-full p-0.5 hover:bg-fill-pressed" onClick={() => toggle(m)}>
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )
            })}
            <div className="flex items-center gap-2 pt-1">
              <Input value={manualId} onChange={(e) => setManualId(e.target.value)} placeholder="Model ID"
                onKeyDown={(e) => { if (e.key === 'Enter') addManual() }} className="flex-1" />
              <Select value={manualRole} onValueChange={(v) => setManualRole(v as MediaRole)}>
                <SelectTrigger className="w-[170px]"><SelectValue /></SelectTrigger>
                <SelectContent container={selectPortal}>
                  {MEDIA_ROLES.map(r => <SelectItem key={r} value={r}>{MEDIA_ROLE_LABELS[r]}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant="secondary" size="sm" onClick={addManual} disabled={!manualId.trim()}>
                <Plus className="size-3.5" /> Add
              </Button>
            </div>
          </section>

          {/* Discovered models */}
          {discovered && discovered.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <div className="font-medium">From the provider ({discovered.length})</div>
                <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" className="w-[200px]" />
              </div>
              <div className="flex max-h-[260px] flex-col gap-3 overflow-y-auto rounded-md border border-border p-2">
                {MEDIA_ROLES.map(role => {
                  const inRole = visibleDiscovered.filter(m => m.role === role)
                  if (inRole.length === 0) return null
                  return (
                    <div key={role} className="flex flex-col gap-1">
                      <div className="text-tertiary">{MEDIA_ROLE_LABELS[role]}</div>
                      <div className="flex flex-wrap gap-1.5">
                        {inRole.map(m => (
                          <button key={key(m)} type="button" title={m.name ?? m.id} onClick={() => toggle(m)}
                            className={cn('rounded-full px-2.5 py-0.5 font-mono text-[12px] ring-1 ring-inset',
                              selected.has(key(m)) ? 'bg-accent-tint text-accent ring-accent/40' : 'ring-border hover:bg-fill-hover')}>
                            {m.id}
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* Default media provider */}
          <section className="flex items-center justify-between gap-3">
            <div>
              <div className="font-medium">Default media provider</div>
              <div className="text-tertiary">Used by chats on other connections (Claude, Codex, …) for images and videos.</div>
            </div>
            <Switch checked={defaultMedia} onCheckedChange={setDefaultMedia} />
          </section>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PathRow({ label, value, placeholder, onChange }: { label: string; value: string; placeholder: string; onChange: (v: string) => void }) {
  return (
    <>
      <span className="text-secondary">{label}</span>
      <Input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="font-mono text-[12px]" />
    </>
  )
}

function hasPaths(paths: MediaApiPaths): boolean {
  return Object.values(paths).some(v => typeof v === 'string' && v.trim())
}

function cleanPaths(paths: MediaApiPaths): MediaApiPaths {
  return Object.fromEntries(Object.entries(paths).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, (v as string).trim()]))
}
