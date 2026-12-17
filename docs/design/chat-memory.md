# Chat memory: keeping long sessions lean

Status: **proposal, for approval**. Nothing here is implemented yet.

## 1. Problem

One chat session can grow to hundreds of turns, with large tool outputs, pasted screenshots and
generated images. The app should stay responsive and light in all three places that hold the
session:

- the **server** (`packages/server-core`), which loads, persists and sends session history;
- the **wire** (WebSocket RPC), which matters most for the Web UI over a remote HTTPS connection;
- the **renderer** (`apps/electron/src/renderer`, shared by the desktop app and the Web UI).

This doc records what we measured, compares the options and recommends a phased plan.

## 2. How it works today

| Layer | Behaviour | Where |
|---|---|---|
| Open a session | `sessions:getMessages` returns **every message in one response**. No paging, cursor or tail argument exists. | `packages/server-core/src/handlers/rpc/sessions.ts`, `SessionManager.getSession` |
| Reconnect | Within 60 s, at most 500 missed events, each under 30 s old: only missed events are replayed. Otherwise ("stale", including every server restart and a laptop sleep over a minute): the renderer refetches the **full history** of the selected session and of every running session. | `packages/server-core/src/transport/server.ts`, `apps/electron/src/renderer/App.tsx` |
| Server memory | Messages load lazily on first open, then stay in memory until the process exits. No eviction. | `SessionManager.loadMessagesFromDisk` (`messagesLoaded` is never reset) |
| Persistence | Every persist re-serialises and rewrites the whole `session.jsonl` (500 ms debounce), after every tool completion. | `packages/shared/src/sessions/persistence-queue.ts` |
| Streaming | Text deltas are batched every 50 ms and carry only the new text (fine). Events go to **every client in the workspace**, whichever session they are viewing. | `SessionManager.sendEvent` |
| Images | Stored as files in the session folder. Pasted images also keep `thumbnailBase64` (~20 KB) and `resizedBase64` (up to ~430 KB) inline in the message. `resizedBase64` is used once, at send time, and never read again. Generated images reach the renderer as **full-size base64 data URLs** over RPC. | `handlers/rpc/files.ts`, `UserMessageBubble.tsx`, `MarkdownImageBlock.tsx` |
| Turn list | Not virtualized, but has **one-way reverse pagination**: mounts the last 20 turns and adds 20 each time the user nears the top. Turns are never unmounted until a session switch. | `ChatDisplay.tsx` (`TURNS_PER_PAGE`, `handleScroll`) |
| Renderer atoms | Every session ever opened keeps its full `messages` (including full `toolResult` strings) in Jotai until reload. | `atoms/sessions.ts`: `loadedSessionsAtom` has no eviction; entries leave only on Private lock, session removal or a metadata overwrite |
| Markdown, code | `ReactMarkdown` re-parses on every re-render (the answer body uses `Markdown`, not `MemoizedMarkdown`). Shiki output is cached by entry count (200), not bytes. | `packages/ui/src/components/markdown/` |
| Jump to message | Search and follow-up chips compute a turn index from data, grow the page count, then `scrollIntoView` through a `turnRefs` map. No message-level deep links exist. | `ChatDisplay.tsx` |

Upstream Craft Agents (v0.16.4, fully merged) has no paging, eviction or virtualization either, so
all of this is fork work.

## 3. Measurements

### Method

- A generator (`scripts/bench/make-long-session.ts`) writes sessions in the real on-disk format:
  100, 400 and 800 user turns (about 1.1k, 4.3k and 8.8k messages), code-heavy markdown, pasted and
  generated images, and a tool-result size mix fitted to a real long session (p50 0.4 KB, p90 4.5 KB,
  p99 25 KB). A "stress" variant adds ~5% tool results of 50–200 KB (the server's persisted cap is
  200,000 chars).
- A throwaway server (own config dir, loopback port, own token) serves them.
  `scripts/bench/probe-session-rpc.ts` speaks the real handshake and counts frame bytes;
  `scripts/bench/bench-server-hotpaths.ts` times persistence in process.
- Renderer: the Web UI built from `main` in headless Chromium, driven over CDP (heap after forced GC,
  DOM node count, renderer RSS, long tasks). The desktop app runs the same renderer code; Electron
  itself was not measured.
- The host was heavily loaded during the runs. **Treat times as relative.** Byte counts, heap, node
  and RSS figures repeated within about 0.2 MB.

### Server and wire

