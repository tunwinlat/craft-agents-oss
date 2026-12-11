# Craft Agents Web UI

Run `bun run webui:build` from the repository root to build the browser app.

If a reverse proxy serves the Web UI and its WebSocket RPC endpoint on the same public origin, build with:

```sh
VITE_CRAFT_WEBUI_SAME_ORIGIN=true bun run webui:build
```

The browser then uses the page's host and port for RPC, with `wss` for HTTPS and `ws` for HTTP. Configure the proxy to forward WebSocket upgrades as well as normal HTTP requests. Leave the setting unset for deployments that intentionally use a separate WebSocket origin; those builds use the URL returned by `/api/config`.

## Native Codex beta

The same build emits `dist/native-codex.html`. Serve it at `/native-codex.html` on an authenticated, opted-in server with `/api/codex-pilot` available on the same origin. AI Settings only links to it when `/api/config` returns `nativeCodexPilot: true`. The test chat is local to the page; turns and subagent activity do not appear in the Craft sidebar.
