# Projects redesign: separation, orchestration mode, create-from-chat, Mapped view

Status: **accepted for implementation** on `feature/project-orchestration`. Phases (a)–(e) below.
Line references are to the branch base (e8e50722) and drift as code changes; the symbol names are the stable anchor.
`SM` = `packages/server-core/src/sessions/SessionManager.ts`.

## 1. Goals

1. **Separation.** A project is its own space. Its sessions do not appear in the main (non-project) session list. They are *not private*: sessions elsewhere can still read them through `list_sessions` / `read_session` / `get_session_info` with a project filter.
2. **Orchestration mode** (opt-in per project). The project has one main chat, the orchestrator, which works through agent teams. Team and member sessions open on demand but are never listed.
3. **Create a project from chat** via a `create_project` session tool.
4. **Mapped view.** A tree orchestrator → teams → members showing current and past work. Idle teams (24h) drop out of the view only.
5. **Bounded, cheap context** for an orchestrator chat that lives for weeks.

Non-goals for this pass: per-agent persistent threads (§9), server-side filtering of the session list, changing private-session security.

## 2. Current architecture (as found)

| Area | Where | Notes |
|---|---|---|
| Project config | `packages/shared/src/projects/types.ts` (`ProjectConfig`), `storage.ts` | `{ws}/projects/{slug}/config.json`, `assets/`, `MEMORY.md`. `updateProject` spreads `{...existing, ...patch}`, so unknown fields survive. `loadProjectById` is an O(n) scan. |
| Project RPC | `packages/server-core/src/handlers/rpc/projects.ts` | `UPDATE` forwards the patch unvalidated; `CREATE` drops `color`; `DELETE` unbinds `projectId` from sessions, pages and automations, then broadcasts `projects:changed`. |
| Session binding | `shared/src/sessions/types.ts` (`projectId`, `projectOverride`), DTO `shared/src/protocol/dto.ts` | Moves: `SM.setSessionProjectId` + `sessions/project-move.ts`. Children follow their parent unless `projectOverride`. |
| Project inheritance | `SM.createSession` (project resolution block), `sessions/spawn-options.ts` | A child created with `parentSessionId` or `branchFromSessionId` inherits `projectId`. **Team/member sessions therefore already carry the orchestrator's project.** |
| Session list | `rpc/sessions.ts` `sessions:get` → all sessions of the workspace (private redacted) | No server-side project filtering. |
| Main-list membership | `apps/electron/src/renderer/utils/session-buckets.ts` (`inPrimaryFilter`), fed by `AppShell.tsx` | One seam drives list, counts, next/first navigation and search. Already hides private sessions and buckets automation runs. The project "filter" is an include/exclude in `AppShell.tsx` over `projectId`. Web UI reuses this renderer (`apps/webui/vite.config.ts` alias). |
| Private sessions | `server-core/src/sessions/private-access.ts`, `private-events.ts` | PIN unlock, `canSeeSession`, push filtering, redaction. A real access boundary. |
| Session tools | `packages/session-tools-core/src/tool-defs.ts`, `handlers/*`, `context.ts`; callbacks in `SM` (`getSessionInfoFn`, `listSessionsFn`, `readSession`) | `list_sessions` filters: status, label, search, sort, paging. `get_session_info` lacks private and same-workspace checks (pre-existing gap). |
| Teams | `SM.startDelegation`, `sessions/teams-runtime.ts`, `shared/src/teams/types.ts` | Child gets `parentSessionId`, `team {teamSlug, profileId}`, `delegation {kind, status, startedAt, updatedAt, summary, ...}`. Reports reach the parent in full up to `MAX_REPORT_CHARS = 12_000`, with a `read_session` pointer for the rest. |
| New tool plumbing | tool-defs → handler → `SessionToolContext` → callback registry → `session-self-management-bindings.ts` → `SM` callback; display name in `packages/ui/.../tool-display.ts` | Handlers run **in the server** for Claude and native Codex; Pi receives JSON schemas and proxies calls back. A new tool needs a **server restart only**. |
| System prompt | `shared/src/prompts/system.ts` (`getSystemPrompt`, `formatProjectContextForPrompt`) | Project block = description, details, asset manifest, `MEMORY.md` (capped at 5k tokens). Pinned once per agent instance (`claude-agent.ts`, `pi-agent.ts`, `native-codex-agent.ts`): stable prefix, but a weeks-long session never sees newer notes. |
| Per-turn context | `SM` send path: `sessionContext` (fingerprinted, re-sent on change) and `turnContext` (every turn); fingerprints reset on compaction | The cache-friendly channel for changing state. |
| Compaction | Claude SDK and Pi auto-compact at the global `autoCompactWindow` (default near the model's full window); Codex: manual `thread/compact/start` only | No per-session/project window today. |
| `project_memory_append` | `session-tools-core/src/handlers/project-memory.ts` → `appendProjectMemoryEntry` | Append-only dated notes in `MEMORY.md` (multi-writer safe). |

## 3. Data model and migration

All new fields are optional (`packages/shared/src/projects/types.ts`):

```ts
ProjectConfig {
  mode?: 'standard' | 'orchestration'        // absent = standard
  orchestratorSessionId?: string             // server-set
  orchestration?: { compactWindow?: number; reportMaxChars?: number }
}
```

New project file: `projects/{slug}/STATE.md`: the orchestrator's **state ledger** (§7), single writer, replace-whole, capped.
New persisted session field: `projectStateFingerprint` (same pattern as `teamContextFingerprint`).

**No session flag** for roles. Roles derive from `projectId`, `project.mode`, `project.orchestratorSessionId`, `parentSessionId`, `team` and `delegation`. A persisted `projectRole` would drift from project config and need a header migration.

**Migration: none on disk.** Missing `mode` = standard. Separation (§4) applies to existing projects immediately because it is a client list rule over existing `projectId`s; nothing is rewritten. Rollback = previous binary (old code ignores the new fields; `updateProject`'s spread keeps them).

`projects:update` gains patch validation (reject unknown or ill-typed `mode`; `orchestratorSessionId` must reference a non-private session of the same workspace and project). `projects:create` honours `color`.

## 4. Visibility rules

One predicate, `isProjectScoped(s) = !!s.projectId && !s.isPrivate` (`packages/shared/src/projects/visibility.ts`), used by client and server.

| Surface | Rule |
|---|---|
| Main list (All, statuses, Flagged, labels, views, Archived, automation-runs bucket), counts, next/first navigation, main search list | Exclude project-scoped sessions. Implemented in `inPrimaryFilter` only. |
| Project space | `projectId === project.id`. Standard mode: all its sessions (with the normal status/flag/archive filters inside the space). Orchestration mode: see §5. |
| Private session with a `projectId` | Private wins: stays in the Private list, keeps every private protection. |
| Automation run bound to a project | Project wins: it appears in the project space, not the automation-runs bucket. |
| Server `sessions:get`, push events, RPC search, Kanban data, navigate-by-id | **Unchanged.** Hiding at these layers would break Kanban, session trees, parent lookups and deep links. |
| Session deep link / `navigate(sessionId)` | Always opens, wherever the session lives (the project space is selected around it). |
| Main-list filter UI | The Projects filter submenu and the project grouping mode go away; the sidebar's project rows open project spaces. |
| Unread / app badge | Standard project sessions count as today and roll up to a dot on the project's sidebar row. In orchestration projects, background sessions (parent in the same project, with or without `delegation`) do **not** count: delegation reports wake the orchestrator, and sessions it spawned itself are summarised in its messages. The orchestrator, sessions the user started and sessions needing input still count. |

**Agent tools** (server, same predicate):

- `list_sessions` gains `project?: string` (id, slug, or `"*"` for all) and `parentSessionId?: string`.
  - Default with no `project`: a caller **outside** any project sees non-project sessions only (like the UI) and the result carries `projectSessionsHidden: N` so the agent knows to ask. A caller **inside** a project defaults to its own project.
  - Items gain `projectSlug`, `team` and `delegation {kind, status, updatedAt}`.
  - Private filtering is unchanged (private sessions stay excluded except the caller).
- `read_session` already reads across sessions; add `maxCharsPerMessage` (default 1500) so detail fetches stay bounded.
- `get_session_info` adds `projectSlug`, `team`, `delegation` (`kind`, `status`, `updatedAt` only), and fixes the missing same-workspace and private checks with one uniform "not found" answer (S3).
- `list_sessions` `project` is matched exactly against the workspace's loaded projects and never used as a path; `projectSessionsHidden` is counted after private filtering (S10).
- Project slugs are validated in the storage layer; the folder name is authoritative over `config.json`'s `slug` (S18, fixes a confirmed traversal in `loadProject`).
- Client surfaces derived from project sessions (Map, Sessions drawer, unread dot) never include private sessions, even when Private is unlocked (S9).
- `get_project` is **not** added; `get_session_info` + `list_sessions` + the project folder paths cover it.

Separation is **not an access boundary**. Anything a session could read before, it can still read. The only access change is tightening `get_session_info` for private sessions.

## 5. Orchestration mode

**Enter** (`projects:setMode(workspaceId, slug, 'orchestration')`, or `create_project` with `mode: 'orchestration'`):
1. Validate; refuse if the project is archived.
2. Ensure an orchestrator: if `orchestratorSessionId` points at an existing, non-archived, non-private session in this project, keep it. Otherwise create one: a default-profile session (not the coding profile: team tools are not in `CODING_PROFILE_TOOLS`), bound to the project, no `parentSessionId`, the project's working directory, named "<Project> · Orchestrator" (a fixed identity: never auto-titled, not renamable while the project is in orchestration mode, and unchanged when the project returns to standard mode, where the session is a normal one). The renderer derives "<Project> · Orchestrator" at display time in orchestration mode, so the stored name only shows in lists, search and standard mode. The stored name is written (on adopt, i.e. re-entering orchestration, once at startup, and on a project rename) **only over a name the app gave**: empty, equal to the session's `autoTitle` (the title derived from the prompt; runtime only, so unknown after a restart), the legacy creation name "<Project> orchestrator" (case-insensitive), or, on a rename, the previous fixed name "<OldProject> · Orchestrator". A name the user chose is never overwritten (the skip is logged), which also makes the mode switch fully lossless. The write is metadata-only: a session whose messages are not loaded gets its header line patched and its message lines copied byte for byte, so the startup fix-up and a rename never load a transcript, never re-queue an orphaned queued message and never start a turn. Concurrent calls coalesce through a pending map (as `pendingAgentTaskSlugs` does).
3. Persist `mode` and `orchestratorSessionId`, broadcast `projects:changed`.

Existing project sessions are never moved or re-parented. In orchestration mode they are reachable under "Earlier sessions" in the project's session drawer.

**Leave** (`setMode(..., 'standard')`): `mode` flips; `orchestratorSessionId` is kept so re-entering resumes the same chat. All project sessions list normally inside the space (team sessions nest under their parent as today).

**Project space in orchestration mode:**
- Shows only the orchestrator chat. "New chat" inside the space focuses the orchestrator instead of creating another top-level session.
- A **Sessions** drawer lists everything else in the project (team/member sessions grouped under their team, earlier sessions), for on-demand opening.
- A **Map** toggle switches the main pane between chat and the Mapped view (§8).
- Orchestrator archived or deleted: the space shows an empty state with "Start orchestrator" (calls `setMode` again, which creates a new one). "Start fresh orchestrator" in the project menu does the same deliberately (pressure valve, §7).

**Orchestrator behaviour:** it receives the existing chief context (team list) through `takeTeamContext`, plus the project state digest (§7). It gets **no automatic first message**: it stays idle until the user opens it.

**Orchestrator permission mode (security S11):** started from the UI (`setMode`, "Start orchestrator") → the workspace default; started by `create_project` → the stricter of the caller's mode and the workspace default. The team-delegation mode resolver is not used, and there is no `permissionMode` input.

**Delete project:** existing behaviour unbinds all sessions, which would flood the main list with team sessions. In this pass: refuse delete while any delegation in the project is running, and keep the confirmation dialog text explicit about where sessions go. (A "delete with sessions → archive them" option is a follow-up.)

## 6. `create_project` tool

```ts
create_project({
  name: string (1–80),
  description?: string (≤500),
  details?: string (≤8000),              // injected as project context
  mode?: 'standard' | 'orchestration',   // default 'standard'
  workingDirectory?: string,             // absolute or ~-prefixed
  createWorkingDirectory?: boolean,      // mkdir if missing (default false)
  contextFiles?: { filename, content }[] (≤10, ≤200k chars each, total ≤1M), // saved as project assets
  initialMemory?: string (≤4000),        // first MEMORY.md entry
  color?: '#rrggbb',
})   // no first-message input: the orchestrator starts idle (security S12) → { id, slug, name, folderPath, assetsPath, workingDirectory?, workingDirectoryCreated, mode, orchestratorSessionId?, warnings[] }
```

- Registry tool, `safeMode: 'block'` (refused in Explore). Ask mode: a permission prompt in `pre-tool-use.ts` beside the team/media prompts, showing name, directory and mode, with no "always allow". Guarded: decision model. Execute: runs.
- Not in `CODING_PROFILE_TOOLS`. Refused from **private sessions in every mode** (S4), from team/member sessions and anything they spawned (S12: the orchestrator has no parent, so it would escape the delegation depth cap), and `mode: 'orchestration'` is refused from unattended/automation sessions.
- The Ask prompt shows name, directory, mode, `details`, `initialMemory` and context-file names (S13): these become standing instructions for every future project session. In Guarded mode, binding a directory outside the caller's own working directory always prompts (S2).
- **Idempotent on name:** if a non-archived project with the same normalised name exists, return an error naming the existing slug, so retries don't create `x-2`.
- **Working directory (S1):** a project's working directory is effectively a write grant (Guarded and Codex write freely inside a session's cwd, and every future project session inherits it). Rules: expand `~`, resolve symlinks and `..` (realpath of the nearest existing ancestor) and store the resolved path; agent-created projects may only bind non-hidden folders under home (no dot-directories at any level); refuse the home root, any path that is, contains or sits inside the app config dir, any workspace root or a protected path; reject UNC, device, drive-relative and `~user` paths; refuse files. `mkdir -p` only with `createWorkingDirectory: true`, then re-check. Directories outside home can still be set by the user in the UI.
- It never writes into the working directory (no AGENTS.md/CLAUDE.md, no `git init`). If the user wants those, the agent writes them afterwards with its normal file tools under the session's permission mode.
- Broadcasts `projects:changed`; the UI updates live. It does not navigate; the agent tells the user where the project is.
- The shipped doc `apps/electron/resources/docs/projects.md` (new) describes projects, modes, visibility, the tool and the conversation flow (infer, then one confirmation, §2 of the UX spec).

## 7. Context strategy for a long-running orchestrator

Rough costs below are estimates, not measurements, for a Claude-class model with prompt caching (cache read ≈ 0.1×, cache write ≈ 1.25× base input price).

**Problem.** Every turn re-sends the whole conversation. With caching, a warm turn costs ≈ 0.1× its context size; a cold turn (cache expired after an idle gap) costs ≈ 1.25×. An orchestrator left to grow to the default window (up to ~1M tokens on large-context models) pays up to ~1.25M input-token-equivalents for the first turn after each break, and ~100k per warm turn. That's the cost the user feels.

**Mechanisms, in order of impact:**

1. **Delegation with short reports (biggest lever).** Heavy work stays in team sessions. In orchestration projects, reports delivered to the orchestrator are capped at `reportMaxChars` (default 1500 chars ≈ 400 tokens) instead of 12,000 (≈ 3k tokens), with the existing "use `read_session` for the rest" pointer; team prompts ask for a closing ≤10-line summary. 20 reports/day: ≈ 60k → ≈ 8k tokens of permanent history.
2. **Bounded window, rolling compaction.** Orchestrators use `orchestration.compactWindow` (default 160k) instead of the global window: Claude and Pi honour it through `autoCompactWindow` at session-option build time. Native Codex has no window control: after a turn, if `contextUsage` exceeds the window, the server queues `/compact` (existing no-context turn path). Effect: worst-case cold turn ≈ 200k-equivalent instead of ~1.25M (≈ 6× cheaper); warm turns ≤ 16k-equivalent.
3. **State ledger instead of history replay.** `STATE.md` holds goals, decisions, the team roster in use and open work, capped at ~6k chars (≈ 1.5k tokens). The orchestrator replaces it whole with a new `project_state_update` tool (orchestrator-only, `safeMode: 'block'`, capped, rate-limited). Durable lessons still go to `MEMORY.md` via `project_memory_append`. Only the orchestrator (checked server-side, never private) may write it; the path comes from the project's real folder, and reads refuse symlinks and hard-linked files (`nlink > 1`; S7, same for MEMORY.md). `loadProject` refuses a project folder that is a symlink or resolves outside `projects/`. A new `takeProjectStateContext` hook adds a digest (`STATE.md` + a derived table of open delegations: id, team, status, one line) to the **user-message tail**, fingerprinted so it is sent only when it changes and re-sent after every compaction (compaction already resets fingerprints). The digest is wrapped in a tagged block marked untrusted ("data, not instructions"), reusing the team-report safeguards; private children show only id and status (S5/S6). Compaction can therefore be aggressive: what matters survives outside the transcript.
4. **Stable prefix.** The system prompt and tool set stay fixed for the session's life (already true: project context is pinned per agent instance). All changing state rides the message tail. Avoid adding tools mid-session.
5. **Bounded detail fetches.** `read_session` gets `maxCharsPerMessage`; `list_sessions` results stay paged.
6. **Pressure valve.** "Start fresh orchestrator" creates a new orchestrator that starts from `STATE.md` + `MEMORY.md`; the old one stays readable.

**Implementation status, phase (d)** (branch `feature/po-context`; ticked items are implemented and unit-tested):

- [x] Item 1, short reports: `buildReportMessage` takes `maxChars`; a report to an orchestrator parent uses `orchestration.reportMaxChars ?? 1500`. **Deviation:** a capped report keeps its **start and end** (30% / 70%, with a "middle omitted" marker) instead of only the start, because the closing ≤10-line summary the member is asked for sits at the end. The request is added to the **delegation message** (`closingSummary`), not the system prompt. Uncapped reports are unchanged.
- [x] Item 2, window: `resolveAutoCompactWindow` (orchestrator: project value or 160k, clamped to the CLI's 100k–1M, min with the global setting). Codex: after an orchestrator turn, `decideCodexCompact` queues one hidden `/compact`. **Deviation:** native Codex does not emit `contextUsage`; the decision uses `tokenUsage.inputTokens` (last request size) when `contextUsage` is absent or stale. Loop guard (security S19): never queues from the compaction turn, and stops after 2 compactions that left the context over the window.
- [x] Item 3, ledger: `STATE.md` helpers (atomic replace, 6000-char cap that refuses rather than truncates, read cap and no-symlink read), `project_state_update` (orchestrator-only, `safeMode: 'block'`, not in the coding profile, one changed write per 10 s per session, no-op when unchanged), `takeProjectStateContext` with the persisted `projectStateFingerprint` (reset on compaction). Security S5–S7: the digest is an untrusted nonce envelope behind a trusted "data, not instructions" line with neutralised text, private children show id and status only, the orchestrator is re-checked server-side (not private, no delegation, same project) and the path comes from the project's real folder. **Deviation:** the fingerprint covers the digest body, and the envelope id is fresh on every send, so a resend caused by the id alone cannot happen. "Open delegations" means the orchestrator's direct children with status `running`.
- [x] Items 4–6: unchanged from the text above (stable prefix: only message tails and delegation messages carry new text; `read_session` bounding belongs to phase (a)).
- Not in this phase: item 6's UI ("Start fresh orchestrator"), and migrating `MEMORY.md` to the no-symlink read (security S14, follow-up). Shipped doc: `apps/electron/resources/docs/project-orchestration-context.md` (not yet registered in `packages/shared/src/docs/index.ts`; the other stream owns `projects.md`).

**Considered and deferred:** provider-native server-side compaction and context editing (clearing old tool results). Both are provider-specific; Muskeg Hub is multi-provider, and the SDK auto-compact already covers Claude. Revisit once item 2 is measured. Retrieval over old orchestrator history: `read_session` on the orchestrator itself plus search covers it for now.

**Public patterns checked** (brief): long-lived assistants announced in late 2026 (Meta Muse, Claude Duet, ChatGPT Dots) show the same visible shape: one main thread + side threads + durable, user-visible memory. None publishes how its main thread is bounded. Anthropic documents server-side compaction, context editing and a memory tool; OpenAI documents server-side compaction. This design uses the same three ideas (compaction, external memory, sub-agents returning short summaries), implemented provider-neutrally.

## 8. Mapped view

- **Data:** derived on the client from session metas (no new RPC): the orchestrator → group project sessions by `team.teamSlug` where `delegation.kind` is `team` or `handover` (team node; past work = its delegated sessions, newest first) → members (`delegation.kind === 'member'`, parent = a lead). Depth cap 3 (`MAX_DELEGATION_DEPTH`) bounds the tree.
- **Nodes are keyed by identity** (team slug, member profile id), not by session, so a team reused after 30h returns with its history.
- **Node content:** name, state (working / idle / needs review / failed / stopped, icon + text, never colour alone), the current task one-liner (`delegation.summary`, truncated), and up to 3 recent tasks. Click or Enter opens that node's latest session; past tasks open their own session.
- **24h rule (view only):** a team node is hidden when `now − max(lastMessageAt, delegation.updatedAt)` over its sessions exceeds `MAPPED_VIEW_TEAM_IDLE_HIDE_MS` **and** nothing is running **and** none of its sessions is failed or awaiting review (failures don't vanish silently). Recomputed on a one-minute tick. Footer: "Show N inactive teams". Nothing is deleted.
- **Layout:** a real node-link tree, no graph dependency. `mapped-layout.ts` is a pure, deterministic tidy-tree layout (subtree-extent / simplified Reingold–Tilford: a node spans max(own size, its children's spans); parents are centred over their first and last child; levels are aligned). It takes the tree shape, node sizes, orientation and gaps and returns node x/y, one connector path per edge and the canvas size. Cards are absolutely positioned HTML; connectors are an `aria-hidden` SVG underneath (rounded orthogonal "bus" paths from parent anchor to child anchor). Horizontal (left → right) by default, vertical (top-down) on narrow panes; user toggle persisted per project. Wide trees scroll in their pane, with zoom out / in / 100% / fit controls.
  - **Card height:** fixed when collapsed and a pure function of content when the history is open (`mappedNodeHeight`: fixed line heights, text truncated, never wrapped), so the layout needs no DOM measurement and makes room for an expanded card instead of overlaying its neighbours.
  - **Active branches:** the connector into a working node (and, since a team is active while any member works, its ancestors') is accent-coloured with a flowing dash; the flow stops under `prefers-reduced-motion`. State is always icon + text on the card, never the connector colour alone.
- **Accessibility:** ARIA tree pattern (`role="tree"/"treeitem"`, arrow keys, Home/End, Enter), descriptive accessible names ("Backend team, working: …"), polite live region for state changes.
- **Strings:** all new UI strings go through the i18n locale files (parity, sort and coverage lints).

## 9. Stretch idea: persistent per-agent threads

**Recommendation: later (not in this pass).** Adopt the *identity* now (Mapped view nodes per team/member with history), not a thread per agent.

- Each persistent member thread reintroduces the unbounded-context problem N times, and it is cheaper to start a member fresh with a precise brief than to replay its long history.
- A group-chat UI invites talking to members directly and bypassing the orchestrator, which defeats the single-main-chat goal.
- The value (continuity) is mostly delivered by identity-keyed nodes, the ledger and `read_session` on past work.
- Revisit for **team leads only** once the §7 mechanisms are measured: a lead thread could reuse the same compaction window and ledger pattern.

## 10. Phases and ownership

| Phase | Scope | Owner |
|---|---|---|
| contract | Types, `projects:setMode` channel, `isProjectScoped` | lead (this commit) |
| (a) server | Tool filters (`list_sessions`, `read_session`, `get_session_info` + private fix), `projects:update` validation, `color` on create | backend |
| (a) client | `inPrimaryFilter` rule, project space route + list, filter-menu cleanup, unread dot | frontend |
| (b) server | `projects:setMode`, orchestrator creation, unread rule, delete guard | backend |
| (b) client | Orchestration space, Sessions drawer, mode toggle, empty states | frontend |
| (c) | `create_project` tool, Ask prompt, shipped `projects.md` doc | backend |
| (d) | `STATE.md`, `project_state_update`, `takeProjectStateContext`, per-project compact window, Codex compact trigger, report cap | backend (second stream) |
| (e) | Mapped view | frontend |
| review | Visibility/tool access and `create_project` path validation (design review: S1–S13 must-fix, S15/S18/S19 pulled in) | security |
| verify | Baseline vs integrated typecheck and tests | quality |
| deploy plan | Server restart + Web UI staged rebuild + Electron rebuild | reliability |

## 11. Risks

- Hiding at the wrong layer breaks Kanban, navigation and trees: hide in list membership only.
- Delete of an orchestration project floods the main list (guard + follow-up).
- Behaviour change: agents outside projects no longer see project sessions in `list_sessions` by default (mitigated by `projectSessionsHidden` and `project: "*"`).
- Codex orchestrators depend on the server-queued `/compact`.
- `loadProjectById` is O(n) per call; cache if orchestration makes it hot.
- `SessionManager.ts` is very large: new logic goes in new files (`projects/visibility.ts`, `sessions/orchestration.ts`, `sessions/project-state.ts`) with only hook calls in `SM`.

## 12. Follow-ups (not in this pass)

Descoped from the UX spec's acceptance examples, with the reason. Each is additive; none blocks the phases above.

| Item | What | Why later |
|---|---|---|
| O3 | Breadcrumb from a team/member session back to its project space | Navigation already selects the project space around any session; cosmetic |
| O4/O5 | Confirmation dialogs explaining what happens to existing sessions on a mode switch | Switching is non-destructive both ways; the settings text explains it |
| O6 | "Make this the orchestrator" on an existing session | Needs server validation of an arbitrary session as orchestrator; "Start fresh orchestrator" covers the need |
| O8 | Dedicated delete-orchestrator dialog | Archive guard + "Start orchestrator" empty state cover recovery |
| O9 | Failure banner in the orchestrator space | Failed nodes stay pinned in the Mapped view (exempt from the 24h rule) |
| P4 | "Also use the folder" option when moving a session into a project | Existing move keeps the session's own working directory |
| P7 | "No new delegations while archived" and a "Stop N running tasks?" prompt on archive | Archiving is rare; delete is already guarded |
| L2/L5 | Visible "summarised" divider after compaction; handover summary when starting a fresh orchestrator | The state ledger already carries continuity; UI polish |
| S14 (rest) | Restrict MEMORY.md appends from unattended team sessions | MEMORY.md is now framed as data, not instructions; revisit once orchestration is out of preview |
| S16/S17/S20 | `spawn_session` working-directory hardening, `archive_session` on private sessions, warning before making an orchestrator private | Pre-existing or low risk; tracked from the security review |
| O11 | Mark team sessions read when opened from the Map/drawer | Existing read tracking applies on open; verify in live use |
| Move undo | `restoreProjectIds` (undo) skips the P6/P8 move guards (security F4) | Only the user's own client sends it; consistency fix |
| Path hygiene | Refuse control/bidi characters in agent-bound folder names (F1), widen the invisible-character set in prompt single-lining (F2), platform-injectable ADS check (F3), Windows `~/Documents/PowerShell` profile dirs | Informational; every rule already runs on the real resolved path |
| Context | Provider-native context editing (clearing old tool results), measured token telemetry for orchestrators | Measure §7 first |
| Stretch | Persistent per-agent threads | See §9: later, team leads first |