| Session | `session.jsonl` = open frame | First open | Server retained heap | Persist stall per flush |
|---|---:|---:|---:|---:|
| 100 turns | 2.97 MB | 139 ms | 3.1 MB | 38 ms |
| 400 turns | 9.29 MB | 246 ms | 9.4 MB | 75 ms |
| 800 turns | 18.47 MB | 496 ms | 18.8 MB | 210 ms |
| 400 turns, stress | 24.8 MB | 483 ms | 24.5 MB | 167 ms |

- **Bytes in a 400-turn open frame:** tool results 46%, text 15%, JSON keys and metadata 13%,
  `resizedBase64` 11%, tool input 10%, thumbnails 4%. Tool results over 8 KB are half of the
  tool-result bytes.
- **Tail window:** the last 50 turns are about **1.1–1.6 MB** however long the session grows (3.3 MB
  with large tool results); 8x smaller than a full open at 400 turns, 17x at 800.
- **Server RSS with N long sessions opened once:** idle 249 MB, 1 → 309 MB, 5 → 352 MB, 20 → 516 MB.
  About 11–12 MB per extra 9.3 MB session, never released.
- **No wire compression.** gzip of the fixture jsonl is about 3x smaller (indicative; the fixture's
  images are noise and its text is lorem).

### Renderer

| Scrolled fully to the top | Mounted turns | DOM nodes | JS heap | Renderer RSS |
|---|---:|---:|---:|---:|
| Baseline (tiny session) | – | 1.6K | 27 MB | 333 MB |
| 100 user turns | 200 | 32K | 59 MB | 455 MB |
| 400 user turns | 800 | 129K | 151 MB | 792 MB |
| 800 user turns | 1600 | 257K | 267 MB | 1.26 GB |

- **Opening is already cheap:** about 4–5K nodes and 35–52 MB heap regardless of length, thanks to
  the 20-turn first page. The cost arrives on **scroll-back**: about 0.6 MB RSS and ~160 DOM nodes
  per mounted turn, 13 s to 2 min to reach the top of these sessions, frames up to 0.7–1.2 s.
- **What the memory is:** in a typical session, DOM plus layout is **two thirds** of the heap
  snapshot (Shiki code tokens alone are 67% of nodes). In the stress session, 54 of 77 MB of heap at
  open is tool-result text the transcript only shows as a one-line preview.
- **Leaving a session frees the DOM but not the heap:** after five long sessions, heap stayed 91 MB
  above baseline (+8 MB to +45 MB per session).
- **Streaming scales with mounted turns:** main-thread script time per streamed delta was about
  0.2–0.3 s with 20 turns mounted, 0.9 s with 200 and 2.8 s with 800 (frames stalled up to 4 s).
  Reusing unchanged turn objects removed ~90% of `TurnCard` re-renders but only saved ~25%:
  `Markdown`, `ResponseCard` and the session list still re-render on every delta.
