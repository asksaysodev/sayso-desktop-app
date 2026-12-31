# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository. It is self-contained: each repo under `~/Desktop/Sayso/` carries its own `CLAUDE.md`, and there is no workspace-level one.

## What Sayso is, and where this repo sits

Sayso is an AI-powered sales coaching desktop app. It captures both sides of a live sales call, transcribes audio in real time via AssemblyAI, detects buying signals and objections by embedding similarity, and delivers coaching insights through the OpenAI Assistants API into a floating overlay. **This repo is the desktop app** — the capture, streaming and overlay client. Everything server-side (embedding, signal matching, insight generation) lives in `server/`.

`~/Desktop/Sayso/` is a plain folder holding several independent repos side by side — **not** a monorepo. No shared build, no shared `node_modules`, no cross-repo paths. Resolve every path against the repo you were invoked in:

| Folder | Repo (`asksaysodev/…`) | What it is |
|---|---|---|
| `sayso-desktop-app/` | `sayso-desktop-app` | **This repo.** Current Electron desktop app. |
| `server/` | `sayso-backend` | Express API + WebSocket ingest. |
| `sayso-web-app/` | `sayso-web-app` | Web app — dashboard, account, admin, checkout. |
| `sayso-landing/` | `sayso-landing` | Marketing site. |
| `client/` | `sayso-frontend` | **Superseded** earlier desktop-app repo. Don't edit unless asked. |

Two traps worth knowing: source here lives at the repo **root** (`src/`, `electron/`) — there is no `client/` prefix, even though Linear tickets sometimes still say "Repo: sayso-frontend (client)" out of habit. And "prospect" means two different things — see Audio pipeline below.

## Commands

```bash
npm run dev                 # Vite dev server + tsc for electron + launch Electron
npm run build               # Vite production build (dist/)
npm run build:staging       # Vite build against .env.staging
npm run build:electron      # tsc -p tsconfig.electron.json (electron/*.ts → electron/*.js)
npm run rebuild-native      # node-gyp rebuild of the native audio addon (arm64)
npm run rebuild-native-x64  # same, x64
npm run rebuild-native-both # both arches (what `package` uses)
npm run package             # native + electron tsc + vite build + electron-builder, no publish
npm run package:staging     # same via build.staging.js
npm run fresh-export        # clean + full production build + notarize + GitHub draft release
npm run fresh-export:staging
npm run clean               # rm dist/ release*/ caches electron/native-audio/build
npm run kill-port           # free port 5173
```

**Tests:** `npm test` runs Node's built-in runner over `test/*.test.mts` (Node 22.18+ for TypeScript type stripping). Tests live in `test/`, outside `electron/`, so `tsconfig.electron.json` never compiles them into the app. They import the `.ts` source directly, so keep the logic under test in small modules with no Electron imports (`electron/utils/transientErrors.ts` is the pattern). A bug fix comes with a test that fails without the fix. There is no lint script: TypeScript is the other static check (`npx tsc -p tsconfig.electron.json --noEmit` for main/preload, `npx tsc -p tsconfig.json --noEmit` for the renderer). Both are at zero errors.

**CI:** every PR runs the `Validate` check (`.github/workflows/ci.yml`: both typechecks plus `npm test`), and it is required by the repo ruleset. It never builds native modules or packages the app.

**Cue is currently the only feature.** `coachFeature` has no second value, so any `coachFeature === 'recall'`-style comparison is unreachable and TypeScript will flag it. Don't add such branches speculatively.

After changing anything in `electron/*.ts`, run `npm run build:electron` — Electron loads the compiled `electron/main.js`, not the `.ts`.

## Build/runtime layout you need to know

