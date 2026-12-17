# Muskeg Hub CLI Guide (`muskeg-hub`)

`muskeg-hub` is the preferred interface for managing workspace config domains such as labels, sources, skills, and automations.

> **Names and approval.** `muskeg-hub` is the executable that exists inside agent sessions; every example below uses it. `craft-agent` is kept as a legacy alias that forwards to it, so older scripts and muscle memory keep working. `muskeg-hub` commands are not auto-approved: expect an approval prompt in Ask to Edit mode, and they are blocked in Explore mode. It is not the terminal client for a running server, `muskeg-cli` (alias `craft-cli`), which has no `label`/`source`/`skill`/`automation` commands, and it is not the desktop launcher that may share the `muskeg-hub` name on your `PATH`. This guide used to have a different file name; the old path now holds only a pointer to this file.

## Usage

```bash
muskeg-hub <entity> <action> [args] [--flags] [--json '<json>'] [--stdin]
```

### Global flags
- `muskeg-hub --help`
- `muskeg-hub --version`
- `muskeg-hub --discover`

### Input modes
- Flat flags for simple values
- `--json` for structured inputs
- `--stdin` for piped JSON object input

---

<!-- cli:label:start -->
## Label

Manage workspace labels stored under `labels/`.

### Commands
- `muskeg-hub label list`
- `muskeg-hub label get <id>`
- `muskeg-hub label create --name "<name>" [--color "<color>"] [--parent-id <id|root>] [--value-type string|number|date]`
- `muskeg-hub label update <id> [--name "<name>"] [--color "<color>"] [--value-type string|number|date|none] [--clear-value-type]`
- `muskeg-hub label delete <id>`
- `muskeg-hub label move <id> --parent <id|root>`
- `muskeg-hub label reorder [--parent <id|root>] <ordered-id-1> <ordered-id-2> ...`
- `muskeg-hub label auto-rule-list <id>`
- `muskeg-hub label auto-rule-add <id> --pattern "<regex>" [--flags "gi"] [--value-template "$1"] [--description "..."]`
- `muskeg-hub label auto-rule-add <id> --semantic "<yes/no question>" [--threshold 0.9] [--value "..."] [--description "..."]` (semantic rule; needs the decision model enabled in Settings > AI)
- `muskeg-hub label auto-rule-remove <id> --index <n>`
- `muskeg-hub label auto-rule-clear <id>`
- `muskeg-hub label auto-rule-validate <id>`

### Examples

```bash
muskeg-hub label list
muskeg-hub label get bug
muskeg-hub label create --name "Bug" --color "accent"
muskeg-hub label create --name "Priority" --value-type number
muskeg-hub label update bug --json '{"name":"Bug Report","color":"destructive"}'
muskeg-hub label update priority --value-type none
muskeg-hub label move bug --parent root
muskeg-hub label reorder --parent root development content bug
muskeg-hub label auto-rule-add linear-issue --pattern "\\b([A-Z]{2,5}-\\d+)\\b" --value-template "$1"
muskeg-hub label auto-rule-list linear-issue
muskeg-hub label auto-rule-validate linear-issue
```

### Notes
- Use `--json` / `--stdin` for nested or bulk updates.
- IDs are stable slugs generated from name on create.
- Use `--value-type none` or `--clear-value-type` to remove a label value type.
<!-- cli:label:end -->

---

<!-- cli:source:start -->
## Source

Manage workspace sources stored under `sources/{slug}/`.

### Commands
- `muskeg-hub source list`
- `muskeg-hub source get <slug>`
- `muskeg-hub source create` (see flags below)
- `muskeg-hub source update <slug> --json '{...}'`
- `muskeg-hub source delete <slug>`
- `muskeg-hub source validate <slug>`
- `muskeg-hub source test <slug>`
- `muskeg-hub source init-guide <slug> [--template generic|mcp|api|local]`
- `muskeg-hub source init-permissions <slug> [--mode read-only]`
- `muskeg-hub source auth-help <slug>`

### Flags for `source create`

