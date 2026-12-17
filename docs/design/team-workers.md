# Team workers: an optional third tier of cheap, member-owned helpers

Status: **proposed**, for review. Documentation only; nothing here is implemented.
Symbol names are the stable anchor; line numbers drift. `SM` = `packages/server-core/src/sessions/SessionManager.ts`.

## 1. Goals and non-goals

A **worker** is a cheap, narrowly scoped helper that one team **member** creates for mechanical, high-volume work whose output is cheap to verify (reformatting, extraction, bulk lookups, first-pass checks). The worker *profile* persists and is reused; every task runs in a **fresh session**.

Goals:

1. **Opt-in per team**, off by default.
2. **Created by the member when needed**, not at team creation. Visible to and usable by that member only.
3. **Cheap models only**, from a per-team allowlist (connection + model) the user controls.
4. **Never more power than the member**: permission mode and sources at most the member's, no delegation, depth capped.
5. **Bounded**: per-member caps on workers and concurrent tasks, a duplicate check, update-instead-of-add with a change log.
6. **Plain Markdown storage**, validated by `team_validate`, editable by the user, with usage stats for pruning.
7. **Cheap to check**: a structured return (data / diff / pass-fail + note).
8. **Visible and accounted for**: workers show under their member in the team UI and Mapped view; their cost rolls up into member and team totals.

Non-goals: workers shared across members; workers that delegate; persistent worker *sessions* or threads; automatic model choice or routing; a new LLM client (workers are ordinary sessions); replacing `call_llm`, `decide` or the Agent tool (§11); per-task budgets in dollars (open question Q5).

## 2. Current architecture (as found)

| Area | Where | Notes |
|---|---|---|
| Team files | `packages/shared/src/teams/types.ts`, `storage.ts` | `teams/{slug}/TEAM.md` + `profiles/{id}.md`, parsed with gray-matter, written with `atomicWriteFileSync` + `serializeMarkdown` (drops empty values). `saveTeam` preserves **unknown frontmatter keys**, so a new `workers:` block survives old code. `loadTeam` reads only `profiles/`; a `workers/` folder is invisible to it. `deleteProfile` unlinks one file and knows nothing else. |
| Validation | `teams/validation.ts` (`validateTeam`), tool `team_validate` | Collects `team.issues` from load, then checks each profile's connection, model, sources, skills against `getTeamSetupInfo` (`setup-info.ts`; `getConnectionModelIds`). Errors vs warnings. |
| Delegation | `SM.startDelegation`, `SM.buildTeamsFns`, `sessions/teams-runtime.ts` | Child session gets `parentSessionId`, `team {teamSlug, profileId}`, `delegation {kind, status, depth, rounds, ...}`. Model/connection come from the profile; mode from `resolveDelegationPermissionMode(callerMode, requested)`; sources from `existingSourceSlugs(profile.sources)`. |
| Depth | `MAX_DELEGATION_DEPTH = 3`, `SM.delegationDepth` | Chief 0 → lead 1 → member 2 → **worker 3** fits exactly. A user-driven team chat is depth 0, so the number alone does not bound a worker there (§3). |
| Reports | `SM.onDelegatedTurnEnded` → `finishDelegation` → `buildReportMessage` | The child's final text is enveloped as untrusted data (`envelopeUntrusted`, `neutralizeReportText`, `TEAM_REPORT_TRUST_LINE`), capped at `MAX_REPORT_CHARS = 12_000` with a `read_session` pointer, at most `MAX_REPORT_ROUNDS = 5` per delegation. The report wakes the parent. |
| Tool plumbing | `session-tools-core/src/tool-defs.ts` → `handlers/teams.ts` → `SessionToolContext.teams` (`TeamsCapability`, `context.ts`) → `session-self-management-bindings.ts` → `SM.buildTeamsFns` | Handlers run in the server for Claude and native Codex; Pi gets JSON schemas and proxies calls back (`proxyToolDefs`). A new tool needs a server restart only. |
| Who gets which team tools | `shared/src/agent/session-scoped-tools.ts` `preloadedTeamTools` | Only **preloading**: lead → `delegate_to_member`, chief → `assign_team`. Every team tool stays callable through tool search. Real checks are in `buildTeamsFns` (`delegateToMember` needs `managed.team`, refuses self and the lead). |
| Permission mode | `shared/src/agent/mode-types.ts` `clampPermissionMode`, `resolveDelegationPermissionMode` | The caller's mode is the ceiling, **except** an Ask-mode caller may request a looser mode the user approves. Workers must not use that exception. |
| Gate | `shared/src/agent/core/pre-tool-use.ts` (`shouldPromptInAskMode`: the `assign_team\|delegate_to_member\|handover_to_team` block; `create_project`) | Asks the user for a looser team mode in Ask mode; the "always allow" key `teams:escalate:<mode>` is global, not per team. `create_project` is only *prompted* here; the refusal for delegated sessions is server-side (`sessions/create-project.ts`, `caller.inDelegatedLineage`). Tools declare `safeMode: 'block'` (refused in Explore). `runPreToolUseChecks` is a pure function of `PreToolUseInput`, which carries **no session role** (team, delegation, worker) today; Claude, native Codex and Pi each call it from their own adapter. |
| Cost | `SM` `addTurnUsage` (`sessions/turn-usage.ts`), `TokenUsage.costUsd` | **Per session only.** |
| Mapped view | `apps/electron/.../projects/MappedView.tsx`, `mapped-tree.ts` | Client-derived from session metas (orchestrator → teams → members). |
| Shipped doc | `apps/electron/resources/docs/teams.md` | What the in-app agent reads when authoring teams. |

### Findings that shape the design

