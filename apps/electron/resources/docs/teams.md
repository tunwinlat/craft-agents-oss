# Agent Teams Guide

This guide explains how to create and edit **Agent Teams** in Muskeg Hub. Read it before creating or changing a team.

## What Is a Team?

A team is a group of agent **profiles** stored in the workspace: one **lead** plus several **members**. Each profile has its own role, instructions, model, and (optionally) sources and skills. A session bound to the lead runs the team: it plans the work, delegates tasks to members, reviews their results, and reports back. Members are specialists that do one kind of work well.

Teams are plain Markdown files. The app picks up changes on disk automatically — no restart needed.

## File Layout

Teams live in the workspace root (the folder that also contains `sources/` and `skills/`, e.g. `~/.craft-agent/workspaces/{workspaceId}/`):

```
{workspaceRoot}/teams/{teamSlug}/
├── TEAM.md                  # Team definition + charter
└── profiles/
    ├── {leadId}.md          # The lead profile
    ├── {memberId}.md        # One file per member
    └── ...
```

**Naming rules** (enforced — anything else is rejected or ignored):
- `teamSlug` and every profile id (the file name without `.md`) use only lowercase letters, digits and hyphens: `[a-z0-9-]`, starting with a letter or digit, max 64 chars. Example: `cyber-security`, `security-lead`, `pen-tester`.
- Profile ids must be unique within a team.

### TEAM.md

```markdown
---
name: Cyber Security
description: Offensive and defensive security assessments
icon: 🛡️
lead: security-lead
---

## Mission
...team charter: mission, how the team works, hand-off norms...
```