| Flag | Description |
|------|-------------|
| `--name "<name>"` | **(required)** Source display name |
| `--provider "<provider>"` | **(required)** Provider identifier (e.g., `linear`, `github`) |
| `--type mcp\|api\|local` | **(required)** Source type |
| `--enabled true\|false` | Enable/disable source (default: `true`) |
| `--icon "<url-or-emoji>"` | Icon URL (auto-downloaded) or emoji |
| **MCP-specific** | |
| `--url "<url>"` | MCP server URL |
| `--transport http\|stdio` | MCP transport type |
| `--auth-type oauth\|bearer\|none` | MCP authentication type |
| **API-specific** | |
| `--base-url "<url>"` | **(required for api)** API base URL (must have trailing slash) |
| `--auth-type bearer\|header\|query\|basic\|none` | **(required for api)** API auth type |
| **Local-specific** | |
| `--path "<path>"` | **(required for local)** Filesystem path |

### Examples

```bash
muskeg-hub source list
muskeg-hub source get linear
# MCP source with flat flags
muskeg-hub source create --name "Linear" --provider "linear" --type mcp --url "https://mcp.linear.app/sse" --auth-type oauth
# MCP source with --json for nested config
muskeg-hub source create --name "Linear" --provider "linear" --type mcp --json '{"mcp":{"transport":"http","url":"https://mcp.linear.app/sse","authType":"oauth"}}'
# API source
muskeg-hub source create --name "Exa" --provider "exa" --type api --base-url "https://api.exa.ai/" --auth-type header
# Local source
muskeg-hub source create --name "Docs Folder" --provider "filesystem" --type local --path "~/Documents"
muskeg-hub source update linear --json '{"enabled":false}'
muskeg-hub source validate linear
muskeg-hub source test linear
muskeg-hub source init-guide linear --template mcp
muskeg-hub source init-permissions linear --mode read-only
muskeg-hub source auth-help linear
```

### Notes
- Use flat flags for simple values or `--json` for type-specific nested config fields (`mcp`, `api`, `local`).
- `init-guide` scaffolds a practical `guide.md` based on source type.
- `init-permissions` scaffolds read-only `permissions.json` patterns for Explore mode.
- `auth-help` returns the recommended in-session auth tool and mode.
- `test` is lightweight CLI validation; for full in-session auth/connection probing use `source_test` MCP tool.
<!-- cli:source:end -->

---

<!-- cli:skill:start -->
## Skill

Manage workspace skills stored under `skills/{slug}/SKILL.md`.

### Commands
- `muskeg-hub skill list [--workspace-only] [--project-root <path>]`
- `muskeg-hub skill get <slug> [--project-root <path>]`
- `muskeg-hub skill where <slug> [--project-root <path>]`
- `muskeg-hub skill create` (see flags below)
- `muskeg-hub skill update <slug> --json '{...}' [--project-root <path>]`
- `muskeg-hub skill delete <slug>`
- `muskeg-hub skill validate <slug> [--source workspace|project|global] [--project-root <path>]`

### Flags for `skill create`

| Flag | Description |
|------|-------------|
| `--name "<name>"` | **(required)** Skill display name |
| `--description "<desc>"` | **(required)** Brief description (1-2 sentences) |
| `--slug "<slug>"` | Custom slug (auto-generated from name if omitted) |
| `--body "..."` | Skill content/instructions (markdown body) |
| `--icon "<url>"` | Icon URL (auto-downloaded to `icon.*`) |
| `--globs "*.ts,*.tsx"` | Comma-separated glob patterns for auto-suggestion |
| `--always-allow "Bash,Write"` | Comma-separated tool names to always allow |
| `--required-sources "linear,github"` | Comma-separated source slugs to auto-enable |

### Examples

```bash
muskeg-hub skill list
muskeg-hub skill list --workspace-only
muskeg-hub skill where commit-helper
muskeg-hub skill create --name "Commit Helper" --description "Generate conventional commits" --slug commit-helper
muskeg-hub skill create --name "Code Review" --description "Review PRs" --globs "*.ts,*.tsx" --always-allow "Bash" --required-sources "github"
muskeg-hub skill update commit-helper --json '{"requiredSources":["github"],"body":"Use concise, imperative commit messages."}'
muskeg-hub skill validate commit-helper
muskeg-hub skill validate commit-helper --source global
muskeg-hub skill delete commit-helper
```

### Notes
- `create` / `update` write `SKILL.md` frontmatter and content body.
- Use `where` to inspect project/workspace/global resolution precedence.
- `--project-root` scopes resolution to a project directory (defaults to cwd).
<!-- cli:skill:end -->

---

