# Bigin Copilot — full plan and handoff

Written 2026-12-18 for a new Claude session. Read this whole file first. It is self-contained, but it names the files to read for detail. Anything marked **DECISION** or **TO VERIFY** has not been settled or checked.

## 0. What we are building

**Bigin Copilot** is a Chrome side-panel extension. A developer opens a running BiginClient page, clicks elements, describes a change in chat, and a local Claude Code process edits the real files in their BiginClient checkout. The page reloads through the dev server Bigin Studio already runs.

It is the Bigin equivalent of the parent team's products:

| Parent team (Zoho CRM codebase) | Ours (Bigin codebase) | State |
|---|---|---|
| Release Studio (Electron app: clones repo, runs Lyte build + dev server, local HTTPS API) | **Bigin Studio** | Exists, installed by teammates. **Has no local API.** |
| RadiX (per-project Node server that drives `claude -p`, plus Chrome extension + native-messaging launcher) | **Copilot server + launcher + Bigin Copilot extension** | Extension exists (UI done, chat unconnected). Server and launcher do not exist. |

The parent team's RadiX is the reference design. It lives at `/Users/afreedh-24057/RadiX` (read only for us; see section 9).

## 1. State of the work today

### Folders
- `/Users/afreedh-24057/Documents/Developer tools/bigin-studio/bigin-studio-app/bigin-studio` — **Bigin Studio** repo (Electron, plain CommonJS, no bundler/framework/TypeScript). Read its `CLAUDE.md` before touching it.
- `/Users/afreedh-24057/Documents/Developer tools/bigin-studio-chat/bigin-studio-chat-app` — **this folder**. Contains `README.md`, `PLAN.md` and `extension/` (the Chrome extension). All new Copilot code goes here.
- `/Users/afreedh-24057/Documents/Developer tools/bigin-studio-chat/bigin-studio-chat-website` — empty. Possible home for the installer/landing page (see section 7).
- `/Users/afreedh-24057/RadiX` — parent team's product. Reference only.

### Done in the extension (already in `extension/`)
- Copied from the old "Bigin Lens" project (`~/Downloads/bigin-lens`, since deleted).
- **BSL removed** (the "Bigin Studio Language" generator and `compiler/` were judged not feasible). What remains: a plain-markdown **brief for Claude** built in `lens.js` (`briefFor`) from the user's list of changes.
- **Renamed** to "Bigin Copilot" in all user-visible strings. Internal names were kept on purpose: `LensChat`, `window.__biginLens`, `data-lens-*` attributes, `lens.js`, port name `'lens'`, `localStorage` key `lens-theme`, shortcut Alt+Shift+L.
- **Default tab is Chat** (`extension/panel.js`, `ui.tab: 'chat'`).
- Extension files: `manifest.json` (MV3, permissions `activeTab`, `scripting`, `sidePanel`; host permissions `http://*/*`, `https://*/*`), `background.js` (opens side panel; fetches page stylesheets), `lens.js` (page-side engine: picker, edits, previews, brief), `panel.js` / `panel.html` / `panel.css` (side panel UI: Chat, Design, Changes tabs), `chat.js` (the stub), `icons.js`.

### The seam: `extension/chat.js`
```js
window.LensChat = {
  connected: false,
  async send({ messages, context, onToken }) { throw new Error('not connected'); },
  // optional: async save({ route, brief }) {}
};
```
- `messages`: `[{ role: 'user'|'assistant', text }]`.
- `context`: `{ route, selected, changes, brief }` (`brief` is the full markdown implementation brief).
- `onToken('partial text')` streams text into the chat. Return a string or stream and return nothing. Throw `Error` to show it in chat.
- `panel.js` calls it at the send handler (search `LensChat.send`), and shows chat as enabled when `LensChat.connected` is true. "Move to chat" puts the brief into the draft. "Save changes" calls `LensChat.save` if defined, else copies the brief.

### Not done
Everything below sections 3–7: the Bigin Studio API, the Copilot server, the launcher, the installer, the extension wiring, tests.

## 2. Architecture

```
Bigin Studio (Electron)                          Chrome
 ├ ProjectSessionRegistry (memory only)           ├ BiginClient page tab
 ├ ServiceManager → Lyte Server (3000–3005)       └ side panel: Bigin Copilot (Chat / Design / Changes)
 └ NEW studio-api (loopback)                            │ native messaging        │ fetch + SSE
     ~/.bigin-studio/runtime.json                       ▼                         ▼
     ~/.bigin-studio/projects.json              copilot-launcher ──spawns──► Copilot server (one per project)
     /api/v1/projects…   ◄── reads, and starts services ──────────────────────  127.0.0.1:4545+, token
                                                                                  │
                                                                                  ▼
                                                   claude -p (stream-json), cwd = <project>/webapps/BiginClient
```