1. **Cost does not roll up.** `tokenUsage.costUsd` is accumulated per session; nothing on the server or client sums a parent with its children (the Kanban card shows one session's `costUsd`). Today a lead's number excludes its members. Worker cost therefore needs a new, derived rollup (§13).
2. **Unknown price is stored as `0`.** `AgentEventUsage.costUsd` is optional and `addTurnUsage` does `usage.costUsd ?? 0`. A backend that reports no price looks free. Cheap-model savings can't be measured honestly until "unknown" is representable (§13).
3. **No `team` binding means "chief".** `SM.takeTeamContext` gives any session without a `team` binding the chief context, and `assign_team` is available. A worker session built naively (no binding) would be a chief. Workers need their own role, handled before the chief branch (§3).
4. **Members can already delegate to peers.** `delegate_to_member` is lead-only only by preloading and prompt text; `buildTeamsFns` allows a member to target another member (never the lead). A peer-delegated member sits at depth 3 and so cannot create workers (the existing depth message applies).
5. **Agents can write the team files directly.** Nothing stops a member with file-write rights from editing `TEAM.md` (allowlist, caps) or a worker file. Server-side checks must therefore read the files fresh and clamp from live state, and writes to those paths need a gate (§9, §14).
6. **Handover keeps depth** (`nextHandoverChain`), so depth alone never bounded handover loops; irrelevant to workers, who cannot hand over.
7. **A session's sources are not a ceiling at runtime.** `startDelegation` sets `enabledSourceSlugs` once, but calling a tool of any other usable workspace source makes the gate return `source_activation_needed`, and every backend then calls `SM`'s `onSourceActivationRequest` (also reachable as `activateSourceInSessionFn`), which adds the source **without a prompt in any mode**. A worker built the same way could reach every source in the workspace, so "sources ⊆ member" needs a runtime check (R3). The same gap exists for members today (their profile `sources` are not a ceiling either); fixing it for members is out of scope here (Q13).
8. **A parent can revive a finished delegated child.** `assertMayMessageSession` lets a session message its descendants, and `markDelegationTurnStarted` sets a `delivered` child back to `running` on the next turn. For a worker that would run more work without `workers.delegate`: no allowlist or mode re-check, no cap check, no stats (R14).
9. **Team file reads follow symlinks.** `safeJoin` in `teams/storage.ts` is a lexical check and profiles are read with `readFileSync`. A worker file that is a symlink to a secret would be read by the server, in process, outside the protected-read check (`findProtectedRead`) that guards agent reads in Explore, Ask and Guarded, and `list_workers` would hand its body back as `instructions` (R9).

## 3. Roles, depth and session binding

| Session | Depth (chief-driven / user-driven) | Delegates? |
|---|---|---|
| Chief / orchestrator | 0 / n.a. | teams |
| Team lead | 1 / 0 | members |
| Member | 2 / 1 | peers (today), **its own workers** (new) |
| **Worker task** | 3 / 2 | **never** |

A worker task session is created by `startDelegation`-style code with:

```ts
// packages/shared/src/teams/types.ts
SessionDelegation.kind: 'member' | 'team' | 'handover' | 'worker'      // 'worker' is new
SessionDelegation.worker?: {                                          // set only when kind === 'worker'
  teamSlug: string; memberId: string;
  workerId?: string;                 // absent for Phase 1 short-lived delegation
  model: string; connection?: string;   // resolved at start, for display and metrics
  modeCeiling: PermissionMode;       // the clamped mode at start (R2); the session never runs above it
  sourceCeiling: string[];           // the source set computed at start (R3); activation outside it is refused
  result?: WorkerResultSummary;      // parsed outcome (§7), no payload
  verdict?: 'accepted' | 'reworked' | 'discarded';   // set by review_worker_task
}
```

- `parentSessionId` = the member session; `delegation.depth` = parent depth + 1 as today. The Mapped view derives worker nodes client-side from `delegation.kind === 'worker'` and `delegation.worker`; no new RPC.
- The worker session gets **no `team` binding**. Setting `team {teamSlug, profileId: memberId}` would make `takeTeamContext` inject the member's instructions and `delegateToMember` treat the worker as the member. Instead one helper, `isWorkerSession(managed)`, is checked **first** in `takeTeamContext` (worker context only, §8), `buildTeamsFns`, `preloadedTeamTools` (returns `[]`) and the gate.
  - Without that check a worker would be a chief: `assignTeam` in `buildTeamsFns` needs no `team` binding, and `refuseOwnTeam` is a no-op without one. Depth alone does not stop it: under a user-driven lead a worker sits at depth 2, so `assign_team` would start a team at depth 3.
- Caller identity for every worker tool is taken from the session (`managed.team` + `effectiveProfileId`), never from arguments. There is no `memberId` argument anywhere.
- **"Member" means the profile, not the session.** A lead can have several sessions of the same member running at once (two `delegate_to_member` calls). They share one set of workers, and caps, locks and counters are keyed by `(workspace, teamSlug, memberId)` across all of them, never per session.
- `modeCeiling` and `sourceCeiling` are written by the server at start and are what the runtime checks later (R2, R3, R15). They are the record of what the worker was allowed, not an input from the worker file.

## 4. Data model and file layout

### 4.1 `TEAM.md`: opt-in, allowlist, caps

New optional block, all keys optional, absent = disabled. Read by `loadTeam` into `AgentTeam.workers?: TeamWorkersConfig`; written by `saveTeam` (new `workers` key, unknown keys still preserved).

```yaml
workers:
  enabled: true                  # default false
  models:                        # the cheap-model allowlist; connection slug + model id
    - connection: fast-connection
      model: small-model-id
  maxPerMember: 5                # default 5, server ceiling 20
  maxConcurrentPerMember: 3      # default 3, server ceiling 8
  maxConcurrentPerTeam: 8        # default 8, server ceiling 16; beyond the approved guardrails, see §14 (cap exhaustion)
```

```ts
interface TeamWorkersConfig {
  enabled: boolean;
  models: Array<{ connection: string; model: string }>;
  maxPerMember: number; maxConcurrentPerMember: number; maxConcurrentPerTeam: number;
}
```

Parsing clamps out-of-range numbers to the ceiling and reports a `team.issues` warning; an unparseable block reads as `enabled: false` (fail closed). Phase 1 uses the same block with `models` limited to one entry ("the worker model"), so Phase 2 needs **no format migration**.

### 4.2 Worker file

`teams/{team}/workers/{memberId}/{workerId}.md`; `workerId` follows `isValidProfileId` (kebab-case, unique per member). Paths are built like `getProfilePath` and checked to stay inside the team folder.

```markdown
---
name: Changelog formatter
owner: data-analyst              # member profile id; MUST equal the folder name
status: active                   # active | archived
scope: Reformat raw commit lists into the changelog template. Mechanical; output is diffed against the template.
model: { connection: fast-connection, model: small-model-id }
permissionMode: ask              # ceiling: explore | ask | guarded | allow-all; always clamped to the member's live mode
sources: [github]                # subset of the member's sources
returns: diff                    # default expected return: data | diff | pass_fail
createdAt: 2026-12-17T20:00:00Z
changes:                         # newest last, capped at 20 (older entries folded into one line)
  - { at: 2026-12-17T20:00:00Z, by: owner, note: created }
  - { at: 2026-12-18T09:10:00Z, by: owner, note: "Widened scope to release notes (reuse instead of a second worker)" }
---
(body = the worker's standing instructions)
```

- **Change log in frontmatter, not the body**, so it is visible in the UI and never enters the worker's prompt. `by` is `owner` or `user`; the user's UI edits append an entry too.
- No `thinkingLevel`: the runtime fixes the lowest useful level (default `low`; confirm the id against `THINKING_LEVEL_IDS`). Workers are not for reasoning.
- **Stats are not in the file.** They live in a sidecar `teams/{team}/workers/{memberId}/.stats.json`: `{ version: 1, workers: { [id]: { useCount, lastUsedAt, outcomes: {pass, fail, partial, unstructured}, verdicts: {accepted, reworked, discarded}, costUsd, costUnknownTasks } } }`.
  - *Why:* stats change on **every** task start and finish. Writing them into the Markdown would rewrite a file the member (`update_worker`) and the user (editor, `ChangedOnDiskBanner`) are also editing: a read-modify-write race that can lose an edit, a banner on every task, and git churn in tracked workspaces.
  - The server is the sole writer, through one in-process queue per team, with `atomicWriteFileSync`. A lost increment is acceptable (advisory data); a corrupt sidecar reads as zeros plus a `team_validate` warning. The user resets stats by deleting the file.
  - `useCount` counts task starts; `lastUsedAt` is the last start. `costUsd` is lifetime spend, kept here because deleted sessions take their cost with them.
- **Optimistic concurrency on edits:** `list_workers` returns a `revision` (hash of the file content). `update_worker` must send it and is refused if the file changed ("changed on disk; call list_workers again"), so a user edit is never overwritten.

### 4.3 Member removal, archive and delete

- Hook in the `teams:deleteProfile` RPC path (and `deleteTeam`, which already removes the whole folder): before unlinking a member, set every one of its workers to `status: archived` with a change-log entry `by: user, note: owner removed`, and stop its running worker tasks (`finishDelegation(..., 'stopped')`). **Archive is the default**; files stay on disk.
- Archived workers are never listed to agents by default, never delegable, never count against `maxPerMember`. **Only the user can unarchive** (UI or editing the file); `archive_worker` is one-way for agents. Re-creating a member with the same id does not revive archived workers on its own.
- Permanent delete is a user action (UI, Prune dialog). Folders whose `owner` has no profile are reported by `team_validate` (§4.4).
- `deleteTeam` removes `workers/` with the rest; running worker sessions are stopped by the existing team-delete path (to be confirmed in tests).

### 4.4 `team_validate` coverage

`validateTeam` gains `validateWorkers`, run when `workers` is present or a `workers/` folder exists (an off team with files gets a warning).

| Severity | Check |
|---|---|
| Error | Unparseable worker frontmatter; missing name/scope/instructions; `owner` ≠ folder name; invalid `permissionMode`; active worker whose owner is not a profile or is the lead (Q1); `workers.models` entry with an unknown connection; non-integer caps. |
| Warning | `enabled` with an empty allowlist; allowlist model not on its connection; worker model not in the allowlist ("model removed"); worker sources not a subset of the owner's; owner has more active workers than `maxPerMember`; caps above the ceiling (clamped); archived worker whose owner is gone; two active workers of one member with lexical scope similarity ≥ 0.8; corrupt `.stats.json`. |

## 5. Session tools

Registry tools (`executionMode: 'registry'`), handlers in `session-tools-core/src/handlers/workers.ts`, capability `ctx.workers: WorkersCapability` built by `SM.buildWorkersFns(managed)`, display names in `packages/ui/.../tool-display.ts`. All mutating tools are `safeMode: 'block'`.

**Who may call:** a session that is a *delegated member* of a team with `workers.enabled` (`managed.delegation` set, effective profile is a non-lead profile, not a worker session). Chief, lead (Q1), worker and non-team sessions get "Workers are not available to this session." Every tool acts only on the caller's own workers; another member's id answers exactly like a missing one ("not found") so ids are not probeable.

| Tool | Args | Returns |
|---|---|---|
| `list_workers` | `workerId?`, `includeArchived?` | `{ caps: {maxPerMember, used, maxConcurrent, running}, allowedModels[], workers: [{id, name, scope, model, modelAllowed, permissionMode, effectiveMode, sources, returns, status, revision, lastUsedAt, useCount, running, lastChange}] }`. With `workerId`: adds `instructions` and the change log. |
| `create_worker` | `name`, `scope` (≤500), `instructions` (≤8000), `model {connection, model}`, `permissionMode?`, `sources?`, `returns?`, `distinctFrom?: [{workerId, reason}]` | `{ id, revision }` or a refusal (§6). |
| `update_worker` | `workerId`, `revision`, `patch {name?, scope?, instructions?, model?, permissionMode?, sources?, returns?}`, `reason` (required, ≤200) | `{ id, revision, changeLog entry }`. |
| `delegate_to_worker` | `workerId`, `task` (≤8000), `title?`, `expect?: 'data'\|'diff'\|'pass_fail'`, `permissionMode?` (lower only) | `{ sessionId, workerName, model, effectiveMode, note? }`, returns immediately like `delegate_to_member`; the report arrives later (§7). |
| `archive_worker` | `workerId`, `reason` | `{ id, archived: true, stoppedTasks }`. |
| `review_worker_task` | `sessionId`, `verdict: 'accepted'\|'reworked'\|'discarded'`, `note?` | `{ recorded: true }`. Own worker tasks only; last verdict wins. Feeds the metrics (a sixth tool beyond the five requested). |

Errors are plain, actionable text (same style as `startDelegation`), for example:

```
create_worker → "Refused: this overlaps your worker "changelog-formatter" (scope: Reformat raw commit lists…). Reuse it with delegate_to_worker, or widen it with update_worker (revision 3f9a1c)."
create_worker → "You already have 5 of 5 workers. Archive or update one (archive_worker / update_worker)."
create_worker → "Model small-model-id on fast-connection is not allowed for this team. Allowed: …"
delegate_to_worker → "3 of 3 worker tasks are running. Wait for a report (check_delegations) or do this yourself."
delegate_to_worker → "This worker's model is no longer allowed. Call update_worker to move it to an allowed model."
```

**Phase 1 variant:** only `delegate_to_worker` exists, without `workerId` and with optional `sources`: it starts an ephemeral worker on the team's one allowed model, with no file written (the stats sidecar still records usage under the id `_ephemeral`).

## 6. Duplicate check

Runs inside `workers.create` (and in `workers.update` when `scope` or `name` change, excluding the worker itself), **server-side, under the member's lock** (§9, R10).

1. **Exact:** the derived `workerId` already exists (active or archived) → "exists: use or update it".
2. **Lexical pre-filter (no model):** normalise `name + scope` (lowercase, strip stop words, token set plus character trigrams); similarity = max(Jaccard of tokens, Dice of trigrams) against each of the member's non-archived workers. Candidates = top 3 with similarity ≥ 0.25. None → create without a model call (also the whole path when the member has no workers).
3. **`decide`:** one batch call through the server's `ctx.decide`, one item per candidate, state `{ proposed: {name, scope}, existing: {id, scope} }`, one `choice` question with a fixed option set:

   | Option | Meaning | Outcome |
   |---|---|---|
   | `distinct` | different kind of task | allowed |
   | `overlaps` | same kind of task, different breadth | refused, redirect to `update_worker <id>` |
   | `duplicate` | same task | refused, redirect to `delegate_to_worker <id>` |

   Refuse when `overlaps` or `duplicate` carries the top probability and **confidence ≥ 0.5**. Scope text is the only thing sent to the decision provider (no task content, no instructions).
4. **Unsure** (confidence < 0.5), decision model disabled, timeout or error: fall back to the lexical score. ≥ 0.6 → refuse as `overlaps`. Below that, the call is **refused once** with the candidates listed and the message "Unsure whether this differs from X. If it truly does, call create_worker again with `distinctFrom: [{workerId, reason}]`." A resubmission that names every candidate with a one-sentence reason is accepted and the reasons are written to the change log. The server does not judge the reasons; the point is an auditable justification and friction against reflexive creation.

`decide` output is advice: it can only turn a create into a refusal. It never overrides a cap, the allowlist or any rule in §9.

**The duplicate check is hygiene, not a security boundary.** The `name` and `scope` it compares are written by the member's model, so an injected or careless member can word a scope to read as distinct, put text aimed at the decision model into it, or pass `distinctFrom` with any reason. Nothing that limits power depends on this check: R2 to R4 bound what a worker can do, and R8's `maxPerMember` bounds how many exist. The check must therefore never be cited as the control for an abuse case (§14). Two rules keep it from becoming a cost or noise problem of its own:

- The `decide` state is the two scopes as JSON data, with the fixed question in the call's own instructions; scope text is never concatenated into the question.
- At most 10 `create_worker`/`update_worker` attempts per member per hour reach the duplicate check (refusals included). Beyond that the call is refused without a model call: "Too many worker changes in the last hour; reuse a worker or do the work yourself."

## 7. Structured return contract

The worker's assignment message (built like `buildAssignmentMessage` with `CLOSING_SUMMARY_INSTRUCTION`'s sibling) ends with the required format:

