/**
 * ProfileEditor — dialog to edit one team profile (or create one by hand).
 *
 * Fields: icon, name, role, description, model (connection → model), thinking level,
 * sources, skills and instructions. Fits phone/iPad widths: single column below `sm`,
 * scrollable body, actions always visible (no hover-only controls).
 *
 * Saves send only the fields that changed; a cleared optional field is sent as '' (remove).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Check, Crown, Trash2 } from 'lucide-react'
import type { TeamProfile, TeamProfileUpdate, TeamSetupInfo } from '@craft-agent/shared/teams/types'
import { THINKING_LEVELS, type ThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { useTeamSetupInfo } from './useTeamSetupInfo'

/** Select value meaning "not set — use the default". Radix Select can't use ''. */
const DEFAULT = '__default__'

interface ProfileDraft {
  icon: string
  name: string
  role: string
  description: string
  llmConnection: string
  model: string
  thinkingLevel: string
  sources: string[]
  skills: string[]
  instructions: string
}

function toDraft(profile?: TeamProfile): ProfileDraft {
  return {
    icon: profile?.icon ?? '',
    name: profile?.name ?? '',
    role: profile?.role ?? '',
    description: profile?.description ?? '',
    llmConnection: profile?.llmConnection ?? '',
    model: profile?.model ?? '',
    thinkingLevel: profile?.thinkingLevel ?? '',
    sources: profile?.sources ?? [],
    skills: profile?.skills ?? [],
    instructions: profile?.instructions ?? '',
  }
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])

/** Changed fields only. Cleared optional strings become '' so the server removes them. */
function diffDraft(draft: ProfileDraft, original: ProfileDraft): TeamProfileUpdate {
  const update: TeamProfileUpdate = {}
  const str = (key: 'icon' | 'name' | 'role' | 'description' | 'llmConnection' | 'model' | 'instructions') => {
    const next = key === 'instructions' ? draft[key] : draft[key].trim()
    if (next !== original[key]) update[key] = next
  }
  str('icon'); str('name'); str('role'); str('description'); str('llmConnection'); str('model'); str('instructions')
  if (draft.thinkingLevel !== original.thinkingLevel) update.thinkingLevel = draft.thinkingLevel as ThinkingLevel
  if (!sameList(draft.sources, original.sources)) update.sources = draft.sources
  if (!sameList(draft.skills, original.skills)) update.skills = draft.skills
  return update
}

/** Fields of a new profile (empty optional values omitted). */
function createFields(draft: ProfileDraft): TeamProfileUpdate & { name: string; role: string } {
  const fields: TeamProfileUpdate & { name: string; role: string } = {
    name: draft.name.trim(),
    role: draft.role.trim(),
    sources: draft.sources,
    skills: draft.skills,
    instructions: draft.instructions,
  }
  if (draft.icon.trim()) fields.icon = draft.icon.trim()
  if (draft.description.trim()) fields.description = draft.description.trim()
  if (draft.llmConnection) fields.llmConnection = draft.llmConnection
  if (draft.model) fields.model = draft.model
  if (draft.thinkingLevel) fields.thinkingLevel = draft.thinkingLevel as ThinkingLevel
  return fields
}

export interface ProfileEditorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  teamSlug: string
  /** Profile to edit; omit to create a new member. */
  profile?: TeamProfile
  isLead?: boolean
  /** Shown for members: make this profile the team lead. */
  onMakeLead?: () => void
  /** Shown for members: ask to delete this profile (the caller confirms). */
  onDelete?: () => void
}