Three processes besides Chrome:
1. **Bigin Studio** — exists; gains a small API (phase 1).
2. **Launcher** — a short-lived Node program Chrome starts for each native-messaging message; it reads Studio's files and starts Copilot servers.
3. **Copilot server** — a plain Node process, **one per project**, with no window. Started by the launcher, detached. Not a second app users install or open.

**DECISION (assumed, confirm):** Copilot server is a *separate process* (as RadiX does), installed by a one-line installer, not embedded in Bigin Studio. Reasons: it works without Studio's window, chat changes don't go through Studio's mandatory-update and signing pipeline, one project's crash can't take down Studio. The alternative (embed in Studio's main process behind an "Enable Bigin Copilot" button) is simpler to install but couples release cycles and only works while Studio is open.

## 3. Phase 1 — Bigin Studio local API (repo: `bigin-studio`)

Today Studio has **no HTTP server**, no state files other apps can read, and its project registry is in memory only (`lib/project-session-registry.js`). The recent list is `recent-projects.json` in Electron userData (max 9, `lib/project-manager.js`).

### Files Studio writes (mirrors Release Studio's `~/.release-studio/`)
Directory: `~/.bigin-studio/` (**DECISION**: a new home-directory folder, because the launcher must find it without knowing Electron's userData path; override with env `BIGIN_STUDIO_DIR` for tests).
- `runtime.json` — `{ "pid": <number>, "baseUrl": "http://127.0.0.1:<port>", "token": "<48 hex>", "version": "<studio version>" }`, written on startup, mode `0600`, removed on clean quit. Readers must check the PID is alive (stale files exist; RadiX does this).
- `projects.json` — `{ "version": 1, "projects": [{ "id", "name", "path", "biginClientPath", "lastOpenedAt" }] }`. `id` should be stable across restarts. The registry's UUID is regenerated each run, so derive a stable id (e.g. hash of the canonical path) or persist it. Include only managed projects (existing directory containing `.git`, see `ProjectManager.isManagedPath`).

**DECISION:** transport. Release Studio uses HTTPS with its own self-signed cert, which clients pin. Node has no built-in cert generator, so for us **loopback HTTP + bearer token from `runtime.json` (0600)** is simpler and enough, since we control both ends. Pick one and record it.

### API (versioned, JSON, all require `Authorization: Bearer <token>`, bind `127.0.0.1` only, check `Host`)
- `GET /api/v1/projects` → list from the registry plus `projects.json`.
- `GET /api/v1/projects/:id` → `{ id, name, path, biginClientPath, current_branch, live_server_running, live_server_port, live_server_hosts, services }`.
- `GET /api/v1/projects/:id/processes` → service runs: `[{ operation, status, created_at }]` (status values: `running`, `completed`, `failed`, `cancelled`, `timed_out`).
- `POST /api/v1/projects/:id/actions/processes` with `{ "type": "lyte-server" | "dev-script", "action": "start" }` → start only (never stop/restart through this API in v1). `409` when already running is fine.
- `GET /api/v1/ping` → `{ ok, version }`.

### Rules that must hold (from Studio's `CLAUDE.md` and existing code)
- Reuse existing managers and handlers; do **not** duplicate process logic. Relevant code: `lib/project-session-ipc.js` (`projectSession:startServices`, `startServer`, `stopServer`), `lib/legacy-project-ipc.js` (`managerFor`, `resolveProject`), `lib/service-manager.js` (Lyte on first free port 3000–3005), `lib/port-allocator.js`.
- Resolve projects only through `registry.assertUsable(id)`; never accept a raw path from a client.
- Refuse mutating calls once shutdown has begun (`legacy.isShuttingDown()`), as the IPC layer does.
- Add a step to the quit coordinator (`main.js`, `createQuitCoordinator` steps) that closes the API server and removes `runtime.json`.
- Mandatory-update gate: the API must refuse to start services while an update is required (see `ALLOWED_WHILE_BLOCKED` in `lib/update-manager.js`).
- New `lib/*.js` and test files must be added to the `test` script in `package.json` (explicit list, no glob). `build.files` already ships `lib/**/*`.
- Tests: unit tests with injected dependencies (see `test/project-session-ipc.test.js` for the pattern). No real network to Anthropic.
- Release: bump `package.json` version and `.github/RELEASE_NOTES.md` together (metadata block with `updateType`, `minimumSupportedVersion`); use the existing `update_release` skill. **Ship this Studio release before announcing Copilot** (teammates have the old Studio).

### TO VERIFY (discovery task, do first)
How a BiginClient page loaded from the local dev server identifies itself, so the launcher can match a tab to a project: e.g. page host `bigin.localzoho.com` (used in Studio's `CLAUDE_STARTUP_PROMPT`) and the address its scripts load from (the Lyte server port). Release Studio reads `FingerPrint.primaryCdnUrl` from the CRM client's `app.js`; find the Bigin equivalent. Until verified, the fallback is a manual project picker in the panel.

## 4. Phase 2 — Copilot server (this folder: `server/`)

Zero npm dependencies, plain Node ≥ 18.3, ES modules (match RadiX), `node --test` tests. Reference: `/Users/afreedh-24057/RadiX/src/server.js`, `src/claude.js`, `src/chat.js`, `src/proc.js`, `bin/radix.js`.

### Process model
- CLI: `copilot-server <projectDir> [--port 4545] [--no-open] [--claude-bin claude] [--model m] [--mode ask|plan|auto]`. Listens on `127.0.0.1`, first free port from 4545 (up to 20 tries). Working directory for Claude: `<projectDir>/webapps/BiginClient`.
- One long-lived `claude -p` process per chat, spawned lazily, respawned with `--resume <sessionId>` so killing it never loses the conversation. Use a tree-killing spawn (detached process group) like RadiX's `spawnTree`.
- Arguments (verified from RadiX `src/claude.js` `ensureProc`): `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --append-system-prompt <prompt>`, plus optional `--permission-mode`, `--model`, `--resume`, `--add-dir`, `--mcp-config`.
- **stdin** user message: `{"type":"user","message":{"role":"user","content":<string|blocks>},"parent_tool_use_id":null,"session_id":"<id or ''>"}`.
- **stdout** is newline-delimited JSON: `system` (session id), `stream_event` (`content_block_delta` → `text_delta` for streaming), `assistant` (blocks incl. `tool_use`), `user` (tool results), `result` (turn end, cost), and `control_request` with `request.subtype === 'can_use_tool'` for permission asks.
- Permission answer on stdin: `{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{...allow/deny payload...}}}`. **TO VERIFY** the exact allow/deny payload shape against RadiX `src/claude.js` (`handleControlRequest`, around line 638; `answer`/`write` around lines 344–348) before coding.
- Uses the user's own Claude Code login. **No API key is stored or asked for.** Detect "not installed" and "not signed in" (RadiX's `AUTH_RE` and `src/assistants.js`) and surface a clear message.

### System prompt (append) should say
Work only inside the BiginClient checkout; follow the repo's `CLAUDE.md`/`AGENTS.md`/`.claude/` rules (Studio already ships a startup prompt that says this — see `CLAUDE_STARTUP_PROMPT` in `bigin-studio/lib/project-manager.js`; reuse its rules section); make surgical changes only; reuse existing components; ask when unsure; visible text through i18n (`I18n.getMsg`, `{{getI18n(key)}}`, `//No I18N`); new clickable elements get `data-zcqa`; the page currently shows `<url>`. Also keep the "How to find things" guidance from `lens.js` `briefFor` (router.js / `Lyte.Router.registerRoute`, `tag-name="zt-…"`, `Lyte.Component.register`).

### HTTP API (all except `/api/pair` need header `x-copilot-token`, and `GET /api/events` takes `?t=`)
- `GET /api/ping` → `{ ok, version }`
- `GET /api/state` → full state (chat log, settings, project, preview URL)
- `GET /api/events` → Server-Sent Events; first event is `{channel:'hello', state}`; ping comment every 25 s
- `POST /api/chat/send` → `{ text, elements?, design?, brief?, images?, files?, page?, now?, sent? }`; `409` if Claude is still working
- `POST /api/chat/stop`, `POST /api/chat/new`, `POST /api/chat/retry`
- `POST /api/chat/answer` → answers a pending `can_use_tool` (Allow / Always allow / Deny)
- `POST /api/chat/settings` → model, mode
- `GET /api/pair` → returns the token; allowed only for the extension (see section 6)
- `POST /api/locate` (optional v2) → picked element → likely source files (RadiX `src/locate.js` greps git-tracked files; tune for Lyte `.html/.js/.css`)

### Context handling
- `brief` and `elements` from the panel are attached to the user message as text. Cap sizes (RadiX: ≤ 10 elements, ≤ 20 images). Validate and sanitize everything from the extension.
- Page text may contain CRM data: provide a **redaction option** (default on for text nodes not selected by the user) and tell the user what is sent.

### Safety on the working tree
- Default permission mode: ask for edits to apply and commands to need approval; never default to bypass modes.
- v2: restore points / per-file discard, as RadiX's Changes tab does (git-based).

## 5. Phase 3 — Launcher (this folder: `launcher/`)

Chrome native messaging host. Chrome starts it per message over stdio (4-byte length-prefixed JSON) and closes it after the reply. Reference: `/Users/afreedh-24057/RadiX/bin/radix-launcher.js`, `src/launcher.js`.

Messages (mirror RadiX): 
- `hello` → `{ version, node }`
- `suggest` → folders to offer: Studio's projects (from `~/.bigin-studio/projects.json`; if `runtime.json` is alive, enrich with `GET /api/v1/projects/:id`: live port, branch, services) plus projects started from Copilot before (`~/.bigin-copilot/recent.json`)
- `start { dir, url }` → spawn `node server/bin/copilot.js <dir> --no-open --port N [--url]` detached, log to `~/.bigin-copilot/logs/<hash>.log`, `unref()`; guard against double-start for the same dir
- `log { dir }` → tail of that log
- `studio-start { dir }` → `POST /api/v1/projects/:id/actions/processes` for the services; the **only** write the extension can cause on Studio; resolve the project id from Studio's own list by folder, never from the request
- `assistants` → is `claude` installed and signed in
- `latest`, `update` → version check / run installer (phase 5)

Native host name, e.g. `com.bigin.copilot`. The host manifest's `allowed_origins` must contain the extension's exact origin (see ID note below). Manifest path: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.bigin.copilot.json` (and other Chromium browsers if wanted). macOS first; Windows later if needed.

**Stable extension ID:** an unpacked extension's ID depends on its folder path. Add a `"key"` to `extension/manifest.json` so the ID is the same on every teammate's machine; otherwise `allowed_origins` and the pairing Origin check will not match. Generate the key pair once, keep the private key out of the repo.

## 6. Security (non-negotiable)

- Both the Studio API and Copilot server bind **127.0.0.1 only**. Any website can call localhost, so authentication is mandatory.
- Studio API: bearer token from `runtime.json` (0600). Copilot server: random 48-hex token per server start (RadiX pattern), compared in constant time.
- Reject any request with an `Origin` other than the server's own, **except** `GET /api/pair` from `chrome-extension://<our id>` with a custom header (`x-copilot-pair: 1`) — the one way the panel obtains the token. Check `Host` against `127.0.0.1:<port>` / `localhost:<port>`.
- The extension never stores the Studio token; only the launcher reads `runtime.json`.
- Redact errors sent to the panel (no absolute paths, no credentials) as Studio's IPC layer does (`redact` in `lib/project-session-ipc.js`).
- Never log tokens. Never accept a project path from the extension except through the launcher's `suggest`/`start` allowlist (folders that exist in Studio's list or were started before).
- Tighten extension host permissions if possible (currently `http://*/*`, `https://*/*`).

