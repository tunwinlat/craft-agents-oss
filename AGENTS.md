# AGENTS.md

Guidance for coding agents (and humans) working in this repository. Read this first, then the
package-level files listed under [Pointers](#pointers).

## Public repo: no private deployment details

**This repo is public. Never mention the maintainer's private deployment — hostnames, machine
names, IPs, Tailnet names, usernames, home paths, service names — in code, tests, docs, commit
messages, PR titles or PR descriptions.** Use generic placeholders instead: `example.ts.net`,
`localhost` / `127.0.0.1`, `/path/to/...`, `~/.local/state/craft-agents-server`, `my-workspace`.
Test fixtures, log excerpts and repro commands copied from a real machine must be rewritten with
placeholders before they are committed. Generic RFC 1918 / documentation addresses
(`192.168.1.1`, `10.0.0.1`) are fine in tests and UI placeholders.

## Repo layout

Bun workspaces (`packages/*`, `apps/*`), TypeScript throughout.

| Path | What it is |
|------|------------|
| `apps/electron` | Desktop app (main, preload, React renderer). `resources/` holds assets bundled with the app. |
| `apps/webui` | Browser UI served by the headless server (Vite). |
| `apps/cli` | Terminal client for the headless server; also runs `--validate-server` in CI. |
| `apps/viewer` | Web viewer for uploaded/shared session transcripts. |
| `packages/core` | `@craft-agent/core`: shared type layer (sessions, messages, agent events). Dependency-light. |
| `packages/shared` | `@craft-agent/shared`: business logic — agent backends, permissions, sources, credentials, config, sessions, i18n. |
| `packages/ui` | `@craft-agent/ui`: shared React components (chat display, session viewer, markdown). |
| `packages/server-core` | Reusable headless server: WebSocket RPC transport, origin checks, RPC handlers, session management. |
| `packages/server` | Standalone headless server entry point (Bun runtime) and token generation. |
| `packages/pi-agent-server` | Out-of-process Pi agent server, JSONL over stdio. |
| `packages/session-mcp-server` | MCP server exposing session-scoped tools to Codex over stdio. |
| `packages/session-tools-core` | Shared session-tool implementations and API-source auth (Claude and Pi). |
| `packages/messaging-gateway` | Messaging gateway (Telegram, WhatsApp, Lark adapters), pairing and bindings. |
| `packages/messaging-whatsapp-worker` | WhatsApp worker subprocess (Baileys-based). |

## Toolchain

- **Bun** — CI pins `1.3.10` (`.github/workflows/validate.yml`); use that or newer. Node.js 18+ is
  needed for some tooling.
- Install: `bun install --frozen-lockfile`. Don't edit `bun.lock` by hand; commit lockfile changes
  only when you intentionally change dependencies.
- `bunfig.toml` uses the hoisted linker and preloads
  `packages/shared/src/unified-network-interceptor.ts` for every `bun` run, including tests.
- Root scripts are defined in `package.json`; run them with `bun run <script>` from the repo root.

## Common commands

| Task | Command |
|------|---------|
| Typecheck (shared, fast) | `bun run typecheck` |
| Typecheck (all packages) | `bun run typecheck:all` |
| Typecheck one app | `bun run typecheck:electron`, `bun run webui:typecheck`, `bun run viewer:typecheck` |
| Lint | `bun run lint` (or `lint:electron`, `lint:shared`, `lint:ui`) |
| i18n checks | `bun run lint:i18n:parity`, `lint:i18n:sorted`, `lint:i18n:coverage` |
| All tests | `bun run test` (runs `bun test` plus each `*.isolated.ts` file separately) |
| One test file | `bun test path/to/file.test.ts` (from the repo root) |
| Shared package tests | `bun run test:shared:all` |
| Doc-tool smoke tests | `bun run test:doc-tools` (Python) |
| Local validation | `bun run validate:dev` |
| What CI runs | `bun run validate:ci` |
| Electron build / dev | `bun run electron:build`, `bun run electron:dev` |
| Web UI build / dev | `bun run webui:build`, `bun run webui:dev` |
| Headless server | `bun run server:dev`, `bun run server:build` |
| Pi subprocess build | `bun run server:build:subprocess` |

`*.isolated.ts` tests (mostly ones using `mock.module`) must run in their own process so their
mocks don't leak into other files; `bun run test` handles that. Run them individually with `bun test path/to/file.isolated.ts`.

## Testing expectations

- Behavior changes ship with new or updated tests next to the code (`__tests__/` or `*.test.ts`).
- Before committing: run the affected test files and `bun run typecheck` (use
  `bun run typecheck:all` when you touch `core`, `server-core`, `server` or exported types).
- Security-sensitive areas need **failure-path tests** (the bypass or bad input is refused), not
  just happy paths:
  - Protected reads / permission modes: `packages/shared/src/agent/core/protected-*.ts`,
    `pre-tool-use.ts`, `packages/shared/src/agent/mode-manager.ts`.
  - Origin and forwarded-header checks: `packages/server-core/src/transport/`.
  - Outbound fetch / SSRF and media download hardening: `packages/shared/src/media/`,
    `packages/pi-agent-server/src/tools/web-fetch.ts`.
  - Server token and secrets handling: `packages/server/src/index.ts`,
    `packages/server-core/src/bootstrap/`, `packages/shared/src/config/server-secrets.ts`.
- Tests must not depend on the developer's machine: build fixtures in a temp dir
  (`mkdtempSync(join(tmpdir(), ...))`) and keep paths generic.
- Never log, print or commit real tokens, credentials or `.env` contents.

## Pointers

- [`packages/core/CLAUDE.md`](packages/core/CLAUDE.md): type-layer rules.
- [`packages/shared/CLAUDE.md`](packages/shared/CLAUDE.md): hard rules for config paths, credentials,
  permission modes, i18n and API-source auth. Read it before changing `packages/shared`.
- [`packages/shared/src/agent/backend/codex/README.md`](packages/shared/src/agent/backend/codex/README.md):
  native Codex backend, permission-mode sandboxing and its trade-offs.
- [`apps/electron/resources/AGENTS.md`](apps/electron/resources/AGENTS.md): what the bundled
  resources folder contains, what syncs to `~/.craft-agent/`, and release-notes rules (add entries
  to `release-notes/next.md`; never create versioned release-note files in feature commits).
- `apps/electron/resources/docs/` and similar synced folders are **shipped app content** read by the
  in-app agent at runtime, not repo conventions. Edit them only when changing that product content.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): setup, branch naming, PR template.

## Git and PR conventions

- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`.
- Branch names: `feature/...`, `fix/...`, `refactor/...`, `docs/...`.
- This is a fork. `origin` is the fork; `upstream` is `craft-ai-agents/craft-agents-oss`. Keep
  changes easy to rebase on upstream: small focused commits, no unrelated reformatting.
- Keep `LICENSE`, `NOTICE` and `TRADEMARK.md` intact.
- PR descriptions: what changed, why, and how it was tested (commands and results).
- Re-read the [public repo rule](#public-repo-no-private-deployment-details) before writing commit
  messages and PR text.