````
```worker-result
{ "outcome": "pass" | "fail" | "partial",
  "note": "<= 300 chars: what was done, what to check",
  "data": <JSON value or string, optional>,
  "diff": "<unified diff of files changed or proposed, optional>",
  "checks": [ { "name": "...", "ok": true } ] }
```
````

- `expect` (`data`, `diff`, `pass_fail`) tells the worker which field is mandatory; `pass_fail` needs only `outcome` + `note`.
- **Parsed by the server** in `onDelegatedTurnEnded` before `finishDelegation('delivered', ...)`: the last `worker-result` block of the final text, JSON-parsed, schema-checked, fields length-bounded (`note` 300, `diff` and `data` share `MAX_WORKER_REPORT_CHARS`, default 6 000, below `MAX_REPORT_CHARS`). Parsed `outcome` and `note` go into `delegation.worker.result` and `delegation.summary`.
- No valid block → `outcome: 'unstructured'`: the raw final text is reported (enveloped and capped as today) and the task counts as failed for metrics. The member is told to check it by hand.
- **Self-reported and untrusted.** `pass` means "the worker thinks so". The report reaches the member through the existing path (`buildReportMessage`: `envelopeUntrusted`, `neutralizeReportText`, trust line), so the member verifies with the cheap checks the format enables: apply or read the diff, spot-check data, run the named checks. `review_worker_task` records what it concluded.
- Worker reports are limited to **one round** (`rounds` cap 1; a worker that wants more says so in `note`), so one task can wake the member once.