## 7. Phase 4–5 — Extension wiring, installer, rollout

### Extension (`extension/`)
- `chat.js`: implement `LensChat.send` with `fetch` to the server and an SSE reader (`EventSource` or fetch stream) that maps `content_block_delta` text to `onToken`; implement `save` to post the brief; set `connected` after a successful `/api/ping`.
- `manifest.json`: add `nativeMessaging` and `storage`; add the stable `key`.
- `background.js` or panel: native-messaging calls (`chrome.runtime.sendNativeMessage('com.bigin.copilot', …)`).
- `panel.js` additions: connection/setup screen (is Claude installed/signed in; is Studio running; is the dev server up, with **Start project services**); project picker/status in the header; permission cards (Allow / Always allow / Deny); Stop button; tool-use activity lines (edited files); "New chat"; settings (mode, model, redaction toggle).
- Keep the Design tab and "Move to chat". Sending a message should also include `context.brief` when there are changes.

### Installer and distribution
- One command, hosted at an internal URL (**DECISION**: where; candidates: the existing `bigin-studio.onslate.in` site, a GitHub release asset; the empty `bigin-studio-chat-website` folder could hold a landing page): `curl -fsSL https://<host>/bigin-copilot/install.sh | bash`.
- Installer: checks Node ≥ 18.3 and `claude` on PATH; downloads the Copilot folder into `~/BiginCopilot` (keeps `~/BiginCopilot.previous` on update); writes `~/.bigin-copilot/launcher.sh` and the native-host manifest; prints the `extension/` path and copies it to the clipboard; never replaces a folder that is not ours. ASCII-only script (RadiX checks this).
- Unpacked extension must be loaded by hand (**Load unpacked**) until it is published on the Chrome Web Store.
- Update path: panel checks a version endpoint and offers "Update to X", which runs the installer in the background.