<!-- cli:automation:start -->
## Automation

Manage workspace automations stored in `automations.json`.

### Commands
- `muskeg-hub automation list`
- `muskeg-hub automation get <id>`
- `muskeg-hub automation create` (see flags below)
- `muskeg-hub automation update <id>` (same flags as create, all optional)
- `muskeg-hub automation delete <id>`
- `muskeg-hub automation enable <id>`
- `muskeg-hub automation disable <id>`
- `muskeg-hub automation duplicate <id>`
- `muskeg-hub automation history [<id>] [--limit <n>]`
- `muskeg-hub automation last-executed <id>`
- `muskeg-hub automation test <id> [--match "..."]`
- `muskeg-hub automation lint`
- `muskeg-hub automation validate`

### Flags for `automation create` / `update`

| Flag | Description |
|------|-------------|
| `--event <EventName>` | **(required for create)** Event trigger (e.g., `SchedulerTick`, `LabelAdd`, `SessionStatusChange`; see automations.md for the full list) |
| `--name "<name>"` | Display name for the automation |
| `--matcher "<regex>"` | Regex pattern for event matching |
| `--cron "<expression>"` | Cron expression (for `SchedulerTick` events) |
| `--timezone "<tz>"` | IANA timezone (e.g., `Europe/Budapest`) |
| `--permission-mode safe\|ask\|allow-all` | Permission level for created sessions |
| `--enabled true\|false` | Enable/disable the automation |
| `--labels "label1,label2"` | Comma-separated labels for created sessions |
| `--project <projectId>` | Project for created sessions: the project's id (`proj_…`, in `projects/<slug>/config.json`); they start in its working directory with its context. On `update`, `--json '{"projectId": null}'` takes the automation out of its project |
| `--prompt "..."` | Prompt text (creates a prompt action automatically) |
| `--llm-connection "<slug>"` | LLM connection slug for the created session |
| `--model "<model-id>"` | Model ID for the created session |

Fields without a flag of their own — `conditions`, `semanticCondition` (decision-model yes/no gate) and `telegramTopic` — go in `--json`; the whole config is validated before it is written.

### Examples

```bash
muskeg-hub automation list
muskeg-hub automation validate
# Simple prompt automation with flat flags
muskeg-hub automation create --event LabelAdd --matcher "^urgent$" --prompt "Review this urgent session and summarise the issue"
# Scheduled automation with flat flags
muskeg-hub automation create --event SchedulerTick --cron "0 9 * * 1-5" --timezone "Europe/Budapest" --prompt "Give me a morning briefing" --labels "Scheduled" --permission-mode safe
# Complex automation with --json
muskeg-hub automation create --event SchedulerTick --json '{"cron":"0 9 * * 1-5","actions":[{"type":"prompt","prompt":"Daily summary"}]}'
muskeg-hub automation update abc123 --name "Morning Report" --prompt "Updated prompt"
muskeg-hub automation update abc123 --enabled false
muskeg-hub automation enable abc123
muskeg-hub automation duplicate abc123
muskeg-hub automation history abc123 --limit 10
muskeg-hub automation last-executed abc123
muskeg-hub automation test abc123 --match "urgent"
muskeg-hub automation lint
muskeg-hub automation delete abc123
```

### Notes
- Use flat flags for simple automations or `--json` for complex matchers with multiple `actions`.
- `--prompt` is a shortcut that auto-wraps the text as a prompt action. Use `--json` with `actions` for multi-action automations.
- `lint` provides quick matcher/action hygiene checks (regex validity, missing actions, oversized prompt mention sets).
- `history` and `last-executed` read from `automations-history.jsonl` when present.
- `validate` runs full schema and semantic checks.
<!-- cli:automation:end -->

---

<!-- cli:permission:start -->
## Permission

Manage Explore mode permissions stored in `permissions.json` (workspace-level and per-source).

### Commands
- `muskeg-hub permission list`
- `muskeg-hub permission get [--source <slug>]`
- `muskeg-hub permission set [--source <slug>] --json '{...}'`
- `muskeg-hub permission add-mcp-pattern "<pattern>" [--comment "..."] [--source <slug>]`
- `muskeg-hub permission add-api-endpoint --method GET|POST|... --path "<regex>" [--comment "..."] [--source <slug>]`
- `muskeg-hub permission add-bash-pattern "<pattern>" [--comment "..."] [--source <slug>]`
- `muskeg-hub permission add-write-path "<glob>" [--source <slug>]`
- `muskeg-hub permission remove <index> --type mcp|api|bash|write-path|blocked [--source <slug>]`
- `muskeg-hub permission validate [--source <slug>]`
- `muskeg-hub permission reset [--source <slug>]`

