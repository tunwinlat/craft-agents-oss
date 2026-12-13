# Craft Agents Web UI

Run `bun run webui:build` from the repository root to build the browser app.

If a reverse proxy serves the Web UI and its WebSocket RPC endpoint on the same public origin, build with:

```sh
VITE_CRAFT_WEBUI_SAME_ORIGIN=true bun run webui:build
```

The browser then uses the page's host and port for RPC, with `wss` for HTTPS and `ws` for HTTP. Configure the proxy to forward WebSocket upgrades as well as normal HTTP requests. Leave the setting unset for deployments that intentionally use a separate WebSocket origin; those builds use the URL returned by `/api/config`.

The server accepts cookie-authenticated WebSocket connections only from the Web UI's own origin (`Origin` must match `X-Forwarded-Host`/`Host`). If the page and the WebSocket endpoint are on different origins (a separate-origin build behind a proxy, or the Vite dev server on `:5175` connecting straight to `:9100`), list the origin of the page as the browser shows it in `CRAFT_WEBUI_ALLOWED_ORIGINS` on the server, e.g. `CRAFT_WEBUI_ALLOWED_ORIGINS=http://127.0.0.1:5175`.