### Rollout order
1. Ship Bigin Studio release containing the API (teammates already have Studio; it updates through the in-app updater).
2. Publish installer + Copilot bundle.
3. Announce: requirements (macOS, Chrome, Node ≥ 18.3, Claude Code installed and signed in, Studio ≥ X), the install command, the three setup steps, and **what leaves the machine** (page text and file contents go to Claude).

## 8. Testing

- Studio: unit tests for the API with fake registry/managers; test that mutating calls are refused during shutdown and required update; add files to the `npm test` list; run `npm test`.
- Copilot server: unit tests with a **fake `claude` executable** (a Node script that emits canned stream-json, including a `can_use_tool` request) via `--claude-bin`. Cover: send→stream→result, permission allow/deny, interrupt, `--resume` after the process dies, token/Origin rejection, 409 on concurrent send, SSE `hello`.
- Launcher: unit tests for the native-messaging framing and for `suggest` against fixture `projects.json`/`runtime.json` (including a stale PID).
- Extension: syntax-check every file (`node --check`); manual end-to-end in Chrome: load unpacked, open a BiginClient page, pair, send a message, approve an edit, see the page update. No automated Chrome test exists yet.
- Never call the real Anthropic API in automated tests.

## 9. Constraints, risks, and open questions

**Open decisions (ask the user before building the affected part):**
1. **Can we fork/reuse RadiX's code?** It is the parent team's internal product (package.json says MIT, but get their agreement). If yes, phases 2–3 shrink to an adapter replacing `src/releasestudio.js` and the CRM-specific parts. If no, write from this plan; copy the *design*, not the code. **Do not copy RadiX files without an answer.**
2. Separate process vs embedded in Studio (section 2). Assumed: separate.
3. Studio API transport (HTTP + token vs HTTPS + pinned cert) and the `~/.bigin-studio/` location.
4. Where the installer/bundle is hosted.
5. Customer-data policy: page text from BiginClient may include CRM records and goes to Claude. Needs an explicit yes, and a redaction default.
6. The name "Copilot" is a Microsoft/GitHub trademark. Check with brand/legal before release.