- **Images (estimate, not measured: the fixture's images are small):** a retina screenshot shown
  inline costs its base64 string (about 1.33x the file size) plus up to ~20 MB decoded. Thirty of them
  mounted would hold 100–150 MB of strings and up to ~600 MB of bitmaps.

### Where the memory and time go, ranked

1. Mounted DOM and layout, linear in how far back the user scrolled (renderer).
2. Per-delta re-render and markdown re-parse across every mounted turn (renderer CPU).
3. Full history on every open and stale reconnect (wire; the remote Web UI pays it as latency).
4. Retained messages, especially large tool results, of every session ever opened (renderer and
   server).
5. Whole-file rewrite on every persist (server event-loop stalls).
6. Full-size images as data URLs (renderer; large per item with real screenshots).

## 4. Options

| # | Option | Projected gain (from the measurements) | Cost and risk |
|---|---|---|---|
| A | **Two-way windowing of turns** (`@tanstack/react-virtual`) | DOM and per-delta cost stop depending on scroll depth: ~60 mounted turns ≈ 15K nodes, ≈ 35–60 MB RSS above baseline instead of 792 MB at 400 user turns (800 mounted turns); streaming cost stays near the 20-turn row | Scroll anchoring and height estimation, lost local state in unmounted turns, native Ctrl+F and select-all only see mounted turns, accessibility. Touches heavily-patched scroll code. Renderer-only |
| B | **Tail-first paged history** (`getMessages` with `tail`/`before`/`around`) | Open and stale reconnect: 9–18 MB → ~1.1–1.6 MB. Renderer heap and parse time follow | New optional RPC arguments; renderer must merge pages at turn boundaries; search and jump-to need server help. No file format change |
| C | **Stop storing and sending `resizedBase64`** (strip on write and on read) | 11% of a 400-turn frame, ~26% at 100 turns, up to half of a screenshot-heavy session; shrinks disk, server RAM, wire and renderer together | Needs a test that no backend (Claude, Pi, Codex) rebuilds model input from stored attachments. None found |
| D | **Images by preview**: the existing `file:readPreviewDataUrl` at ~720 px for inline images, full size only in the lightbox; `loading="lazy"`, `decoding="async"`, decoded-size cap | A 5 MB retina PNG becomes ~100–300 KB and ~2 MB decoded | Needs a server change: raise the preview clamp (today 256 px, always PNG), or add a ~720 px tier encoded as WebP/JPEG. It still goes through `validateFilePath` + `guardPath` before `thumbnailCache`. No new HTTP route. Lossy inline copy (annotation keeps the original path); send the aspect ratio to avoid layout shift |
| E | **Tool-output offload**: keep a head (~4–8 KB) plus a reference in the message; fetch the full text on expand | Tool results are 46% of bytes; in the stress session, 54 of 77 MB renderer heap | Changes `StoredMessage`; search, export, share viewer, branching and Pi/Codex replay must handle a truncated result. Biggest behaviour surface |
| F | **Renderer LRU of inactive sessions**: keep messages for the open sessions plus the last 2–3, drop the rest to metadata | Frees +8 to +45 MB heap per long session; heap stays flat across visits | Re-open refetch (cheap after B); races with running sessions and the stale-message merge rules in `atoms/sessions.ts` |
| G | **Server LRU unload** of idle sessions | Caps server RAM at the working set (20 sessions: +214 to +267 MB today) | Many synchronous readers of `managed.messages`; must pin sessions that are running, queued, persisting or delegated. Fix first the known bug where a metadata write on a cold session replays an orphaned queued message |
| H | **Append-only persistence** with compaction on idle | Removes the 75–210 ms stall and the 3–25 MB write per tool completion | Reader change; an older build reading an uncompacted file would see duplicate lines (rollback risk) |
| I | **Per-session event subscription** | Stops 200 KB tool results going to windows that aren't showing that session, and shrinks replay buffers | Protocol change across desktop, Web UI, CLI and messaging gateway. Subscribe calls `guardSession`; `createPrivatePushFilter` still runs at push time (Private can lock after subscribing); non-subscribers get only redacted metadata; cap subscriptions per connection |
| J | **`permessage-deflate` for remote clients** | ~3x fewer bytes on the Web UI path | Main-thread CPU per frame; no memory gain. Compression side channel (CRIME/BREACH-style: attacker-influenced tool output and secrets in one context): use `serverNoContextTakeover` and `clientNoContextTakeover`, compress only history/page responses above a threshold, never negotiate on loopback |
| K | **Cheap render fixes**: structurally shared `groupMessagesByTurn`, O(n) `isLastResponse`, `MemoizedMarkdown` for answer bodies, byte-bounded Shiki cache, find the remaining per-delta re-render | ~25% of streaming time measured for the first; the rest unmeasured | Low risk |
| L | `content-visibility: auto` on turns | Skips layout and paint offscreen | Doesn't reduce DOM or heap; scrollbar jitter. A stop-gap at best |

Considered and not recommended:

- **Windowing alone** fixes DOM and streaming but leaves the full-history fetch, the stale-reconnect
  resend and the retained heap. **Paging alone** fixes open but scroll-back still accumulates DOM.
  We need both, in that order.
- **`react-virtuoso`** has chat features built in, but it owns the scroller and item wrappers, which
  fights the existing Radix `ScrollArea`, fade mask and stick-to-bottom logic. **`react-window`**
  needs known sizes. A hand-rolled measurer would re-solve what `@tanstack/react-virtual` already
  handles (React 18.3 compatible, headless, `measureElement`, `scrollToIndex`).
- **A new HTTP route for session images** would be cache-friendly, but it needs its own token
  handling for the desktop app, the same path and Private-session guards as the RPCs, and
  `Cache-Control: no-store`, or the browser cache keeps Private images after lock. Option D gets most of the gain with no new trust boundary. Revisit only if
  remote image latency still hurts.
- **A rendered-markdown cache** holds large element trees. It is only worth it once windowing makes
  re-mounting common, and then it must be byte-bounded and cleared on Private lock.

## 5. Recommendation

**Bound what is mounted, then bound what is fetched, then bound what is kept.**

1. Window the turn list with `@tanstack/react-virtual` on the existing scroll viewport, keeping the
   current stick-to-bottom code, `TurnFrame` and expanded-state storage.
2. Load history tail-first from the server in pages that align with turn boundaries, and evict
   pages far from the viewport.
3. Stop carrying dead or oversized payloads: drop `resizedBase64`, show image previews inline, and
   later move large tool output behind an on-demand fetch.
4. Add LRU policies for sessions that aren't open, in the renderer first and on the server later.

### Expected gains

| Scenario | Today | After phases 0–2 |
|---|---|---|
| Open a 400 / 800-user-turn session (bytes) | 9.3 / 18.5 MB | ~1.1–1.6 MB (less again once `resizedBase64` is gone) |
| Stale reconnect, per open or running session | full history | ~1.1–1.6 MB tail |
| Renderer RSS scrolled to the top: 400 user turns (800 mounted) / 800 user turns | 792 MB / 1.26 GB | ~370–390 MB either way (baseline + ~35–60 MB window) |
| DOM nodes, same | 129K / 257K | ~15K |
| Script time per streamed delta with deep scroll-back | 0.9–2.8 s | near the 20-turn figure (0.2–0.3 s under load), less after K |
| Heap after visiting five long sessions | +91 MB | bounded by the LRU size (2–3 sessions' tails) |
| Server RSS, 20 sessions opened once | +267 MB | unchanged until phase 3 (G) |

These are projections from the measured per-turn and per-byte costs, not measurements of a built
prototype. Phase 1 must re-run the bench to confirm them.

### Phased plan

Each phase ships on its own and is reversible without touching stored sessions.

**Phase 0: quick wins (renderer + small server changes). Low risk.**
- C: strip `resizedBase64` when storing the user message, and on read for existing files. Test on
  Claude, Pi and Codex that a branched or resumed session still sends images correctly.
- D: raise the preview RPC's 256 px clamp or add a ~720 px WebP/JPEG tier; inline `image-preview`
  blocks use it with
  `loading="lazy"`/`decoding="async"`; full size on click. Send the aspect ratio with the preview.
- K: structurally shared `groupMessagesByTurn`, O(n) `isLastResponse`, `MemoizedMarkdown` for the
  answer body, byte-bounded Shiki cache. Run one React Profiler pass to find the remaining per-delta
  re-renders (`Markdown`, `ResponseCard`, `SessionItem`).

**Phase 1: windowing (renderer only).**
- Replace "grow `visibleTurnCount`" with a virtualizer over all loaded turns, overscan ~10 turns,
  measured heights cached by turn key, estimates by turn kind and text length.
- Keep the streaming last turn mounted and out of the height cache until it completes; when the user
  is stuck to the bottom it stays pinned.
- Jump-to becomes `scrollToIndex(index, { align: 'center' })` for search matches and follow-up
  chips, which removes today's double-rAF plus 80 ms retry. Any future deep link into history
  (from the Mapped view, notifications or `muskeghub://` links) must resolve to a message id and then
  an index, never to a DOM id.
- Accessibility: `role="log"` on the transcript, `aria-setsize`/`aria-posinset` on mounted turns,
  keep focus on a mounted turn when the window moves, and make "earlier / later messages" a real
  button.
- Find: route Ctrl+F (and Cmd+F) inside the chat to the existing data-driven in-app search, which
  already covers the full message list. Copy of a selection that spans unmounted turns is a known
  limitation; "Copy conversation" stays data-driven.
- Ship behind a renderer kill switch for one release (fall back to today's pagination), since scroll
  regressions are the likely failure.
- Exit check: a scroll regression test (Playwright or the CDP harness) for open-at-bottom,
  scroll-to-top, jump-to-match, expand/collapse above the viewport and streaming while scrolled up.

**Phase 2: paged history (server + renderer).**
- `sessions:getMessages(id, { tail?: turns, before?: messageId, around?: messageId })`. No arguments
  means today's full response, so older clients keep working. Pages never split a `turnId`. The
  response carries `hasMore`, the total turn count (for the scrollbar estimate) and the header fields
  the renderer already uses (`lastFinalMessageId`, token usage).
- Open and stale reconnect fetch the tail (~50 turns). Scrolling up fetches the next page; the
  virtualizer keeps its anchor while it is prepended. Pages more than ~200 turns from the viewport are
  dropped from the atom and fetched again if needed.
- Search moves server-side for unloaded history: `sessions:searchContent` (which already reads the
  file) returns message ids, then `around` loads that page and `scrollToIndex` lands on it.
- F: renderer LRU. Keep full messages for open panels plus the last 2–3 sessions; reduce the others
  to metadata. A running session keeps at least its tail.
- Everything that assumes the whole array is in the renderer must be audited: unread and status
  (header fields, fine), branching (server-side), export and share (server-side), "copy
  conversation" (make it a server call).

**Phase 3: server-side bounds, as needed after re-measuring.**
- E: tool-output offload (head plus reference in `StoredMessage`, full text in the existing
  `long_responses/` folder, fetched on expand). Ship the reader one release before the writer.
- H: append-only persistence with compaction on idle and close. Ship the tolerant reader one
  release before the writer so a rollback can still read files.
- G: server LRU unload of idle sessions, pinning anything running, queued, persisting or delegated.
- I and J for the remote Web UI: per-session event subscription, then `permessage-deflate` above a
  size threshold.

### Compatibility

- **Stored sessions:** phases 0–2 don't change the file format. Stripping `resizedBase64` on read is
  in memory only; files lose the field only when next rewritten, and nothing reads it. Phase 3 (E, H)
  changes the format and follows the reader-first rule above.
- **Older clients and servers:** every new RPC argument is optional. A client that doesn't send `tail`
  gets the full history as today. A new client talking to an old server also gets the full history
  (`tail` is ignored) and treats a missing `hasMore` as complete.
- **Access checks:** `tail`/`before`/`around`, the expand-tool-output fetch and a server-side "copy
  conversation" all go through `guardSession` (Private lock). Message ids and tool-output references
  are looked up inside that session only, never turned into paths. Today `sessions:getMessages`
  checks Private but not that the session belongs to the caller's workspace, and
  `sessions:searchContent` trusts the client's `workspaceId`; the new paths should add the workspace
  check (this matches the open question on workspace scoping of project RPCs).
- **Backends:** Claude, Pi and Codex keep their own model context; the transcript paging is a view
  concern. Phase 0 tests the one place that could rebuild model input from stored attachments.
- **Upstream merges:** upstream has nothing in this area. To keep merges easy, put new logic in new
  files (a `useTurnWindow` hook and a history-page helper in `server-core`) and keep the edits to
  `ChatDisplay.tsx`, `atoms/sessions.ts` and `SessionManager.ts` to small call-site changes.
- **Private sessions:** any new cache (previews, pages, LRU) must be cleared by the existing Private
  lock path, as `lib/cached-loader.ts` already is.

### Risks

| Risk | Mitigation |
|---|---|
| Scroll jumps when heights change above the viewport (images, expansion, width change) | `@tanstack/react-virtual` scroll adjustment on size change; aspect ratios sent with previews; regression test |
| Prepending a page while the user reads | Anchor to the first visible turn key, not to `scrollTop` |
| Streaming turn resizing every 50 ms | Not measured until complete; pinned when stuck to the bottom |
| Native find and select-all only see mounted turns | Route Ctrl/Cmd+F to the in-app search; data-driven copy |
| Screen readers lose unmounted turns | `role="log"`, set size and position, focus management, explicit load buttons |
| Lost in-turn state (open popovers, drafts, diagram zoom) on unmount | Lift what users notice into the existing per-turn state store; accept the rest for far-away turns |
| Jump into history that isn't loaded yet | Always id → server `around` page → index; never DOM lookup |
| A page response in flight when Private locks refills cleared atoms | Drop page and search-around responses for sessions locked since the request (generation counter) |
| Server-side search logs more user queries | Log query length, not text, when search moves server-side |
| Projection doesn't hold | Phase 1 and 2 exits re-run the bench; stop or adjust before phase 3 |

## 6. Open questions for the user

1. Approve the phase order (0 → 1 → 2, then decide on 3 after re-measuring)?
2. Window size and LRU sizes: start with ~60 mounted turns, ~50-turn pages and 2–3 cached sessions?
3. Is routing Ctrl/Cmd+F to the in-app search acceptable in the chat view?

## 7. Reproduce

```bash
# Generate the fixture (only overwrites a folder that carries its .bench-fixture marker)
bun scripts/bench/make-long-session.ts --out /path/to/fixture --sizes 100,400,800,400s

# Throwaway server: separate HOME and config dir, loopback port, own token
env HOME=/tmp/bench-home CRAFT_CONFIG_DIR=/path/to/fixture CRAFT_SERVER_TOKEN=bench-token \
  CRAFT_RPC_HOST=127.0.0.1 CRAFT_RPC_PORT=9311 bun run packages/server/src/index.ts

# Frame sizes, per-category split, server RSS, reconnect
bun scripts/bench/probe-session-rpc.ts --url ws://127.0.0.1:9311 --token bench-token \
  --workspace <workspace-id> --pid <server-pid> --list --reconnect --sessions <session-ids>

# Persistence cost and retained heap, in process
bun scripts/bench/bench-server-hotpaths.ts /path/to/fixture/workspaces/bench/sessions <session-id>
```

Renderer numbers came from a CDP harness against the Web UI. It is not committed; phase 1 should
turn it into a repeatable scroll and memory regression test.