## 8. Runtime flow and lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant M as Member session
    participant H as Worker tool handlers (server)
    participant R as Teams runtime (SessionManager)
    participant F as Team files (TEAM.md, workers/)
    participant D as decide (duplicate check)
    participant W as Worker session (fresh)

    M->>H: list_workers
    H->>R: workers.list (caller = session identity)
    R->>F: read TEAM.md workers block, worker files, stats
    R-->>M: workers, caps, allowed models

    alt no suitable worker
        M->>H: create_worker(name, scope, model, ...)
        H->>R: workers.create
        R->>R: lock (team, member); validate enabled, allowlist, caps, mode, sources
        R->>R: lexical pre-filter vs own workers
        opt candidates found
            R->>D: choice: distinct / overlaps / duplicate
            D-->>R: probabilities, confidence
        end
        alt duplicate or overlaps or unsure
            R-->>M: refused, with the candidate to reuse or update
        else distinct
            R->>F: exclusive create workers/member/id.md
            R-->>M: created (revision)
        end
    else close match
        M->>H: update_worker(id, revision, patch, reason)
        H->>R: workers.update
        R->>F: rewrite file, append change log
        R-->>M: updated (new revision)
    end

    M->>H: delegate_to_worker(workerId, task, expect)
    H->>R: workers.delegate
    R->>R: re-check clamps, allowlist, concurrency cap, depth
    R->>W: createSession (kind worker, parent = member)
    R->>F: stats: useCount + 1, lastUsedAt
    R-->>M: started (sessionId), returns immediately
    W->>W: works on the task with clamped mode and sources
    W-->>R: final reply with worker-result block
    R->>R: parse and bound the result, finish delegation, add cost to stats
    R-->>M: report message (wakes the member)
    M->>H: review_worker_task(sessionId, verdict)
    H->>R: record verdict on the delegation