**Risks:**
- Port clashes: Studio's Lyte server (3000–3005), the Copilot server (4545+), and Release Studio (if also running). Allocate through Studio's `port-allocator`, and let the Copilot server auto-pick.
- The agent and the user both edit the working tree; Studio's Git panel must refresh after Claude's edits, and commit/pull should be discouraged while a turn is running.
- Native messaging needs per-machine setup; the installer is part of the product, not an extra.
- Chrome extension ID changes if the key is missing or the folder moves.
- Page→project matching (section 3, TO VERIFY) may need a manual picker as the first version.
- `locate` heuristics are tuned for Zoho CRM's client, not Lyte/Bigin.

**Out of scope (v1):** Windows/Linux, Chrome Web Store publishing, GitHub Copilot support (RadiX also drives the Copilot CLI; we do not), library linking, connectors, compare/snap previews, usage dashboards, auto-update of Studio from Copilot.

## 10. Definition of done (v1)

A teammate with Studio ≥ X, Node, and a signed-in Claude Code can: run the install command; load the extension; open a BiginClient page; see the right project and its dev-server status in the panel; press Start; send "change the label of this button to Save" after picking it; approve the edit; and see the Lyte build reload the page with the change — with no terminal use beyond the install command, no API key typed anywhere, and Studio's own quit/shutdown still leaving no stray processes.

## 11. Suggested order of work (for the next Claude)

1. Read `bigin-studio/CLAUDE.md`, this file, `extension/chat.js`, `extension/panel.js` (chat sections), and `RadiX/src/claude.js` + `src/server.js` (reference only).
2. Ask the user the open decisions in section 9 (at minimum #1 and #3).
3. Discovery: the page→project identification (section 3 TO VERIFY) and the `can_use_tool` payload shapes.
4. Phase 1 (Studio API) with tests → release notes → stop and let the user cut the release.
5. Phase 2 (server) against a fake `claude`; then against the real CLI manually.
6. Phase 4 chat wiring first (works with a manually started server), then phase 3 launcher, then the installer.
7. Do not push, publish, or release anything without the user's explicit go-ahead.
