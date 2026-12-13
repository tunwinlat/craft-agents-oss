import { describe, expect, it } from 'bun:test'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import { isChangedOnDisk, keepEditing, sameFields, startEdit, syncEditSession, type EditSession } from '../edit-snapshot'
import { diffProfileDraft, diffTeamDraft, toProfileDraft, toTeamDraft } from '../editor-drafts'

const profile = (over: Partial<TeamProfile> = {}): TeamProfile => ({
  id: 'analyst',
  name: 'Analyst',
  role: 'Reads logs',
  instructions: 'Original instructions',
  sources: ['github'],
  skills: [],
  ...over,
} as TeamProfile)

const team = (over: Partial<AgentTeam> = {}): AgentTeam => ({
  slug: 'blue',
  name: 'Blue team',
  description: 'Defenders',
  lead: 'analyst',
  charter: 'Original charter',
  profiles: [profile(), profile({ id: 'hunter', name: 'Hunter' })],
  ...over,
} as AgentTeam)

describe('ProfileEditor: an on-disk change while the dialog is open (#25)', () => {
  it('saves only the field the user edited and keeps the instructions an agent rewrote', () => {
    // The dialog opens on the profile as it was
    let edit = startEdit(toProfileDraft(profile()))
    // An agent rewrites the instructions on disk; teams:changed delivers the new profile prop
    const live = toProfileDraft(profile({ instructions: 'Rewritten by an agent', sources: ['github', 'linear'] }))
    // The user changes only the role
    edit = { ...edit, draft: { ...edit.draft, role: 'Triages alerts' } }

    expect(diffProfileDraft(edit.draft, edit.original)).toEqual({ role: 'Triages alerts' })
    // Diffing against the live prop (the bug) would have written the stale instructions and sources back
    expect(diffProfileDraft(edit.draft, live)).toEqual({
      role: 'Triages alerts',
      instructions: 'Original instructions',
      sources: ['github'],
    })
  })

  it("the user's edit wins only in the field they edited", () => {
    const edit = startEdit(toProfileDraft(profile()))
    const draft = { ...edit.draft, instructions: 'User instructions' }
    // On disk the same field changed too: the user's explicit edit is what they asked to save
    expect(diffProfileDraft(draft, edit.original)).toEqual({ instructions: 'User instructions' })
  })

  it('flags the change on disk until reloaded or dismissed', () => {
    const before = toProfileDraft(profile())
    const after = toProfileDraft(profile({ instructions: 'Rewritten by an agent' }))
    let edit = startEdit(before)
    expect(isChangedOnDisk(edit, toProfileDraft(profile()), sameFields)).toBe(false) // new object, same values
    expect(isChangedOnDisk(edit, after, sameFields)).toBe(true)

    // Keep editing: hidden for this version, snapshot and draft untouched
    const kept = keepEditing({ ...edit, draft: { ...edit.draft, role: 'Triages alerts' } }, after)
    expect(isChangedOnDisk(kept, after, sameFields)).toBe(false)
    expect(kept.original).toBe(before)
    expect(kept.draft.role).toBe('Triages alerts')
    // ...but a further change on disk shows it again
    expect(isChangedOnDisk(kept, toProfileDraft(profile({ instructions: 'Third version' })), sameFields)).toBe(true)

    // Reload: re-snapshot and reset the draft to what is on disk now
    edit = startEdit(after)
    expect(isChangedOnDisk(edit, after, sameFields)).toBe(false)
    expect(edit.draft.instructions).toBe('Rewritten by an agent')
    expect(diffProfileDraft(edit.draft, edit.original)).toEqual({})
  })
})

describe('useEditSnapshot render sync', () => {
  it('snapshots on open and keeps that snapshot when the prop changes while open', () => {
    const v1 = toProfileDraft(profile())
    const v2 = toProfileDraft(profile({ instructions: 'Rewritten by an agent' }))
    const v3 = toProfileDraft(profile({ instructions: 'Third version' }))
    // Mounted closed (TeamDetail renders the editor closed), then opened on v1
    let session: EditSession<typeof v1> = { ...startEdit(v1), open: false }
    session = syncEditSession(session, true, v1)
    expect(session.original).toBe(v1)
    session = { ...session, draft: { ...session.draft, role: 'Triages alerts' } }

    // teams:changed re-renders the open dialog with v2: same session, snapshot and draft untouched
    const rerendered = syncEditSession(session, true, v2)
    expect(rerendered).toBe(session)
    expect(diffProfileDraft(rerendered.draft, rerendered.original)).toEqual({ role: 'Triages alerts' })
    expect(isChangedOnDisk(rerendered, v2, sameFields)).toBe(true)

    // Closing keeps state; reopening snapshots what is on disk then, with a fresh draft
    session = syncEditSession(rerendered, false, v2)
    session = syncEditSession(session, true, v3)
    expect(session.original).toBe(v3)
    expect(session.draft).toBe(v3)
    expect(isChangedOnDisk(session, v3, sameFields)).toBe(false)
  })
})

describe('TeamEditDialog: an on-disk change while the dialog is open (#25)', () => {
  it('saves only the name the user edited and keeps the charter and lead changed on disk', () => {
    let edit = startEdit(toTeamDraft(team()))
    const live = toTeamDraft(team({ charter: 'Charter rewritten by the chat agent', lead: 'hunter' }))
    edit = { ...edit, draft: { ...edit.draft, name: 'Blue team (EU)' } }

    expect(diffTeamDraft(edit.draft, edit.original)).toEqual({ name: 'Blue team (EU)' })
    expect(diffTeamDraft(edit.draft, live)).toEqual({ name: 'Blue team (EU)', charter: 'Original charter', lead: 'analyst' })
    expect(isChangedOnDisk(edit, live, sameFields)).toBe(true)
  })

  it('sends nothing when the user changed nothing, whatever changed on disk', () => {
    const edit = startEdit(toTeamDraft(team()))
    expect(diffTeamDraft(edit.draft, edit.original)).toEqual({})
  })
})

describe('sameFields', () => {
  it('compares string lists by value', () => {
    expect(sameFields({ a: 'x', l: ['1', '2'] }, { a: 'x', l: ['1', '2'] })).toBe(true)
    expect(sameFields({ a: 'x', l: ['1', '2'] }, { a: 'x', l: ['2', '1'] })).toBe(false)
    expect(sameFields({ a: 'x', l: [] as string[] }, { a: 'y', l: [] as string[] })).toBe(false)
  })
})
