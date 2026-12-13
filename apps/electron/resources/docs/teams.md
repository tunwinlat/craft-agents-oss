# Agent Teams Guide

This guide explains how to create and edit **Agent Teams** in Craft Agent. Read it before creating or changing a team.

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

- Edit the Markdown files directly; keep frontmatter valid YAML.
- To change the lead, set `lead:` in TEAM.md to another existing profile id. The current lead's file should not be deleted while it is the lead.
- To remove a member, delete its `profiles/{id}.md` file.
- To delete a team, delete the whole `teams/{slug}/` folder (confirm with the user first).
- Always run `team_validate` after edits.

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