| Field | Required | Meaning |
|-------|----------|---------|
| `name` | yes | Display name of the team |
| `description` | yes | One line describing what the team does (used when choosing a team for a task) |
| `icon` | no | A single emoji |
| `lead` | yes | Profile id of the lead; `profiles/{lead}.md` must exist |
| `workers` | no | Optional block that lets members create cheaper worker helpers. Off when absent. Set it in Settings; see [Workers](#workers) |

The **body** is the team charter: the team's mission, how work flows between members, hand-off and review norms, and quality bar. Every profile in the team works under this charter.

### profiles/{profileId}.md

```markdown
---
name: Security Lead
role: Team lead — plans assessments and assigns work
description: Scopes security engagements, delegates to specialists, and signs off on findings
icon: 🧭
llmConnection: claude-max
model: claude-opus-5-5
thinkingLevel: high
sources:
  - github
  - linear
skills:
  - threat-model
---

...the profile's instructions...
```

| Field | Required | Meaning |
|-------|----------|---------|
| `name` | yes | Display name |
| `role` | yes | Short role title + what the profile does |
| `description` | recommended | One line on the profile's expertise (shown on cards and used by the lead to pick who gets a task) |
| `icon` | no | A single emoji |
| `llmConnection` | no | Slug of an **existing** LLM connection. Omit to use the workspace default connection |
| `model` | no | Model id **on that connection** (or on the default connection when `llmConnection` is omitted) |
| `thinkingLevel` | no | One of `off`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` |
| `sources` | no | List of workspace source slugs this profile should have enabled. Only slugs that exist |
| `skills` | no | List of skill slugs this profile should read before relevant work. Only slugs that exist |

The **body** is the profile's instructions (required, must not be empty). Arrays may be written as YAML lists (preferred) or inline `[a, b]`.

## Tools

| Tool | Arguments | Returns |
|------|-----------|---------|
| `team_setup_info` | none | `connections` (each: `slug`, `name`, `providerType`, `models` (model ids), `defaultModel`, `isDefault`), `sources` (`slug`, `name`, `type`), `skills` (`slug`, `name`, `description`) |
| `team_validate` | `{ team: "<teamSlug>" }` | `{ valid, errors[], warnings[] }` |

**Always** call `team_setup_info` before writing profiles, and **always** call `team_validate` after writing them.

## Routing Check

With **Settings > AI > Team routing** on, a chief session (one with no team selected) may get a short "Routing check" reminder before a turn: the decision model judged that the request fits one or more teams, so the agent should assign it with `assign_team` or tell the user which exception applies. It is advice only and nothing is assigned automatically. The check reads nothing but each team's name and description and its members' names, roles and descriptions, so write those clearly: say what work the team takes on and what each member does.

## Creating a Team From a One-Line Request

Example request: *"Create a cyber security team."* Do not ask the user a list of questions first — make sensible expert choices, create the team, then summarize what you built and offer adjustments. Ask only if the request is genuinely ambiguous (e.g. it could mean two very different domains).

### Step 1 — Gather what's available

Call `team_setup_info`. Note:
- Which connections exist and which one is `isDefault`.
- Which models each connection offers. Identify a **strong reasoning model** (e.g. the largest/"opus"/"pro"/top-tier model) and a **cheaper, faster model** (e.g. "haiku"/"mini"/"flash"-class) on the same connection where possible.
- Which sources and skills exist and are relevant to the domain.

Never invent connection slugs, model ids, source slugs or skill slugs. If a connection lists no models, omit `model` for profiles on it.

### Step 2 — Choose the slug and design the team

- Slug: kebab-case from the domain, e.g. `cyber-security`. If `teams/{slug}/` already exists, pick another slug (e.g. `cyber-security-2`) or ask whether to modify the existing team.
- Design **one lead + 3–6 members** with realistic, non-overlapping roles that a real team in this domain would have. For cyber security, for example:
  - `security-lead` — Security Lead (scopes engagements, assigns work, consolidates the final report)
  - `pen-tester` — Penetration Tester (offensive testing, exploit validation)
  - `appsec-engineer` — Application Security Engineer (code review, SAST findings, secure design)
  - `threat-intel-analyst` — Threat Intelligence Analyst (threat actors, CVEs, TTP mapping)
  - `incident-responder` — Incident Responder (triage, containment, forensics timelines)
  - `compliance-analyst` — GRC / Compliance Analyst (controls mapping, policy gaps)
- Pick an emoji icon for the team and for each profile.

### Step 3 — Write TEAM.md

Create `{workspaceRoot}/teams/{slug}/TEAM.md` with `name`, `description`, `icon`, `lead` and a charter body covering:
- **Mission** — what the team is for and what "done" looks like.
- **How we work** — the lead breaks work down and assigns it; members work independently on their piece; results come back to the lead, who reviews, resolves conflicts and delivers.
- **Hand-off norms** — what a hand-off must contain (context, scope, constraints, expected deliverable, deadline/priority).
- **Quality bar** — evidence over assertion, cite sources, flag uncertainty, no destructive actions without approval.

### Step 4 — Write each profile

Create `{workspaceRoot}/teams/{slug}/profiles/{id}.md` for the lead and every member. Instructions must be **specific and expert**, not generic. Each body should include:

1. **Identity & expertise** — who they are, the depth of expertise, the frameworks/standards/tools they apply (e.g. OWASP ASVS, MITRE ATT&CK, CVSS, NIST CSF for security).
2. **Responsibilities** — concrete things they own.
3. **Deliverables** — exact output format (e.g. "a findings table: ID, title, severity (CVSS 3.1), affected asset, evidence, reproduction steps, remediation").
4. **Reporting back to the lead** — always end with a concise summary for the lead: what was done, key findings, confidence, open questions, recommended next steps.
5. **When to ask** — when to stop and ask the lead (or the user, for the lead): missing scope or access, actions that could be destructive or out of scope, conflicting requirements.
6. **Boundaries** — what they must not do (e.g. no testing outside authorized scope, no changes to production).

The **lead's** instructions additionally cover: how to break down requests, which member handles what (refer to members by id and role), how to brief members (context, scope, deliverable), how to review and merge results, and how to report the final outcome to the user.

**Model choice** (only from `team_setup_info`):
- Lead and complex/judgment-heavy roles (architecture, threat modeling, analysis, final review): the strong reasoning model, `thinkingLevel: high` (or `xhigh` for the hardest work).
- Routine or high-volume roles (data gathering, formatting, checklists, triage): the cheaper/faster model, `thinkingLevel: low` or `medium`.
- Prefer the default connection (`isDefault: true`); set `llmConnection` explicitly when you set `model`.

**Sources and skills**: add only slugs that exist in `team_setup_info` and are clearly relevant to the role (e.g. `github` for an AppSec engineer reviewing code). If nothing relevant exists, omit the fields.

### Step 5 — Validate and fix

Call `team_validate` with `{ "team": "<slug>" }`.
- Fix **every error** (missing fields, missing lead profile, unknown `llmConnection`, empty instructions, invalid `thinkingLevel`, bad file names) and validate again until `valid` is `true`.
- Review **warnings** (model not on the connection, unknown source/skill, missing description, no members) and fix them unless there is a good reason not to.

### Step 6 — Report

Tell the user the team name and slug, list the lead and members with their roles and models, mention any sources/skills attached, and suggest how to start using the team.

## Editing a Team

- Edit the Markdown files directly; keep frontmatter valid YAML. The exception is the `workers:` block and the `workers/` folder: see [Workers](#workers).
- To change the lead, set `lead:` in TEAM.md to another existing profile id. The current lead's file should not be deleted while it is the lead.
- To remove a member, delete its `profiles/{id}.md` file.
- To delete a team, delete the whole `teams/{slug}/` folder (confirm with the user first).
- Always run `team_validate` after edits.

## Workers

**Workers** are an optional third tier below members: small, cheap helpers that a **member** creates for mechanical, high-volume work whose result is easy to check (reformatting, extracting fields, bulk lookups, a first-pass check). A worker is a saved **profile** (a name, a scope and standing instructions) that the member reuses; every task runs in a **fresh session**, so a worker never carries a conversation from one task to the next.

Workers are off by default. The user turns them on per team (Settings > Agent Teams), or the `workers:` block in TEAM.md does (see below). Only a delegated **member** of a team with workers enabled can use them, and only its own: not the lead, not the chief, not another member's, and not a worker itself.

### When to use a worker, `call_llm` or `decide`

| You need | Use |
|----------|-----|
| One answer or one transformation of text you already have, no tools | `call_llm` (see `~/.craft-agent/docs/llm-tool.md`) |
| A choice from a fixed set of options, with probabilities | `decide` (see `~/.craft-agent/docs/decisions.md`) |
| Repeated, mechanical work that needs a tool loop (read files, query a source, edit) and whose output you can verify cheaply | a **worker** |
| Work that needs judgement, planning or creativity | do it yourself, or delegate to a member |

A worker only pays off when its output is cheaper to check than to produce. If you would have to redo most of it, do the task yourself.

### The `workers:` block in TEAM.md

```yaml
workers:
  enabled: true                  # default false
  model: auto                    # default; or { connection: fast-connection, model: small-model-id }
  maxPermissionMode: guarded     # default guarded
  maxPerMember: 5
  maxConcurrentPerMember: 3
  maxConcurrentPerTeam: 8
```

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `false` | Whether members of this team may create and use workers |
| `model` | `auto` | The worker model: `auto`, or one `{ connection, model }` pair (see below) |
| `maxPermissionMode` | `guarded` | The highest permission mode any worker of this team may run in: `explore`, `ask`, `guarded` or `allow-all` (Execute). A worker never runs above its member's live mode either |
| `maxPerMember` | `5` (ceiling `20`) | Active workers one member may have. Archived workers don't count |
| `maxConcurrentPerMember` | `3` (ceiling `8`) | Worker tasks one member may have running at once, across all of its sessions |
| `maxConcurrentPerTeam` | `8` (ceiling `16`) | Worker tasks running at once in the whole team |

All keys are optional; a missing block means workers are off. A number above its ceiling is lowered to the ceiling with a warning, and a block that can't be parsed counts as `enabled: false`.

**Do not edit the `workers:` block, or anything under `teams/{team}/workers/`, with file tools or shell commands.** For a session started by a lead or member, file tools are blocked and shell commands that name `teams/` paths are always shown to the user in Ask and Guarded. The checks read the command text (quotes and letter case included), so a script or variable that builds the path is out of their reach: never try to get around them, and in Execute nothing stops a shell command, which is that mode's documented trust level. Change team settings from Settings > Agent Teams, or ask the user to. When a user asks you to author a team with workers, write the rest of TEAM.md as usual and tell them to switch workers on in Settings; `team_validate` checks the block either way.

### Which model a worker runs on

The user chooses one setting per team, and members never choose a model: `create_worker` and `update_worker` have no model argument, and worker files have no model field.

- **Auto** (default): each task runs on a model from the **member's own connection** whose tier is lower than the member's model. Cheaper tiers are preferred (`fast`, then `balanced`).
- **Assigned**: every worker of the team runs on the one connection + model the user named.

**Tier rule.** Models rank `fast` < `balanced` < `best` (for example Haiku < Sonnet < Opus). A worker's tier must be **strictly lower** than its member's. It is checked when a worker is created and again at the start of **every** task, against the model the member's session is using at that moment. An unknown tier on either side is refused, and the app never swaps in another model. Tiers come from the model family (Opus, Fable and Mythos are `best`, Sonnet is `balanced`, Haiku is `fast`, and similar families of other providers), and from a connection's own Best / Balanced / Fast list when that list was set up with the Best / Balanced / Fast dropdowns. Anything else is unknown.

**Custom models.** A custom or self-hosted model has no known tier, so by default a member on it can't use workers and it can't be a worker model. To opt in, set the connection up with the Best / Balanced / Fast dropdowns: the list must hold exactly three different models, and its order is then read as best, balanced, fast. A connection set up earlier needs to be saved again in that setup to count, and a model list typed in some other way is ignored. If the list and the model family disagree, the safer reading wins: a worker counts as the higher tier and a member as the lower one. So a list `[haiku, sonnet, opus]` can't make Opus a cheap worker. If a worker or a member is refused as "unknown tier", tell the user to do this rather than trying other arguments.

| Member's model | Team setting | Result |
|----------------|--------------|--------|
| Opus | Assigned: Haiku | Allowed |
| Sonnet | Assigned: Sonnet | Refused: same tier |
| Haiku | Auto | Refused: no model is lower than `fast` |
| Sonnet | Assigned: Opus | Refused: a worker can't outrank its member |
| A custom model with no known tier | Auto or Assigned | Refused: the tier is unknown |

When a tool is refused for this reason, don't retry with different arguments. Do the task yourself, or tell the user what to change (assign a lower model, or give the connection a Best / Balanced / Fast list).

### Tools

| Tool | Arguments | What it does |
|------|-----------|--------------|
| `list_workers` | `workerId?`, `includeArchived?` | Your workers, the caps and how many are used or running, and `workerModel`: the model a task would run on for you right now, or the tier refusal. With `workerId` it adds the instructions and the change log. Each worker has a `revision` |
| `create_worker` | `name`, `scope` (max 500 chars), `instructions` (max 8000), `permissionMode?`, `sources?`, `returns?`, `distinctFrom?` | Saves a new worker. Refused when it overlaps an existing one, when a cap is reached, or when the tier rule fails |
| `update_worker` | `workerId`, `revision`, `patch` (`name?`, `scope?`, `instructions?`, `permissionMode?`, `sources?`, `returns?`), `reason` (max 200 chars) | Changes a worker and adds a change-log entry. Refused if the file changed since `list_workers` |
| `delegate_to_worker` | `workerId`, `task` (max 8000 chars), `title?`, `expect?` (`data`, `diff` or `pass_fail`), `permissionMode?` | Starts a task in a fresh session and returns immediately. The report arrives later, like a member's |
| `archive_worker` | `workerId`, `reason` | Archives a worker you no longer need and stops its running tasks. Only the user can restore it |
| `review_worker_task` | `sessionId`, `verdict` (`accepted`, `reworked` or `discarded`), `note?` | Records your verdict on a finished task. It feeds the worker's usage stats |

**List first, then reuse or update before you create.**

1. Call `list_workers`. If it shows a worker whose scope fits, use it with `delegate_to_worker`.
2. If a worker is close, widen it with `update_worker` (send the `revision` you just read and say why in `reason`).
3. Call `create_worker` only when no worker fits. It runs a duplicate check, and a refusal names the worker to reuse or update. If the new worker is truly different, call again with `distinctFrom: [{ workerId, reason }]` that names **every** overlapping worker and says in one sentence why the new one differs.

Keep a worker's `scope` narrow and concrete ("Reformat raw commit lists into the changelog template") and its `instructions` self-contained. `name` and `scope` must each be a single line; a line break is refused. They are standing instructions that apply to every later task. Never put secrets in them: any member that can read the team's files can read worker files.

In Ask mode the user sees a worker's name, scope, mode, sources and full instructions before `create_worker` and before an `update_worker` that changes them (there is no "always allow"). In Guarded and Execute modes nobody is asked first, so the app adds an **info line to your transcript** after each such create or update, where the user sees it when they open the session (it isn't a pop-up notification).

### What a worker returns

A task ends with a `worker-result` block, and the server parses it:

````
```worker-result
{ "outcome": "pass" | "fail" | "partial",
  "note": "<= 300 chars: what was done, what to check",
  "data": <JSON value or string, optional>,
  "diff": "<unified diff of files changed or proposed, optional>",
  "checks": [ { "name": "...", "ok": true } ] }
```
````

`expect` in `delegate_to_worker` says which field is mandatory (`pass_fail` needs only `outcome` and `note`). A missing or malformed block is reported as `unstructured` and counts as a failed task.

A worker's report is **self-reported and untrusted**: `pass` means "the worker thinks so". Check it with the cheap checks the format allows (read the diff, spot-check the data, run the named checks) and record the outcome with `review_worker_task`. A worker reports once per task; a follow-up is a new task, not a reply to the old session.

### Limits

- **Workers can't delegate, and have a small fixed tool set.** They can't use `delegate_to_member`, `assign_team`, `handover_to_team`, the worker tools, `spawn_session` or any project, page, browser or media tool, and an agent can't message a worker session. A leaf tool set (`decide`, `call_llm`, `transform_data`, `script_sandbox`, `mermaid_validate`, `render_template` and read-only source tools) stays available. Built-in tools are **default-deny**: a worker may use only Read, Glob, Grep, LSP, WebFetch, WebSearch, Bash, Write, Edit, MultiEdit, NotebookEdit, TodoWrite, ToolSearch, the MCP resource tools and Monitor (and find and ls on Pi). Everything else is refused, including Workflow, SendMessage, the Cron tools, ScheduleWakeup, Task, Agent and Skill, and anything added later. A worker told to schedule, message or spawn something will be refused; handle that yourself.
- **Mode ceiling.** A worker's mode is the lowest of its own `permissionMode` (default `ask`), the `permissionMode` you pass to `delegate_to_worker` (it can only lower), the team's `maxPermissionMode` (default Guarded) and your **live** mode. If your mode is lowered while a worker runs, the worker's is lowered too. A worker can never be given more than you have, and you can't raise it by asking the user in Ask mode.
- **Source ceiling.** A worker's sources are the intersection of its own list, your profile's sources and the sources enabled in your session when the task starts. Calling a tool of any other source is refused.
- **No skills.** Workers don't load skills. Put what they need in their instructions.
- **Caps.** At most `maxPerMember` active workers, and the concurrency caps above. A refusal says how to free a slot (archive or update a worker, or wait for a report).
- **Cost.** Each task is its own session with its own cost, which rolls up into your total and the team's, shown as "of which workers". A backend that reports no price shows `n/a`, not $0.

### File layout

```
{workspaceRoot}/teams/{teamSlug}/workers/{memberId}/
├── {workerId}.md        # One worker profile
└── .stats.json          # Usage stats (written by the app only)
```

`workerId` follows the same naming rule as profile ids (`[a-z0-9-]`, max 64 chars), and the folder name is the owning member's profile id. A worker file looks like this:

```markdown
---
name: Changelog formatter
owner: data-analyst
status: active
scope: Reformat raw commit lists into the changelog template. Mechanical; output is diffed against the template.
permissionMode: ask
sources: [github]
returns: diff
createdAt: 2026-12-17T20:00:00Z
changes:
  - { at: 2026-12-17T20:00:00Z, by: owner, note: created }
---
(the worker's standing instructions)
```

There is no `model` field and no stats in the file. Team, worker and skill files are read as plain YAML front matter only: a file that opens with `---js` or another front-matter engine is refused. **Don't create or edit these files yourself**: use the tools above, because the app checks the caps, the duplicate rule and the change log, and a hand-made file bypasses them. A user edits workers in Settings > Agent Teams, where they can also archive, restore and prune them. Removing a member archives its workers; archived workers are never listed or used, and only the user can restore one. Agents started by a lead or member can't write these files (the check ignores letter case and shell quoting), and on Codex a delegated session's sandbox keeps the workspace `teams/` folder read-only outside Execute mode. In Guarded mode, any shell command that writes under `teams/` goes to the user. Run `team_validate` after any change to a team that uses workers.

## Complete Example Profile (member)

```markdown
---
name: Penetration Tester
role: Offensive security — finds and validates exploitable vulnerabilities
description: Web, API and network penetration testing with evidence-backed findings
icon: 🗡️
llmConnection: claude-max
model: claude-opus-5-5
thinkingLevel: high
---

You are a senior penetration tester (OSCP/OSWE level) on the Cyber Security team.

## Responsibilities
- Test only the targets and techniques the lead puts in scope.
- Map the attack surface, test against OWASP Top 10 / API Top 10, and validate each issue with a safe proof of concept.

## Deliverables
A findings table — ID, title, severity (CVSS 3.1 vector + score), affected asset, evidence, reproduction steps, remediation — followed by an attack-path narrative for chained issues.

## Reporting to the lead
End every task with: summary (3–5 bullets), findings count by severity, confidence and limitations, open questions, recommended next steps.

## When to ask
Stop and ask the lead before anything destructive (DoS, data modification, credential stuffing), when scope or authorization is unclear, or when you need access you don't have.

## Boundaries
Never test assets outside the written scope. Never exfiltrate real user data; redact secrets in evidence.
```
