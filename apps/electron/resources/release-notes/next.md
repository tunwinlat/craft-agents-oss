# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

- Desktop sign-in for Google, Microsoft, OAuth API and MCP sources now redirects straight to the app on your own computer (`http://127.0.0.1:{port}/callback`) instead of passing through a third-party relay, so no third party sees the authorization code or state.
- Setup guidance (README, in-app source docs, the agent's sign-in hints) now lists the redirect URIs to register for the desktop app and for your Web UI, instead of upstream's relay. (#69)

## Bug Fixes

- The sign-in result page shown in the browser after OAuth now escapes all values and is served with a strict Content Security Policy.
- Desktop sign-in (sources and ChatGPT) now accepts only the browser callback that matches the sign-in in progress, ignores stray or forged ones, and the ChatGPT sign-in times out instead of waiting forever.
- **Slack sign-in says why it isn't available.** Release builds have no built-in Slack app, so Slack sign-in failed with a message about environment variables. The agent now explains that Slack sign-in isn't available and helps you connect Slack with a token from your own Slack app instead. Slack sign-in no longer goes through upstream's relay. (#70)
- **Security:** Local MCP servers, sandboxed scripts and agent subprocesses no longer inherit OAuth client IDs or secrets, build or signing secrets, or the Native Codex profile location from the app's environment. Local MCP servers and sandboxed scripts also no longer inherit Azure identity variables (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH`, `AZURE_CLIENT_CERTIFICATE_PASSWORD`, `AZURE_USERNAME`, `AZURE_PASSWORD`), `APPLE_*`, or generic `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY` and `*_PRIVATE_KEY` variables: set any value a local MCP server needs in that source's own `env`. Agent shells keep these, so `gh`, `az` and Terraform work as before. (#72)
- Updated dependencies with known security vulnerabilities to patched versions: sharp 0.35.6 (libvips, libheif and librsvg fixes), tar 8, zod 4.6, KaTeX 0.18 and glob (removed, it was unused).

## Breaking Changes

- **Web UI sign-in no longer goes through upstream's relay**: the provider now sends you straight back to your own Web UI at `https://<your Web UI>/api/oauth/callback`. Set `MUSKEG_WEBUI_PUBLIC_URL` on the server to the Web UI's HTTPS address (for example `https://webui.example.com`), restart it, and add `https://<your Web UI>/api/oauth/callback` as a redirect URI in each OAuth app you sign in with (Google, Microsoft with your own app registration, `api.oauth` configs). Until it's set, existing Web UI deployments can't sign in to sources: sign-in stops with a message naming the URI. A Web UI served under a path prefix (such as `https://example.com/muskeg/`) isn't supported; `MUSKEG_WEBUI_PUBLIC_URL` takes an origin only. In the Web UI, Microsoft sources need your own app registration, because the built-in one can't list your Web UI's address. MCP sources register themselves, and sources you're already signed in to keep refreshing.
- Desktop: if a source signs in with your own OAuth app (Google, Microsoft or an OAuth API config) and that app only lists `https://thecraftagents.com/auth/callback`, register the loopback redirect instead: nothing for a Google *Desktop app* client (recommended), `http://127.0.0.1:6477/callback` for a Google *Web application* client, `http://localhost/callback` under *Mobile and desktop applications* for Microsoft, and `http://localhost:6477/callback` for an `api.oauth` config. MCP sources register themselves.