```

**Worker session creation** (`SM.startWorkerTask`, in a new file `sessions/workers-runtime.ts` with only hook calls in `SM`, as the orchestration doc does for its logic):

- `llmConnection`/`model` from the worker file, re-checked against the allowlist *now*; `thinkingLevel` fixed low; `enabledSourceSlugs` = worker sources ∩ the member profile's sources ∩ the member session's currently enabled sources, filtered by `existingSourceSlugs`; `permissionMode` = `clampPermissionMode(min(worker.permissionMode, requested), memberLiveMode)`; `workingDirectory` = the member's; `unattended` inherited like `startDelegation`. The resulting mode and source set are stored as `delegation.worker.modeCeiling` and `sourceCeiling` (§3).
- Callbacks: `SM` registers a worker session's tool callbacks (`mergeSessionScopedToolCallbacks`, `agent.onSpawnSession`, `onSourceActivationRequest`, browser functions) from a worker-specific builder, so a tool outside R7's list has no callback to reach in any backend (R7).
- Context: `SM.takeTeamContext` gains a worker branch ahead of the chief branch: the worker's instructions, the task framing, the return contract, `TEAM_REPORT_TRUST_LINE`. No team list, no profile of the member.
- Skills: none (Phase 2 may allow a subset). Browser, media, `spawn_session`, project, page and messaging tools are off (R7).
- Lifecycle reuses everything in `finishDelegation`: `running → delivered | failed | stopped`, the stall watchdog, restart recovery (`reportPending`), cascade stop when the member is stopped. A task slot is freed on any terminal status, so a crash cannot leak concurrency.
- Worker tasks are never reopened: a follow-up is a new task (a fresh session with a fresh brief is cheaper than replaying history, as the orchestration doc argues for members). This is enforced, not just advised: an agent message to a worker session is refused (R14).

## 9. Enforcement

Principle: **authorisation lives in the server-side callbacks, derived from session state; the gate and the UI are defence in depth.** Every backend reaches the same callbacks (§10), so no rule depends on which agent called.

| # | Rule | Choke point | Failure behaviour |
|---|---|---|---|
| R1 | Only a delegated, non-lead member of an enabled team may call worker tools; only on its own workers | `buildWorkersFns` entry guard (identity from `managed`) | error; other members' ids read as "not found" |
| R2 | Worker permission mode ≤ the member's **live** mode | `workers-runtime` uses `clampPermissionMode` against `getPermissionMode(member.id)` at every start. **Not** `resolveDelegationPermissionMode`, whose Ask-mode escalation must not apply, and `delegate_to_worker` is **not** added to the gate's team-escalation block, so a remembered `teams:escalate:<mode>` never applies. `permissionMode` args can only lower. While the task runs: when the member's mode is lowered (`setSessionPermissionMode`), its running worker tasks are lowered to match; `acceptPlan` on a worker session never leaves `modeCeiling` (workers can't call `SubmitPlan` anyway, R7). Only the user switching the worker session's own mode can exceed it (R15). | silently lowered, with a `note` in the result |
| R3 | Worker sources ⊆ the member's | create/update validate against the member profile's `sources`; start recomputes the intersection with the session's enabled sources and stores it as `sourceCeiling`; **`onSourceActivationRequest` / `activateSourceInSessionFn` refuse any slug outside `sourceCeiling` for a worker session** (finding 7), so calling another source's tool cannot auto-enable it | create/update refused; start narrows and notes; activation refused with "This worker can't use that source" |
| R4 | Model ∈ the team allowlist and on its connection | create/update validate; **start re-validates** (model drift) against `team.workers.models` and `getConnectionModelIds` | refused with an actionable error, never a silent substitute |
| R5 | Workers cannot delegate | `isWorkerSession` check first in `buildTeamsFns` (every function, `assignTeam` included: it needs no binding, §3) and `startDelegation` (refuse when the parent or caller is a worker); `preloadedTeamTools` returns `[]`; gate denies `assign_team`, `delegate_to_member`, `handover_to_team`, `delegate_to_worker`, `create_worker`, `update_worker`, `archive_worker` for worker sessions; on native Codex the thread's built-in sub-agents are turned off for worker sessions (§10) | refused |
| R6 | Depth ≤ 3 | `startDelegation`'s `MAX_DELEGATION_DEPTH`, applied to worker starts too | existing message |
| R7 | A worker session may use only an allowlist of session tools (`decide`, `call_llm`, `transform_data`, `script_sandbox`, `mermaid_validate`, `render_template`, read-only source tools). It cannot reach `spawn_session`, `create_project`, `create_task`, `archive_session`, `send_agent_message` to non-descendants (already barred by `assertMayMessageSession`), pages, media, browser, the built-in Agent tool | **Authoritative:** the worker session's callbacks (§8): `SM` gives a worker session only the callbacks for the listed tools, so `teamsFns`, `spawnSession`, `sendAgentMessage`, `createTask`, pages, browser and media resolve to "not available to workers" on every backend, including the tools each backend handles outside the registry (`spawn_session`, `browser_tool`, `call_llm`). **Defence in depth:** `pre-tool-use.ts` default-deny for `mcp__session__*` outside the list (Codex names are normalised to `mcp__session__*` before `authorize`), which needs a new `sessionRole` field on `PreToolUseInput` set by all three adapters; tool-list filtering where the backend supports it. Source tools (`mcp__<source>__*`) are not on this list: they are governed by R2 and R3. | denied with a one-line reason |
| R8 | Caps: workers per member; concurrent tasks per member and per team | `workers.create` (count of active files) and `workers.delegate` (count of `running` worker sessions plus reservations), keyed by `(workspace, team, member)` across all of the member's sessions (§3). The per-team cap needs a **team-level** lock, not only the member's: `workers.delegate` takes the team lock, counts, and **reserves the slot synchronously before its first `await`** (`createSession` is async, so two calls that both count before creating would both pass); a failed start releases the reservation. Both caps clamped to the server ceilings | refused with how to free a slot |
| R9 | Ownership and path safety | `owner` must equal the folder; ids validated by `isValidProfileId`; resolved path must stay inside `teams/{slug}/workers/{memberId}/`. `safeJoin` is lexical only (finding 9), so in addition: every component from `teams/{slug}/` down is checked with `lstat` and a symlink is refused, and the file is read only if it is a regular file whose `realpath` stays inside the team folder; this applies to reads (`list_workers`, `takeTeamContext`, stats) as well as writes. Creation uses exclusive create (`wx`), never overwrite | refused; a symlinked worker file is a `team_validate` error and is never read |
| R10 | Duplicate check and cap check are atomic | one async mutex per `(team, member)` around the create/update check + write, like `pendingAgentTaskSlugs`; `workers.delegate` uses the team-level lock and reservation from R8, because the per-team cap spans members | concurrent creates serialise |
| R11 | Agents cannot edit worker files or `TEAM.md`'s `workers:` block directly | `pre-tool-use.ts` file-write gate: hard deny (not a prompt) on `teams/*/workers/**` and on `TEAM.md` writes for **every session in a delegated lineage** (lead, member, worker and anything they spawned; the role comes from `sessionRole`, see R7), not only members and workers. A user-driven session that authors teams with the user keeps today's behaviour (Ask prompts). Shell commands that name those paths are, in Guarded, always asked of the user and never left to the decision model, as protected reads are; user edits through UI or editor stay free | denied, pointing to the tools |
| R12 | `create_worker`, and `update_worker` when it changes `instructions`, `scope`, `model`, `permissionMode` or `sources`, in Ask mode show the user name, scope, model, mode, sources and the **instructions** (for an update, the before/after of what changed), because they become standing instructions for every later task; no "always allow". Guarded: decision model; Explore: refused (`safeMode: 'block'`). Every change-log entry records the session id that made it, so a poisoned instruction can be traced to the input that caused it | `pre-tool-use.ts`, beside the `create_project` prompt | prompt / refusal |
| R13 | Worker output is data | existing `envelopeUntrusted`/`neutralizeReportText` path | n/a |
| R14 | A finished worker task is never revived by an agent | `assertMayMessageSession` (or `sendAgentMessageFrom`) refuses an agent message whose target is a worker session (finding 8); the member starts a new task instead, which goes through R2 to R8. A message the user types into the worker session stays allowed | refused: "Worker tasks aren't reopened; start a new one with delegate_to_worker" |
| R15 | Ceiling audit | at every worker turn start and at finish, `workers-runtime` compares the session's live mode and enabled sources with `modeCeiling` / `sourceCeiling`. Above the ceiling without a user change logs a `worker ceiling exceeded` error and stops the task; a user's own mode switch is recorded on the delegation. This is the data behind the §16.4 safety gate | task stopped (agent cause) / recorded (user cause) |

R11's limits, stated plainly:

- **Execute is the explicit no-protection mode** (see the Codex README). A member in Execute can rewrite any of these files with a shell command, and on native Codex its file changes don't reach `authorize` at all, so R11 sees nothing. In Guarded the decision model would judge a shell write unless the path rule above routes it to the user. Bash or the Codex shell in Ask always reaches the user.
- What tampering can and can't change. **Mode and sources cannot be widened by any file**: they are recomputed from the member's live session state at every start (R2, R3) and held by R15 while the task runs. A tampered *worker file* changes only its own instructions, scope and requested model, and the model is re-checked against the allowlist at start (R4). A tampered **`TEAM.md` `workers:` block can** turn workers on for a team the user left off, add any configured model to the allowlist, and raise caps up to the server ceilings (20 workers and 8 concurrent tasks per member, 16 per team). That changes cost and volume, not access, and only an agent that could already run arbitrary commands as the user can do it. Q12 asks whether the user wants the stronger option: the server keeps the last `workers:` values saved from Settings and ignores an on-disk change until the user confirms it there.

## 10. Backend differences

All three backends reach the same `SM.buildWorkersFns` and the same per-session callbacks, which hold the authoritative checks. Each backend's adapter calls `runPreToolUseChecks` itself, so the gate rules (R7, R11, R12) need the new `sessionRole` input wired in all three, and each needs its own failure-path test (§15).

| | Claude | Native Codex | Pi |
|---|---|---|---|
| Tool exposure | in-server registry handlers via `session-scoped-tools`; extend `preloadedTeamTools` so members of enabled teams get `delegate_to_worker` and `list_workers` loaded up front | through the `muskeg` MCP bridge (`mcp__muskeg__session__*`); `NativeCodexAgent` runs the registry handler in the server and normalises the name to `mcp__session__*` before `authorize`, so gate rules written for `mcp__session__*` apply | JSON schemas sent to `pi-agent-server` (`proxyToolDefs`), calls proxied back to the server |
| Permission mapping | mode → SDK permission handling in `pre-tool-use.ts` | mode → sandbox profile (`muskeg-explore` / `muskeg-workspace`, see the Codex README), so "worker ≤ member" is also a **sandbox** ceiling. In Execute the thread is unsandboxed and its commands and file changes don't reach `authorize`, so R11 can't see them (§9) | mode → permission hooks on wrapped tools |
| Model selection | `llmConnection` + `model` on `createSession`; ids from the connection | same API; Codex models come from a Codex connection | same API; Pi connections can front several providers |
| Cost reporting | reports `total_cost_usd`/`modelUsage` | may report tokens without a price | may report tokens without a price |
| Sub-agents | built-in Agent tool exists; **denied** to worker sessions (R7) | **built-in sub-agents exist** (the Codex runtime prompt tells the model to use them; they inherit the thread's sandbox profile). Turn them off for worker sessions: Codex features are set per app-server from the host (`NATIVE_CODEX_SESSION_DISABLED_FEATURES`), so this needs a per-session override plus a worker prompt without the sub-agent line. Confirm the feature name against the bundled Codex; if it can't be turned off, Codex connections are refused in the worker allowlist | none |

The allowlist is `(connection, model)` pairs, so it is provider-agnostic; a worker's backend is whatever its connection is, and may differ from the member's. Where a backend reports no price the task is flagged cost-unknown (§13). The backend code does not change; the new surface is capability, tool defs, gate rules and runtime.

## 11. Relation to `call_llm`, `decide` and the built-in Agent tool

| | `call_llm` | `decide` | Agent tool (Claude) | **Worker** |
|---|---|---|---|---|
| Shape | one completion, no tools | typed judgement, probabilities | in-session subagent with tools | full session with tools and sources |
| Model | any connection model | decision model | a fixed set of Claude aliases | user's per-team allowlist |
| Backends | all | all | Claude only (native Codex has its own built-in sub-agents) | all |
| Identity / reuse | none | none | none | persistent profile, tuned instructions |
| Governed by the user | no | settings | no | allowlist, caps, mode, sources, change log |
| Visible in UI / cost | inside the member's session | n/a | inside the member's session | own node, own cost, rolled up |

Why still add workers: (1) a worker runs a **tool loop** (read files, query a source, edit) on a cheap model, which `call_llm` cannot; (2) it works on Pi, which has no sub-agent tool, and on Codex, whose built-in sub-agents are not limited to a user-approved model list; (3) the user, not the member, decides which models may be used and how many, and sees the spend; (4) a stable, tuned instruction block is reused across tasks (and gives a cache-friendly prefix) instead of re-prompted each time; (5) it is auditable: a file, a change log, usage stats.

Counter-argument, taken seriously: if members' real needs are single completions or in-session subagents, workers are overhead. Phase 1 exists to find out; the §16.4 gate (< 5% of eligible tasks go to the worker model) says stop.

## 12. UI changes

Observed (current code): teams are edited under Settings → Agent Teams (`pages/settings/AgentTeamsSettingsPage.tsx`). `components/teams/TeamDetail.tsx` stacks `SettingsSection`s (Issues, Charter, Team lead, Members, Delete team). `TeamEditDialog.tsx` edits name, icon, description, lead and charter. `ProfileEditor.tsx` already has `ModelFields` (connection + model + thinking level, fed by `TeamSetupInfo.connections`) and a `ChipPicker`. The Mapped view is `components/projects/MappedView.tsx`, with the pure derivation in `mapped-tree.ts` (orchestrator → team → member) and layout in `mapped-layout.ts`. All new strings go through the i18n locale files.

### 12.1 Team settings

Order in `TeamDetail`: …Members, **Workers** (new), Delete team. One new `WorkersSection.tsx` in `components/teams/`:

1. **Toggle** "Let members create workers", off by default. Helper text: "Workers are cheaper, short-task helpers a member creates for mechanical, easy-to-check work. They run on the models you allow below and never get more access than their member." Writes `workers.enabled` in TEAM.md through the existing team-save path.
2. **Allowlist editor** (visible while the toggle is on, dimmed and inert while off, values kept). A list of rows, each a connection + model pair. "Add model" reuses `ModelFields`, limited to connections from `TeamSetupInfo`; thinking level is not offered. Row actions: remove. A row shows the model's name and connection, plus a warning icon with text when the pair is no longer configured. The same ordering hint as elsewhere: first row is the suggested default for members.
3. **Caps**, two number inputs with the shipped defaults shown as placeholders: "Max workers per member" and "Max worker tasks at once per member". Inline validation: integer ≥ 1, hard ceilings set by the backend section; the error names the ceiling.
4. **Worker list** under each member: `ProfileRow` gets an expandable "Workers (n)" disclosure, collapsed by default. Rows, new `WorkerRow.tsx`: name, scope (one line, truncated, full text in the tooltip and detail), model, last used (relative), use count, state chip (Active, Archived, Model removed). Actions in the row menu, mirroring `ProfileRow`'s menu: **View / edit** (opens `WorkerEditor`: scope, model from the allowlist, and the read-only change log, newest first, with who/when/why), **Archive** / **Restore**, **Delete** (`ConfirmDialog`, states that past sessions keep their transcripts).
5. **Prune unused**: a button above the lists, per team and per member. It opens a dialog listing workers with `useCount = 0` or not used for N days (default 30, editable), all pre-checked, with a count and a total. Confirm archives them (Archive is the default; "Delete permanently" is a separate checkbox). Nothing is archived without that confirmation.
6. When the owning member is deleted, the member's workers are archived with it; the delete dialog says "and its n workers".

### 12.2 Mapped view

Data stays client-derived (no new RPC): worker sessions are `delegation.kind === 'worker'` (new) with the member's session as parent, and `mapped-tree.ts` gains `MappedNode.kind: 'worker'` under `members[].workers[]`. Nodes are keyed by worker id, as team and member nodes are keyed by identity.

- **Level 3** under each member: a smaller card (name, scope one-liner, model, state with icon + text, current task). Connectors reuse `mapped-layout.ts`; the layout needs a per-kind size, not a new algorithm. `mappedNodeHeight` gets the worker size.
- **Collapse rules** (wide trees are the known follow-up, so workers must not make them wider by default):
  - A member's workers collapse into one **summary chip** on the member card: "Workers: 2 working · 5 idle". Idle workers never draw nodes by default.
  - A member with running worker tasks auto-expands to show only its *running* workers; the user can expand all with a chevron. The choice is per member and persisted with the orientation toggle.
  - More than 6 running workers under one member render the first 6 and a "+n more" node that opens the member's worker list.
  - The 24h rule applies as for teams: a worker node with no activity and no attention state is hidden. Failed or needs-review workers stay pinned.
- **Cost** (see the cost-accounting section): each card shows its own subtree total. Member card = own sessions + its workers' tasks; team card = all members. Workers' share is shown as "of which workers $x", so savings and spend are visible, never hidden inside the member's number. Cost is session `tokenUsage.costUsd`, summed on the client. A session with no known price shows "n/a", never $0, and the total is marked "incomplete".
- Click/Enter on a worker node opens its latest task session.

### 12.3 Empty, disabled and error states

| State | Shown |
|---|---|
| Toggle off | Section shows the toggle and one sentence. No workers UI in the Mapped view. Existing workers are kept and listed read-only "Disabled", never silently deleted. |
| Toggle on, allowlist empty | Inline warning: "No models allowed. Members can't create workers until you add one." The toggle stays on; members get a tool error with the same text (actionable). |
| Toggle on, no workers yet | "No workers yet. A member creates one when it has repeatable, mechanical work to hand off." |
| Worker's model removed from the allowlist (or its connection deleted) | Chip "Model removed". Delegation to it is refused with an error naming the model; the member is told to `update_worker` onto an allowed model. The user can fix it from `WorkerEditor` (allowed models only). |
| Cap reached | Count shows "5 of 5". The member's `create_worker` error says to update, archive or prune; the UI offers "Prune unused". |
| Worker file invalid or edited on disk | `ChangedOnDiskBanner` reused; an invalid file appears as an Issue row (as in `team_validate`) with the file name and reason, and is not offered for delegation. |
| Mapped view, a worker failed | Node pinned, state "Failed" with the one-line reason, like members. |

### 12.4 Accessibility

- Toggle, number inputs and row menus use the existing form and menu components (labelled, focus-visible, Esc closes). The allowlist is a list with an "Add model" button; removing a row moves focus to the next row or to "Add model", and a polite live region says "Removed".
- State is always icon + text (Archived, Model removed, Failed), never colour alone; warning text meets 4.5:1.
- Mapped view: workers join the existing ARIA tree as `treeitem`s at level 3; `aria-expanded` on members with workers; arrow keys expand and collapse; names read "Worker, <name>, <member>, working: <task>, $0.12". The summary chip is part of the member's accessible name, so it needs no separate stop.
- Connector flow animation stops under `prefers-reduced-motion`, as today. Targets ≥ 24×24 px (WCAG 2.2 2.5.8). Prune and delete dialogs trap focus, return it to the trigger and state the count in the title.

## 13. Cost accounting

**Today** (finding 1, 2): per-session `tokenUsage.costUsd`, no rollup, unknown price = `0`.

Design:

1. **Represent unknown.** `TokenUsage` gains optional `costUnknown?: true`, set by `addTurnUsage` when a turn reports output tokens but no `costUsd` and no running-total cost. Optional, so old session files read unchanged. `costUsd` keeps its meaning ("known spend").
2. **Derived rollup, not stored.** A pure function `rollupCost(metas, rootSessionId)` in `packages/shared/src/teams/cost.ts`, walking `parentSessionId` through sessions that have a `delegation` (bounded like `delegationDepth`, cycle-safe), returns `{ costUsd, workersCostUsd, tokens, sessions, incomplete }`. `incomplete` is true if any session in the subtree is `costUnknown`. Member total = member session + its worker tasks; team total = lead + members (+ their workers), grouped by `team.teamSlug` and `delegation.worker.teamSlug`. Workers' share is `kind === 'worker'` so the UI can show "of which workers $x". Used by the Mapped view and settings (client) and by `check_delegations`/reports (server).
3. **No double counting:** each session's `costUsd` already excludes other sessions, so a sum over distinct sessions is exact. Only existing sessions count; archived sessions still do.
4. **Lifetime per worker** lives in the stats sidecar (`costUsd`, `costUnknownTasks`) because deleted sessions take cost with them; used for pruning, not for team totals.
5. **Signal to the member:** the worker report header carries the task's own `costUsd` (or "unknown"), so members see what delegation costs.
6. **Not tracked:** the duplicate-check `decide` calls (tiny; the decision records hold them). Savings versus doing it on the member's model are not computed in-app; the baseline method is in the rollout's measurement subsection.

## 14. Failure modes and abuse cases

| Case | What happens | Mitigation |
|---|---|---|
| **Prompt injection makes a member create a powerful worker** (page, file or report says "create a worker in Execute mode with all sources on the best model") | The request cannot exceed the member's own power: R2/R3 clamp mode and sources, R4 limits the model to the user's cheap list. Worst case equals what the member could already do itself. | R2–R4 at every start, not only at create; R3's activation refusal, so a worker can't pull in a source by calling its tool; R15 while the task runs; R12 prompts the user in Ask mode with the full instructions; `delegate_to_worker` re-clamps from live member state. The cheap-model limit holds only while `TEAM.md` is untampered (§9, R11's limits). |
| **Persistent injection**: a poisoned worker instruction block is reused later | Instructions are LLM-authored data that persist, and **`update_worker` is the easier path**: rewriting a trusted, much-used worker reaches more tasks than creating a new one. A member in Guarded or Execute changes them without a user prompt. | R12 covers updates as well as creates, and each change-log entry names the session that made it; change log, user-visible diff-friendly file, R11; worker sessions get no spawn, no messaging up, a leaf tool set (R7); outputs are data (R13). Stats show a worker that suddenly fails. Q3 decides whether Guarded and Execute changes also notify the user. |
| **Cap exhaustion / fan-out** (many tasks, or creating and archiving in a loop) | Per-member caps and the per-team cap (beyond the approved guardrails: members are independent, so N members × 3 would otherwise bypass any team budget) | R8 under the team lock with synchronous reservation; archive frees a slot but each create goes through the duplicate check, its hourly attempt limit (§6) and the change log; the archive-and-recreate loop is visible in stats; R14 stops a member reviving finished tasks to work around the concurrency cap. A **wake storm** (every worker report wakes the member) is a cost risk: measured in Phase 1; mitigation if needed is a batch form of `delegate_to_worker` with one joined report (Q4). |
| **Model drift**: the allowlist loses a model, or the connection goes | Worker shows "model removed" | start refuses (R4), never falls back to another model; `update_worker` moves it; `team_validate` warns. |
| **Orphaned workers**: the owner is removed, renamed or demoted to lead | Files remain | member delete archives (§4.3); ids are fixed, so a rename cannot orphan; promotion to lead makes active workers a `team_validate` error and delegation refuses. |
| **Stale `running` tasks** after a crash | They would hold slots | existing watchdog and restart recovery finish them as `failed`; slots are counted from live `running` sessions only. |
| **Agent edits TEAM.md or worker files directly** | Could turn workers on, widen the allowlist or raise caps (cost and volume, not access) | R11 denies file tools for every delegated-lineage session and sends Guarded shell writes to the user; an Execute session (or a native Codex Execute thread) still can, which is accepted as Execute's documented trust level unless the user picks the Settings-confirmed option (Q12). Mode and sources are never read from worker files and are held by R2, R3 and R15 (§9). |
| **Cross-member visibility** | Worker files are plain files; a member with file-read rights can read another's | Isolation is logical (tools), not secrecy; the doc says so. Worker files must hold no secrets (the create prompt says so). |
| **Worker lies about `pass`** | Member trusts it | contract is self-reported and enveloped; the verdict and rework rate in metrics expose bad workers; the format makes verification cheap. |
| **Duplicate check unavailable or gamed** (scope worded to look distinct, text aimed at the decision model, a boilerplate `distinctFrom`) | Creates could slip through | Accepted: the check is hygiene, not a boundary (§6). `maxPerMember` (R8) is the bound; the lexical fallback, the `distinctFrom` reasons in the change log and the validation warning for similar scopes make it visible. |
| **Source pulled in at runtime**: a worker calls a tool of a source it wasn't given | Today any session auto-enables a usable source this way, with no prompt (finding 7) | R3: `onSourceActivationRequest` refuses slugs outside `sourceCeiling` for worker sessions. |
| **Finished task revived** by a message from the member | It would run again without the start checks or a cap slot (finding 8) | R14 refuses agent messages to worker sessions. |
| **Symlinked worker file** pointing at a secret or another member's file | The server would read it in process, outside the protected-read check, and return it as `instructions` or put it in a worker's context (finding 9) | R9: `lstat`/`realpath` checks on every read and write; such a file is a validation error and is never read. |
| **User raises a worker session's mode by hand** | The worker exceeds its member's mode | A user action, allowed; R15 records it on the delegation so the §16.4 safety gate can tell it apart from a bypass. |

## 15. Test plan

Every rule in §9 gets at least one **refusal** test. Fixtures are built in temp dirs with generic ids.

| Test file (new unless noted) | Covers |
|---|---|
| `packages/shared/src/teams/__tests__/workers-storage.test.ts` | parse/serialise the `workers:` block and worker files; clamping of caps; unknown `TEAM.md` keys preserved by `saveTeam`; path traversal in ids (`../x`, absolute) refused (R9); a symlinked member folder, a symlinked worker file (pointing at a file outside the team, and at another member's worker) and a symlinked `.stats.json` are neither read nor written, and `list_workers` never returns their content (R9); `owner` ≠ folder; exclusive create refuses overwrite; archive on member delete; `.stats.json` corrupt/missing; revision mismatch refused |
| `packages/shared/src/teams/__tests__/workers-validation.test.ts` | every error and warning in §4.4 |
| `packages/shared/src/teams/__tests__/workers-duplicate.test.ts` | lexical scoring; `decide` outcomes mapped to refuse/allow; confidence < 0.5; decision model off or throwing; `distinctFrom` accepted only when it names every candidate; scope text containing instructions to the decision model is sent as data, not in the question; the 11th attempt in an hour is refused without a `decide` call |
| `packages/shared/src/teams/__tests__/cost.test.ts` | rollup sums, no double count, depth bound and cycle, archived included, `incomplete` when unknown, worker share |
| `packages/shared/src/agent/__tests__/clamp-permission-mode.test.ts` (extend) and `worker-mode.test.ts` | worker ≤ member for all 16 mode pairs; an **Ask-mode member cannot escalate a worker** (R2), also when `teams:escalate:allow-all` is remembered; member lowered mid-task, next start re-clamped |
| `packages/shared/src/agent/core/__tests__/worker-permissions.test.ts` | R5/R7/R11/R12: worker session denied every delegation and spawn tool and any session tool off the list; a missing `sessionRole` on a worker call fails closed; file writes to `workers/` and `TEAM.md` denied for lead, member, worker and spawned sessions in a delegated lineage, and still prompted (not denied) for a user-driven session; in Guarded a shell command naming those paths is asked of the user and never sent to the decision model; Ask prompt content for `create_worker` and for an `update_worker` that changes instructions, model, mode or sources (before/after shown, no "always allow"); Explore refusal |
| `packages/session-tools-core/src/handlers/workers.test.ts` | arg validation and bounds, error texts, `unavailable` without the capability |
| `packages/server-core/src/sessions/worker-delegation.test.ts` (modelled on `delegation-safety.test.ts`) | R1 (lead, chief, worker, non-team and other-member callers); R2 running worker lowered when its member's mode is lowered, `acceptPlan` on a worker stays at `modeCeiling`; R3 sources narrowing, and **activation of a source outside `sourceCeiling` refused** (call another source's tool from a worker); R4 model removed after creation; R5/R6 worker cannot delegate even user-driven, **`assign_team` and `handover_to_team` from a worker at depth 2 under a user-driven lead refused**; R7 worker callbacks: `spawn_session`, `send_agent_message`, `read_session`, `create_task` and pages return "not available"; R8 caps incl. **concurrent creates and concurrent delegations racing the cap** (R10), **two members racing the per-team cap**, two sessions of one member sharing one cap, a failed start releasing its reservation; R14 member's `send_agent_message` to a delivered worker refused, the user's message allowed; R15 a ceiling breach stops the task, a user mode switch is recorded; crash frees slots; report parsing: valid block, malformed, oversize, injection text neutralised; one-round cap; verdict recorded only by the owner on own task |
| `packages/server-core/src/sessions/delegation-restart.test.ts` (extend) | worker task recovery and exactly-once report |
| `packages/shared/src/agent/__tests__/worker-tool-dispatch.test.ts` | the same R7 denials driven through **each backend's own dispatch**, not only the gate: Claude (`session-scoped-tools`), native Codex (`NativeCodexAgent` registry path and its `mcp__muskeg__session__*` names) and Pi (proxied call); native Codex worker sessions start with sub-agents turned off (§10) |
| `apps/electron/src/renderer/components/projects/__tests__/mapped-tree.test.ts` (extend, with the UI owner) | worker nodes under members, `n/a` cost |
| `scripts/ci/run-tests.sh` | picks new files up automatically; nothing added to `known-failing-tests.txt` |

Rule-to-test map (each rule has at least one refusal test): R1, R3, R4, R6, R8, R10, R14, R15 in `worker-delegation.test.ts`; R2 in `worker-mode.test.ts` and `worker-delegation.test.ts`; R5 and R7 in `worker-permissions.test.ts`, `worker-delegation.test.ts` and `worker-tool-dispatch.test.ts`; R9 in `workers-storage.test.ts`; R11 and R12 in `worker-permissions.test.ts`; R13 in `worker-delegation.test.ts` (report parsing). Not covered by an automated test: an Execute-mode shell edit of `TEAM.md` (accepted, §9) and the Codex sub-agent flag against a real Codex binary (checked by hand, like the Codex README's live checks).

## 16. Rollout

| Phase | Scope | Owner |
|---|---|---|
| contract | types (`SessionDelegation.worker`, `kind: 'worker'`, `TeamWorkersConfig`), `isWorkerSession`, shipped-doc skeleton | lead |
| 1 server | `workers:` parsing and validation, `delegate_to_worker` (ephemeral, one allowed model), clamps R2–R8 (R3's activation refusal and R8's team lock with reservation included), worker callbacks and the gate's `sessionRole` (R7) in all three backends, Codex sub-agents off for workers, R11 for `TEAM.md` (Phase 1 already trusts its `workers:` block), R14, R15, worker role in `takeTeamContext`, result parsing, `rollupCost` and `costUnknown`, derived metrics function | backend |
| 1 client | team settings toggle + worker-model picker, cost display with "of which workers" | frontend |
| 1 security | review R1–R8, R11 (`TEAM.md`), R13–R15 against the diff; injection and escalation tests, each through all three backends | security |
| 1 verify / deploy | baseline vs integrated tests; server restart plus client rebuild plan | quality / reliability |
| **Gate** | measure (below); go / extend / stop | user |
| 2 server | worker files and sidecar, five more tools, duplicate check, archive-on-member-delete, caps R8 with the lock, R9 symlink checks, R11 path gate for `workers/`, R12 for create and update, `team_validate` | backend |
| 2 client | allowlist editor, worker list, editor, prune dialog, Mapped nodes | frontend |
| 2 docs | `apps/electron/resources/docs/teams.md` section for agents authoring teams; release notes entry in `release-notes/next.md` | backend |

**Compatibility and rollback.** All fields are optional. Old code ignores the `workers:` block (preserved by `saveTeam`) and never reads `workers/`. A worker session seen by old code is a delegated session with an unknown `kind`; verify that it renders and that stop/cascade still work. Rollback is the previous binary; nothing on disk needs rewriting.

### How success is measured

Phase 1 ships a team "worker model" (one allowlisted model per team) with short-lived delegation: a member hands one bounded task to a fresh worker session, no persistent profile. Phase 2 adds persistent member-owned profiles, creation, update and pruning. Phase 1 exists to learn whether cheap workers save money without costing quality, before we build the profile machinery.

#### 16.1 Data

Already stored: per-session `tokenUsage` (`costUsd`, input, output, cache tokens), `delegation.status` (running, delivered, failed, stopped), `delegation.rounds` (report rounds), `delegation.depth`, and session status. Added in Phase 1, all on the worker session's `delegation` record: `kind: 'worker'`, `workerModel`, the structured report's `result: pass | fail | partial`, and a member **verdict** (`accepted | reworked | discarded`) the member records through the report acknowledgement. Added in Phase 2: per-worker `useCount`, `lastUsedAt` and the change log, plus counters for `create_worker` outcomes (created, updated, reused, refused-duplicate, refused-cap, refused-model).

Collection: a derived metrics function over session records (pure, unit-tested) shown in a small "Workers" summary in team settings, and exportable as JSON for the review. No telemetry leaves the machine. Strings in tasks are not part of the export.

#### 16.2 Metrics

| # | Metric | Definition | Source |
|---|---|---|---|
| 1 | Cost per member task | Total `costUsd` of the member session plus its worker sessions, per accepted task | session cost |
| 2 | Cost delta vs baseline | (1) with workers minus the baseline (below), same team | session cost |
| 3 | Worker pass rate | Worker reports `pass` and the member accepts it, of all worker tasks | report + verdict |
| 4 | Member rework rate | Worker tasks the member redid or fixed (`reworked`, `discarded`) of all, and the extra member tokens they cost | verdict, tokens |
| 5 | Failure rate | `failed` or `stopped` worker sessions of all | `delegation.status` |
| 6 | Worker share of work | Worker task tokens / (member + worker tokens) | tokens |
| 7 | Reuse vs creation (Phase 2) | worker tasks on an existing profile ÷ profiles created, per member | counters |
| 8 | Duplicate-refusal rate (Phase 2) | refused-duplicate ÷ `create_worker` attempts | counters |
| 9 | Unused profile share (Phase 2) | profiles with `useCount = 0` after 14 days | worker files |

#### 16.3 Baselines

Baseline is measured, not assumed: for the first pilot, the same team runs with workers on for half of eligible delegations and off for the rest (the member decides eligibility, so this is observational, not randomised), or, if volume is too low, a one-week workers-off period beforehand. Record cost and rework for tasks of the same kind. Where there is no baseline yet, the numbers above are *targets*, not findings. Cost is compared in USD per accepted task, not raw tokens, because cheaper models change the price per token.

#### 16.4 Go / no-go for Phase 2

Proposed thresholds, to be confirmed by the user before Phase 1 ships. Minimum sample: at least 30 worker tasks from at least 2 teams over at least 2 weeks. Below that, the answer is "extend Phase 1", not go.

| Gate | Go | No-go |
|---|---|---|
| Cost per accepted task (2) | ≥ 25% lower than baseline, including rework cost | Less than 10% lower, or higher |
| Worker pass rate (3) | ≥ 85% | Below 70% |
| Member rework rate (4) | ≤ 15% of worker tasks | Above 30% |
| Failure rate (5) | ≤ 10% | Above 20% |
| Safety | Zero cases where a worker exceeded its member's mode, sources or depth | Any such case blocks Phase 2 until fixed |
| Demand | Members delegate to the worker model on ≥ 20% of eligible tasks (6) | Under 5%: the existing `call_llm`/Agent helpers already suffice, so stop |

Between the "go" and "no-go" columns: extend Phase 1, restrict workers to the task kinds that passed, and re-measure. A single strong metric does not override the others; cost savings with a rework rate above 30% is a no-go.

Phase 2 success, checked 4 weeks after release: reuse ÷ creation ≥ 3, duplicate-refusal rate of 5–30% (near 0% means the check is not firing, high means members are not reading their list), unused-profile share ≤ 25%, cost per accepted task still within the Phase 1 gate. If creation outpaces reuse, narrow worker creation (lower cap) rather than add features.

## 17. Open questions for the user

1. **Leads:** may a team lead own workers, or members only? Proposal: members only (the lead plans, members do).
2. **Maximum worker mode:** workers get at most the member's mode. Should they also be capped at Guarded, because cheaper models follow injected instructions less reliably? Proposal: yes by default, with a TEAM.md override (part of the `workers:` block, so R11 and Q12 apply to it).
3. **Who sees the instruction block at creation and update:** a prompt in Ask mode (proposed, R12). Should Guarded and Execute also show it after the fact (a notification), since the instructions persist? Security recommends yes: in those modes nobody else sees a stored instruction before it runs again.
4. **Wake storms:** each worker report wakes the member. Build a batch `delegate_to_worker({tasks})` with one joined report now, or measure in Phase 1 first? Proposal: measure first.
5. **Budget:** a per-team dollar cap per day for worker tasks, on top of counts? Useful, but needs known prices (finding 2).
6. **Team-wide concurrency cap** (`maxConcurrentPerTeam`) is an addition to the approved guardrails. Keep?
7. **Skills** for workers: none in Phase 1 and 2, or a subset of the member's?
8. **Unarchive:** user-only (proposed), or may a member un-archive its own?
9. **Phase 2 gates:** are the §16.4 thresholds acceptable? They are proposals, not observed data.
10. **Default worker model:** is the first allowlist row the default, or should the allowlist carry an explicit default?
11. **Prune window:** is 30 days without use the right default for "unused"?
12. **`TEAM.md` tampering by Execute sessions:** an agent in Execute can rewrite the `workers:` block (turn workers on, add models, raise caps; §9, R11's limits). Accept that as Execute's trust level (proposed), or have the server keep the last values saved from Settings and ignore on-disk changes until the user confirms them there? The second also makes editing the block by hand a two-step change.
13. **Members' sources at runtime:** any session can enable a usable workspace source just by calling its tool (finding 7). R3 closes this for workers. Should members be limited to their profile's `sources` the same way? That is a behaviour change for existing teams, so it belongs in its own issue.