### Scope

Without `--source`: operates on workspace-level `permissions.json` (global rules).
With `--source <slug>`: operates on that source's `permissions.json` (auto-scoped).

### Examples

```bash
# List all permissions files (workspace + sources)
muskeg-hub permission list
# Get workspace permissions
muskeg-hub permission get
# Get source-specific permissions
muskeg-hub permission get --source linear
# Add read-only MCP patterns for a source
muskeg-hub permission add-mcp-pattern "list" --comment "List operations" --source linear
muskeg-hub permission add-mcp-pattern "get" --comment "Get operations" --source linear
muskeg-hub permission add-mcp-pattern "search" --comment "Search operations" --source linear
# Add API endpoint rules
muskeg-hub permission add-api-endpoint --method GET --path ".*" --comment "All GET requests" --source stripe
# Add bash patterns
muskeg-hub permission add-bash-pattern "^ls\\s" --comment "Allow ls"
# Add write path globs
muskeg-hub permission add-write-path "/tmp/**"
# Remove a rule by index and type
muskeg-hub permission remove 1 --type mcp --source linear
# Replace entire config
muskeg-hub permission set --source github --json '{"allowedMcpPatterns":[{"pattern":"list","comment":"List ops"}]}'
# Validate all permissions
muskeg-hub permission validate
# Validate source-specific
muskeg-hub permission validate --source linear
# Delete permissions file (revert to defaults)
muskeg-hub permission reset --source linear
```

### Notes
- Source-level MCP patterns are auto-scoped at runtime (e.g., `list` becomes `mcp__<slug>__.*list`).
- `remove` uses 0-based index within the specified rule type array. Use `get` to see indices.
- `validate` runs schema + regex validation. Without `--source`, validates workspace + all sources.
- `reset` deletes the permissions file, reverting to defaults.
<!-- cli:permission:end -->

---

<!-- cli:theme:start -->
## Theme

Manage app-level and workspace-level theme settings.

### Commands
- `muskeg-hub theme get`
- `muskeg-hub theme validate [--preset <id>]`
- `muskeg-hub theme list-presets`
- `muskeg-hub theme get-preset <id>`
- `muskeg-hub theme set-color-theme <id>`
- `muskeg-hub theme set-workspace-color-theme <id|default>`
- `muskeg-hub theme set-override --json '{...}'`
- `muskeg-hub theme reset-override`

### Examples

```bash
# Inspect current theme state
muskeg-hub theme get

# Validate app override file
muskeg-hub theme validate

# Validate one preset file
muskeg-hub theme validate --preset nord

# List available presets
muskeg-hub theme list-presets

# Inspect a specific preset
muskeg-hub theme get-preset dracula

# Set app default preset
muskeg-hub theme set-color-theme nord

# Set workspace override
muskeg-hub theme set-workspace-color-theme dracula

# Clear workspace override (inherit app default)
muskeg-hub theme set-workspace-color-theme default

# Replace app-level theme.json override
muskeg-hub theme set-override --json '{"accent":"oklch(0.62 0.21 293)","dark":{"accent":"oklch(0.68 0.21 293)"}}'

# Remove app-level override file
muskeg-hub theme reset-override
```

### Notes
- `set-color-theme` and `set-workspace-color-theme` require an existing preset ID (`default` is always valid).
- `set-override` validates `theme.json` shape before writing.
- Workspace override is stored in `workspace/config.json` under `defaults.colorTheme`.
- App override is stored in `~/.craft-agent/theme.json`.
<!-- cli:theme:end -->

---

## Output contract

All commands return a single JSON envelope on stdout.

### Success
```json
{ "ok": true, "data": {}, "warnings": [] }
```

### Error
```json
{
  "ok": false,
  "error": {
    "code": "USAGE_ERROR",
    "message": "...",
    "suggestion": "..."
  },
  "warnings": []
}
```

Exit codes:
- `0` success
- `1` execution/internal failure
- `2` usage/validation/input failure