export function ProfileEditor({
  open,
  onOpenChange,
  workspaceId,
  teamSlug,
  profile,
  isLead,
  onMakeLead,
  onDelete,
}: ProfileEditorProps) {
  const { t } = useTranslation()
  const isCreate = !profile
  const { info, loaded: setupLoaded } = useTeamSetupInfo(workspaceId, open)
  // Radix Select portals to body (z-dropdown) which sits under the dialog (z-modal); render the
  // list into a node inside the dialog so it layers above the panel. Callback ref → re-render on attach.
  const [selectPortal, setSelectPortal] = React.useState<HTMLDivElement | null>(null)
  const original = React.useMemo(() => toDraft(profile), [profile])
  const [draft, setDraft] = React.useState<ProfileDraft>(original)
  const [saving, setSaving] = React.useState(false)

  // Fresh draft each time the dialog opens (or the profile changes on disk while closed)
  React.useEffect(() => {
    if (open) setDraft(original)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) =>
    setDraft(prev => ({ ...prev, [key]: value }))

  const canSave = draft.name.trim().length > 0 && draft.role.trim().length > 0 && !saving

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    try {
      if (isCreate) {
        const result = await window.electronAPI.addTeamProfile(workspaceId, teamSlug, createFields(draft))
        if (!result?.success) throw new Error(result?.error || t('teams.saveFailed', 'Could not save'))
        toast.success(t('teams.memberAdded', 'Member added'))
      } else {
        const update = diffDraft(draft, original)
        if (Object.keys(update).length > 0) {
          const result = await window.electronAPI.saveTeamProfile(workspaceId, teamSlug, profile.id, update)
          if (!result?.success) throw new Error(result?.error || t('teams.saveFailed', 'Could not save'))
          toast.success(t('teams.profileSaved', 'Profile saved'))
        }
      }
      onOpenChange(false)
    } catch (err) {
      toast.error(t('teams.saveFailed', 'Could not save'), {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="px-5 pt-5 pb-3 text-left">
          <DialogTitle>
            {isCreate ? t('teams.addMemberTitle', 'Add member') : t('teams.editProfileTitle', 'Edit profile')}
          </DialogTitle>
          <DialogDescription>
            {isCreate
              ? t('teams.addMemberDescription', 'Describe the new member. Leave model settings empty to use the workspace default.')
              : isLead
                ? t('teams.editLeadDescription', 'The team lead plans the work and hands tasks to members.')
                : t('teams.editMemberDescription', 'Members take tasks from the lead.')}
          </DialogDescription>
        </DialogHeader>
        {/* Portal target for in-dialog Select lists (keeps them above the dialog panel) */}
        <div ref={setSelectPortal} />

        <form
          id="team-profile-form"
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5"
          onSubmit={(e) => { e.preventDefault(); void save() }}
        >
          <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3">
            <Field label={t('teams.icon', 'Icon')}>
              <Input
                value={draft.icon}
                onChange={(e) => set('icon', e.target.value)}
                placeholder="🧭"
                maxLength={8}
                className="text-center"
              />
            </Field>
            <Field label={t('teams.name', 'Name')}>
              <Input
                value={draft.name}
                onChange={(e) => set('name', e.target.value)}
                placeholder={t('teams.namePlaceholder', 'e.g. Security Lead')}
                autoFocus={isCreate}
              />
            </Field>
          </div>

          <Field label={t('teams.role', 'Role')}>
            <Input
              value={draft.role}
              onChange={(e) => set('role', e.target.value)}
              placeholder={t('teams.rolePlaceholder', 'e.g. Plans assessments and assigns work')}
            />
          </Field>

          <Field label={t('teams.description', 'Description')}>
            <Input
              value={draft.description}
              onChange={(e) => set('description', e.target.value)}
              placeholder={t('teams.profileDescriptionPlaceholder', 'One line on this profile\'s expertise')}
            />
          </Field>

          <ModelFields
            ready={setupLoaded}
            portalContainer={selectPortal}
            info={info}
            llmConnection={draft.llmConnection}
            model={draft.model}
            thinkingLevel={draft.thinkingLevel}
            onChange={(patch) => setDraft(prev => ({ ...prev, ...patch }))}
          />

          <Field
            label={t('teams.sources', 'Sources')}
            hint={t('teams.sourcesHint', 'Enabled when this profile works.')}
          >
            <ChipPicker
              options={info.sources.map(s => ({ value: s.slug, label: s.name || s.slug }))}
              selected={draft.sources}
              onChange={(value) => set('sources', value)}
              emptyText={t('teams.noSources', 'No sources in this workspace yet.')}
            />
          </Field>

          <Field
            label={t('teams.skills', 'Skills')}
            hint={t('teams.skillsHint', 'Read before relevant work.')}
          >
            <ChipPicker
              options={info.skills.map(s => ({ value: s.slug, label: s.name || s.slug }))}
              selected={draft.skills}
              onChange={(value) => set('skills', value)}
              emptyText={t('teams.noSkills', 'No skills in this workspace yet.')}
            />
          </Field>

          <Field label={t('teams.instructions', 'Instructions')}>
            <Textarea
              value={draft.instructions}
              onChange={(e) => set('instructions', e.target.value)}
              placeholder={t('teams.instructionsPlaceholder', 'How this profile works, what it owns, what it hands back…')}
              className="min-h-40 max-h-[50dvh] font-mono text-label-sm md:text-label-sm"
            />
          </Field>

          {!isCreate && !isLead && (onMakeLead || onDelete) && (
            <div className="flex flex-wrap gap-2 border-t border-separator pt-4">
              {onMakeLead && (
                <Button type="button" variant="secondary" onClick={onMakeLead} disabled={saving}>
                  <Crown />
                  {t('teams.makeLead', 'Make lead')}
                </Button>
              )}
              {onDelete && (
                <Button type="button" variant="danger" onClick={onDelete} disabled={saving}>
                  <Trash2 />
                  {t('teams.deleteMember', 'Delete member')}
                </Button>
              )}
            </div>
          )}
        </form>

        <div className="flex justify-end gap-2 border-t border-separator px-5 py-3">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('teams.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form="team-profile-form" disabled={!canSave}>
            {isCreate ? t('teams.add', 'Add') : t('teams.save', 'Save')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-label-sm font-medium text-secondary">{label}</Label>
      {children}
      {hint && <p className="text-label-sm text-tertiary">{hint}</p>}
    </div>
  )
}

/** Connection → model → thinking level. Empty values mean "workspace / connection default". */
function ModelFields({
  ready,
  portalContainer,
  info,
  llmConnection,
  model,
  thinkingLevel,
  onChange,
}: {
  info: TeamSetupInfo
  llmConnection: string
  model: string
  thinkingLevel: string
  onChange: (patch: Partial<Pick<ProfileDraft, 'llmConnection' | 'model' | 'thinkingLevel'>>) => void
  /** Setup info loaded: until then the selects would reset a value missing from their (empty) options */
  ready: boolean
  /** Node inside the dialog to portal the select lists into (so they layer above the panel) */
  portalContainer: HTMLElement | null
}) {
  const { t } = useTranslation()
  const selectedConnection = llmConnection
    ? info.connections.find(c => c.slug === llmConnection)
    : info.connections.find(c => c.isDefault)
  const unknownConnection = !!llmConnection && !info.connections.some(c => c.slug === llmConnection)
  const models = selectedConnection?.models ?? []
  const unknownModel = !!model && !models.includes(model)

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <Field label={t('teams.connection', 'Connection')}>
        <Select
          value={llmConnection || DEFAULT}
          disabled={!ready}
          onValueChange={(value) => {
            if (!value || !ready) return
            const slug = value === DEFAULT ? '' : value
            const next = slug ? info.connections.find(c => c.slug === slug) : info.connections.find(c => c.isDefault)
            // Keep the model only if the new connection offers it
            onChange({ llmConnection: slug, model: model && next?.models.includes(model) ? model : '' })
          }}
        >
          <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            <SelectItem value={DEFAULT}>{t('teams.workspaceDefault', 'Workspace default')}</SelectItem>
            {info.connections.map(c => (
              <SelectItem key={c.slug} value={c.slug}>
                {c.name || c.slug}{c.isDefault ? ` · ${t('teams.defaultSuffix', 'default')}` : ''}
              </SelectItem>
            ))}
            {unknownConnection && (
              <SelectItem value={llmConnection}>
                {llmConnection} ({t('teams.missing', 'missing')})
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      </Field>

      <Field label={t('teams.model', 'Model')}>
        <Select value={model || DEFAULT} disabled={!ready} onValueChange={(value) => { if (value && ready) onChange({ model: value === DEFAULT ? '' : value }) }}>
          <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            <SelectItem value={DEFAULT}>
              {selectedConnection?.defaultModel
                ? t('teams.defaultModelNamed', 'Default ({{model}})', { model: selectedConnection.defaultModel })
                : t('teams.defaultModel', 'Default')}
            </SelectItem>
            {models.map(m => <SelectItem key={m} value={m}>{m}</SelectItem>)}
            {unknownModel && <SelectItem value={model}>{model} ({t('teams.missing', 'missing')})</SelectItem>}
          </SelectContent>
        </Select>
      </Field>

      <Field label={t('teams.thinking', 'Thinking')}>
        <Select value={thinkingLevel || DEFAULT} onValueChange={(value) => { if (value) onChange({ thinkingLevel: value === DEFAULT ? '' : value }) }}>
          <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            <SelectItem value={DEFAULT}>{t('teams.defaultThinking', 'Default')}</SelectItem>
            {THINKING_LEVELS.map(level => (
              <SelectItem key={level.id} value={level.id}>{t(level.nameKey)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  )
}

/** Tap-to-toggle chips. Selected values that no longer exist stay visible so they can be removed. */
function ChipPicker({
  options,
  selected,
  onChange,
  emptyText,
}: {
  options: Array<{ value: string; label: string }>
  selected: string[]
  onChange: (value: string[]) => void
  emptyText: string
}) {
  const { t } = useTranslation()
  const known = new Set(options.map(o => o.value))
  const all = [
    ...options,
    ...selected.filter(v => !known.has(v)).map(v => ({ value: v, label: `${v} (${t('teams.missing', 'missing')})` })),
  ]
  if (all.length === 0) return <p className="text-label-sm text-tertiary">{emptyText}</p>

  const toggle = (value: string) =>
    onChange(selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value])

  return (
    <div className="flex flex-wrap gap-1.5">
      {all.map(option => {
        const on = selected.includes(option.value)
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(option.value)}
            className={cn(
              'motion-press inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-label-sm',
              on
                ? 'bg-info-tint text-info font-medium'
                : 'bg-fill-hover text-secondary active:bg-fill-pressed',
              !known.has(option.value) && 'text-destructive',
            )}
          >
            {on && <Check className="size-3.5" />}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