- `package.json` `main` is `electron/main.js` — a **build artifact**. All `electron/**/*.js` and `.js.map` next to a `.ts` file are gitignored compiler output. Never edit them.
- **Why they sit next to the source:** `tsconfig.electron.json` sets `outDir` *and* `rootDir` to `electron`, so `tsc` emits each file beside its `.ts` rather than into a separate `dist/`; `sourceMap: true` adds the `.js.map`. Node can't require a `.ts`, so the emitted `.js` is what actually runs. Expect a `.js` + `.js.map` pair for every `.ts` in `electron/` — that's normal, not stray build junk.
- Exceptions — these are **hand-written JS with no `.ts` source**, and are tracked in git: `electron/streaming/*.js`, `electron/native-audio/index.js`, `electron/mic-activity/index.js`, `electron/audioQueue.js`.
- The `.gitignore` rules are **per-directory**, one pair of lines per TS folder (`electron/utils/*.js` + `*.js.map`, and the same for `audio/`, `auth/`, `permissions/`, `shared/`, plus `electron/*.js` at the top level). Consequence: **`electron/streaming/` has no ignore rule at all**, deliberately, because its `.js` files are the hand-written ones. So adding a `.ts` to `electron/streaming/` emits an *untracked* `.js` that is indistinguishable from the tracked hand-written ones — easy to commit by accident, after which the stale committed `.js` is what Electron loads. New files in `electron/streaming/` therefore stay hand-written CommonJS `.js`, matching the rest of the folder. If you do add a `.ts` there, add **exact-path** ignore lines for its `.js` and `.js.map` — never an `electron/streaming/*.js` glob, which would silently swallow the next hand-written file someone adds.
- The renderer is a **multi-entry Vite build**. Each window has its own HTML file at the repo root, listed in `vite.config.ts` `rollupOptions.input`, mapped to a folder under `src/`:

  | HTML entry | `src/` folder | Window |
  |---|---|---|
  | `splash-window.html` | `src/splashWindow/` | Login / MFA / permissions / update prompt |
  | `tray-menu.html` | `src/trayMenu/` | Custom tray popover (the app's primary UI) |
  | `coach-window.html` | `src/coachWindow/` | Floating always-on-top coaching overlay |
  | `playbook-window.html` | `src/playbookWindow/` | Playbook panel, docks right of the coach. ⌘F find within the open playbook: `docs/PLAYBOOK_FIND.md` |
  | `app-settings-window.html` | `src/appSettingsWindow/` | Settings incl. Software Update tab |
  | `onboarding-window.html` | `src/onboardingWindow/` | First-run onboarding |

  Adding a window means: new root HTML + new `src/<name>Window/` + a `rollupOptions.input` entry + a `create…Window()` in `electron/main.ts`.
- There is **no `src/views/`**. Dashboard, account, admin and checkout UI live in the `sayso-web-app` repo, not here. The tray's "My Account" opens `app.asksayso.com` with a single-use handoff token in the URL fragment, minted by `POST /auth/desktop-handoff` and redeemed there with `verifyOtp`. Never put this app's `access_token` in that fragment — see `docs/AUTH_ARCHITECTURE.md`.
- Path alias `@/*` → `./src/*` (renderer only; `electron/` uses relative requires).
- `electron/shared/` is the one place both TypeScript programs read from (`src → electron` works; `electron → src` is a hard TS6059 because `rootDir` is pinned). Its files must be **import-free and side-effect-free** — that, not "types only", is the invariant: nothing node- or electron-shaped may reach the six renderer bundles. `redact.ts` is runtime code and complies. Two consequences: write **ES2020-safe syntax only** (`Object.hasOwn`, `.at()`, `.replaceAll()` compile under `tsconfig.electron.json`'s ES2022 and *fail* the renderer's ES2020), and if the renderer imports one of these modules for its **values**, add a `resolve.alias` entry in `vite.config.ts` pinning the `.ts` — tsc emits a `.js` next to it and Vite resolves `.js` first, silently picking up CommonJS that rollup can't tree-shake.
- Each window entry point (`src/*/index.tsx`) mounts its own React root, its own `QueryClient`, calls `Sentry.init`, and **must** `import '@/services/networkReporter'` — see Network state below — and `import '@/utils/platform'`, whose side effect writes `document.documentElement.dataset.platform` so CSS can gate on the platform. Gate on the negation (`:root:not([data-platform="darwin"])`) rather than `[data-platform="win32"]` for any rule that paints something macOS must not get: the attribute hangs off a side-effect import with no named binding, so if that import is ever dropped a positive gate paints nothing — which on the transparent tray window means an invisible, still click-blocking rectangle. See `docs/IPC_CONTRACT.md`.

## Auth — main process owns the session

`docs/AUTH_ARCHITECTURE.md` is the full story; the short version:

- `electron/auth/AuthManager.ts` is the single source of truth. It holds the access token in memory, persists **only** the refresh token via `safeStorage` (`electron/utils/tokenStore.ts`, keychain item `Sayso Safe Storage`), decodes `exp` from the JWT, and schedules a proactive refresh 60s before expiry.
- Concurrency is handled by a single `refreshPromise` mutex field — all concurrent callers await the same in-flight refresh.
- Renderers are **read-only consumers**. The only auth surface is five IPC handlers: `auth:sign-in`, `auth:verify-mfa`, `auth:sign-out`, `auth:get-token`, `auth:get-state`, plus broadcasts `auth:state`, `auth:token-refreshed`, `auth:session-expired` (with `auth-tokens-refreshed` / `auth-session-expired` legacy aliases).
- **Never re-introduce a renderer → main "push tokens" channel.** A renderer writing stale tokens back to main was the exact bug (Supabase's compromised-refresh-token detection then revoked the session mid-call). Anything needing a JWT calls `auth:get-token`; don't cache it in React/Zustand state beyond one async call.
- Any new long-lived connection using the JWT must be wired to `AuthManager`'s `token-refreshed` event (this is what `AudioStreamer.updateToken()` is for) and torn down with `shouldReconnect = false` before `stop()` on `session-expired`.
- `AuthManager` reads `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` (the `sb_publishable_…` key; the legacy `VITE_SUPABASE_ANON_KEY` is gone, SAYSO-815) through **lazy getters**. Main constructs it at module load but `loadEnvironmentVariables()` runs much later in `app.whenReady()` — anything in main that depends on env vars must read them lazily or initialize after that call.
- The Supabase JS SDK is no longer part of auth, and its leftovers (`src/config/supabase.ts`, `src/utils/tokenEncryption.ts`, `src/utils/supabaseClient.ts`, `src/utils/debugStorage.ts`, `src/services/mfaServices.ts`) were deleted in SAYSO-354. Only an `import type { Factor }` in `AuthContext.tsx` remains. **There is no MFA *enrollment* in this app** — users enroll via the web app; MFA *verification* at login goes through `AuthManager.verifyMFA()` and works.

## Audio pipeline (Cue)

```
native addon (ScreenCaptureKit / AVAudioEngine)
  → two independent callbacks: system audio ("prospect") and mic ("user")
  → electron/streaming/audioBuffer.js   accumulate 50–1000ms chunks
  → electron/streaming/audioConverter.js  → PCM16 / 16kHz / mono
  → electron/streaming/websocketClient.js → wss://…/cue/stream/{user,prospect}?token=…
  → server forwards bytes untouched to AssemblyAI
  ← insights arrive back over WS → main → `cue-insight` broadcast → coach window
```

- **"Prospect" means two things.** Here it means *the other side of the live call* — `/cue/stream/prospect`, prospect-side transcripts and embeddings. That is core product and fully active. The separate **Prospects *entity*** (CRUD on prospect records, a `prospects` table, `/prospects/*` routes) is deprecated product-wide and was deleted from this repo in SAYSO-354; sibling repos may still have leftovers. Never conflate the two.
- The client does **all** transcoding. The server transcodes nothing and spawns no processes.
- Buffer first, convert after — the converter uses the `format` the native module reports, so a native module must describe its buffers **truthfully** rather than match a fixed rate. `docs/NATIVE_AUDIO_CONTRACT.md` is the frozen NAN surface (13 required methods plus optional ones like `getMicInputDiagnostics`, which `index.js` feature-checks); `electron/native-audio/index.js` is the authority on how those methods are called — implement to match it, don't change it to fit a new native shape.
- The native addon must never call into V8 from the audio thread; it hops to the JS thread via `uv_async_send`.
- Orchestration lives in `electron/audio/audioManager.ts` (`start-cue` / `stop-cue` handlers, low-audio watchdog, teardown dedup). It requires the provider lazily so a missing `.node` build doesn't crash app start.
- The native module is **per-architecture**. Switching arch or Electron version requires `npm run rebuild-native*`; `electron-builder` hooks (`scripts/rebuild-native-for-arch.js`, `verify-and-fix-native-module.js`, `sign-native-module.js`) handle this during packaging, and the module is `asarUnpack`ed.

## Call detection

Detects that *another app* (v1: browsers) has the mic open, so the app can offer to start the coach. `docs/CALL_DETECTION.md` has the details and findings.

- `electron/mic-activity/` is a **separate native addon** from `native-audio/` (owned by another team; don't fold this into it). macOS 14.2+ reads Core Audio's per-process list (`kAudioProcessPropertyIsRunningInput`); below 14.2 detection is off (`mode()` = `unsupported`: the only signal is device-wide, and Hey Siri pins it on); Windows watches WASAPI capture sessions. No OS permission involved.
- `electron/callDetection/micActivityMonitor.ts` resolves events to the owning app, drops Sayso's own pids (main + `app.getAppMetrics()`), filters with `browserAllowlist.ts`, debounces 3s, and emits `call-candidate` / `call-ended`. Runs while signed in; the subscription check is per call in `main.ts`.
- `electron/callDetection/callPrompt.ts` owns the prompt rules (`showCallDetectedPrompt` is the single entry point, 10s auto-hide, dismiss = not for this call, never over an open coach or active Cue, never during first-run setup — splash or onboarding open, or permissions incomplete, SAYSO-627); `main.ts` owns the window, which is the coach window in its prompt state (`coach-window.html?mode=prompt`, SAYSO-566): unfocusable and always on top, promoted in place to the coach when a lead is picked or the coach opens. Tray has a "Test Call Detection Widget" row in dev and staging builds, never production (SAYSO-720). Gated by Settings > General "Meeting detection" (`coach_settings.call_detection_prompt_enabled`, default on), read synchronously from the `callDetectionPromptEnabled` cache key.
- Packaging builds it **after** native audio and treats any failure as non-fatal (`scripts/before-pack.js`, `rebuild-mic-activity.js`, the afterPack check, the Windows CI step): a broken build ships the app without detection, never blocks a release. Dev: `npm run rebuild-mic-activity`; `scripts/mic-activity-watch.js` needs a plain-Node build (`cd electron/mic-activity && npx node-gyp rebuild`).

## Cross-platform conventions

Only `darwin` and `win32` are targets. `docs/IPC_CONTRACT.md` classifies every channel.

- **Never branch on `process.platform` inline inside an IPC handler.** Per-OS behavior goes behind a provider interface — `electron/audio/` (`IAudioProvider`) and `electron/permissions/` (`IPermissionsProvider`) — dispatched in that module's `index.ts`. Handlers stay thin.
- For small presentational differences use the flags in `electron/utils/platform.ts` (`IS_MAC`, `IS_WINDOWS`, `ALLOW_VIBRANCY`), never a raw `'darwin'`/`'win32'` literal.
- Known macOS-only seams in `main.ts`: dock badge reset, the custom app menu whose ⌘Q goes through the quit confirmation (`electron/utils/quitConfirm.ts`, SAYSO-613: only tray Quit and ⌘Q confirm, never updater/signal/OS-shutdown quits), vibrancy, the ShipIt `launchctl kickstart` watchdog on update install, the `/Applications` launch guard (`electron/utils/applicationsFolder.ts`, called first thing in `whenReady()`), and `setVisibleOnAllWorkspaces` on the coach and playbook overlays.
- `window-all-closed` is **not** a macOS-only seam — it returns early on both targets. Sayso is tray-resident on each, so no windows is an idle state, not a shutdown signal; quitting goes through the tray's Quit item, signals, or `quitAndInstall`. Quitting on non-darwin used to kill the app on Windows at the end of a login.
- Known Windows-only seams: `Menu.setApplicationMenu(null)` (its menu is in-window, not a system menu bar) plus the `before-input-event` DevTools shortcut that replaces the F12 binding it took with it, Window Controls Overlay in `WindowManager.getTitleBarConfig()`, `skipTaskbar` on the two overlays, no click-through on the call prompt window (`setIgnoreMouseEvents` toggling fires a synthetic `mouseleave` that re-enables it, so clicks fell through), the tray menu's transparent background with its surface drawn in CSS, `app.disableHardwareAcceleration()` when the x64 build runs emulated on Windows ARM (SAYSO-479: the translated GPU process can crash the whole app), safe GPU mode after a GPU crash on the same app version (`electron/utils/gpuCrashMarker.ts`, marker `<userData>/gpu-crash.json`, SAYSO-568), and the `app.setAppUserModelId()` call at module scope in `main.ts` (packaged builds only) that names the Launch at Login registry value — sourced from a top-level `app_id` in the packaged `package.json`, never `build.appId`, which electron-builder strips — with `electron/utils/launchAtLogin.ts` migrating pre-AUMID entries and `assets/installer.nsh` deleting them on uninstall. `docs/IPC_CONTRACT.md` has the full table.

## Permissions

Mic + system audio are collected during **first-run onboarding in the splash window**, not lazily at coach-open time; a runtime guard re-surfaces the screen if they're missing. Prompting happens only on explicit user action. On macOS 14.4+ system audio comes from a Core Audio process tap gated by **System Audio Recording** (`kTCCServiceAudioCapture`, read via private `TCCAccessPreflight`), which applies live, with no relaunch. If it's missing but Screen Recording is granted, Cue still starts, on ScreenCaptureKit for that session (rule S-3, `docs/MACOS_AUDIO_CAPTURE_PERMISSIONS.md`). Below 14.4, or with the `force_sck_audio` company feature, it's ScreenCaptureKit + Screen Recording: reads use non-prompting `CGPreflightScreenCaptureAccess`, and macOS binds that grant at process launch, so the flow ends in "Quit and Reopen". `isPermissionsComplete()` requires the persisted flag **and** a live mic grant **and** a live screen grant, with one exception on the tap backend: System Audio **denied** while Screen Recording is granted also counts (an existing user who declined the upgrade; they stay on ScreenCaptureKit). `not-determined` doesn't, so every existing user sees the upgrade screen once. Windows goes through the same provider but gates on the mic only (two global switches, no dialog, `requestMic` opens `ms-settings:privacy-microphone`), with no flag file and no relaunch; the provider's `requirements` tells the renderer which applies, and the permissions screen lays itself out from it (one row, a live mic poll, "Continue") instead of branching on the platform. See `docs/PERMISSIONS_FLOW.md`.

## Network state

The OS is the source of truth. `src/services/networkReporter.ts` is a side-effect module that forwards `online`/`offline` events to main, which mirrors them in `global.networkState` (`'online' | 'reconnecting'`) and broadcasts `network:state-changed`. While reconnecting, `AuthManager` pauses both its expiry timer and its retry timer — no polling, no backoff spam — and several IPC handlers early-return. **Every renderer entry point must import `networkReporter`**; the tray is the critical one because it's often the only window open. Network errors never sign the user out — only a definitive Supabase `invalid_grant` does. See `docs/NETWORK_STATE_FLOW.md`.

## Updates and releases

`autoDownload = false`; the user opts in. Splash window is the interruption surface, App Settings → Software Update the self-service one. An update detected during an active coach session does **not** show the splash — it rechecks every 10 min and opens once the session ends. Download-complete auto-restarts via `quitAndInstall()`. Main is the single source of update state, pushed as `update:state-changed`. See `docs/UPDATE_FLOW.md`.

Release flow (`docs/VERSIONING.md`): there is no `main` branch. `feature/* → development → npm version <patch|minor|major> → staging`. **Bump the version on `development`, never on `staging`** — doing it backwards is what shipped a mislabeled 1.2.5. Both staging and production artifacts build from `staging`; `fresh-export` aborts if local `package.json` disagrees with `origin/staging`. Generate release notes with the `sayso-release-notes` skill (`.claude/skills/`) and set them as the draft's description before publishing. Step-by-step: `docs/PUBLISH_RELEASE.md`.

One release per version holds **both** platforms' artifacts: macOS is built locally, Windows in `release-windows.yml`, and both attach through `scripts/release-upload.js`, so either may run first. **Publish with `node scripts/release-preflight.js <tag> --publish`, never a bare click in the GitHub UI** — it refuses unless both channel files are attached, and a release missing one makes every update check on that platform fail with `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND` while it is the newest release.

## Dead code

The dashboard-era leftovers this section used to list were deleted in SAYSO-354
(August 2026): the Prospects *entity* and its file-upload components, `Sidebar`,
`AdminPanel` + `useAdmin`/`adminStore`, the unmounted `AppContext` /
`SalesCoachContext` / `SubscriptionAlertContext` / `ToastContext`, the superseded
`coachWindow/hooks/useCue.tsx` and the older `useCoach`/`useInsightScheduler`/
`recallService` coach implementation, the auth guards, the Supabase-SDK
leftovers, and ~30 orphaned CSS files. The `upload-file` / `upload-both-files` /
`demo-insight` IPC bridges and the legacy `autoUpdater.on*` subscriptions went
with them.

**Everything under `src/` is now reachable from one of the six window entry
points**, with two deliberate exceptions:

- `src/components/ui/` — shadcn primitives, kept as an installed library. Only
  `spinner` is currently used; the rest are there for new UI to pull from.
- `src/types/electron.d.ts` and `src/vite-env.d.ts` — ambient declarations, never
  imported by design.

`Account.role` is read in one place, `src/utils/canManageBilling.ts`, which only picks
the copy of the paused / inactive subscription banners (SAYSO-547): **the app has no role gates**,
the server enforces them. Unreferenced *type declarations* are cheap and are not
deletion targets; unreferenced *implementation* is.

To re-check reachability after a refactor, walk the import graph from the six
root HTML entries; anything under `src/` that it doesn't reach is a deletion
candidate. Grep for consumers before acting on it.

## Conventions

- State: Zustand (`src/store/`) for coach-session state, React Context for the splash's auth tree, React Query with a 2-minute `staleTime` for async data.
- UI: Radix primitives + shadcn (`src/components/ui/`, config in `components.json`) + Tailwind, alongside a lot of older plain CSS in `src/styles/` and per-window `styles/` folders.
- IPC additions go in `electron/preload.ts`, are typed in `src/types/electron.d.ts`, and should be recorded in `docs/IPC_CONTRACT.md` with a platform classification.
- **Logging a raw error object is safe, and is the intended style.** Redaction lives at the serialization boundary — `formatLogArgs` in `setupLogging()`, plus `beforeSend`/`beforeBreadcrumb` in both Sentry configs, all from `electron/shared/redact.ts` (SAYSO-460: an `AxiosError`'s `toJSON()` put `headers.Authorization` on disk in plaintext). Don't "fix" this per call site, and don't hand-pick `err.message` to be safe — that just loses the stack. The `console.warn` in `loadBootSession` deliberately logs a raw `AxiosError` as the regression test.
- `<userData>/logs/` is load-bearing beyond logging: `electron/utils/permissionsMigration.ts` reads the **directory's existence** as the macOS "prior install" signal. Never remove the directory — `electron/utils/logRetention.ts` deletes individual `sayso-*.log` files only, never `main.log` (electron-log holds it open) and never `recursive: true`.
- Main→renderer fan-out uses the `broadcastToAllWindows(channel, payload)` / `sendToOnboardingWindow(channel)` helpers in `main.ts`, not literal `.send()` at each call site.
- Branches: `feature/`, `bugfix/`, `refactor/`, `chore/`, `docs/`, `test/`, `perf/`, `release/`. PRs target `development` and use `.github/pull_request_template.md`. See `PR_GUIDELINES.md`.
- Strip `console.log` and debug code before opening a PR.
