# IPC Contract & Platform Classification

Reference for every IPC channel between the renderer and the Electron main
process, classified by how it behaves across platforms. Written for the Windows
port: it tells you which handlers "just work" on Windows, which are routed
through a per-OS provider you must implement, and which are macOS-only.

**Scope:** only `darwin` (macOS) and `win32` (Windows) are supported. Linux is
not a target.

## Classification

| Tag | Meaning |
|---|---|
| **universal** | One handler, identical behavior on both platforms. Uses only cross-platform Electron/Node APIs. Nothing to do for Windows. |
| **platform-dispatched** | Handler delegates to a provider interface with a per-OS implementation (`electron/audio/`, `electron/permissions/`). The Windows behavior lives in the `Windows*Provider`, not in the handler. |
| **darwin-only** | Only meaningful on macOS. On Windows it is either a no-op or returns a safe default. |
| **win32-only** | Only meaningful on Windows. On macOS it is either a no-op or returns a safe default. (No channel is win32-only today; the Windows mic-privacy gate lives inside `WindowsPermissionsProvider`, see below.) |

## Convention (how to add platform-specific behavior)

1. **Never** branch on `process.platform` inline inside an IPC handler. If a
   channel needs different behavior per OS, put it behind a provider interface
   (mirror `IPermissionsProvider` / `IAudioProvider`) and dispatch in that
   module's `index.ts`.
2. For small, presentational one-off differences (window positioning, quit
   semantics), use the flags in `electron/utils/platform.ts`
   (`IS_MAC`, `IS_WINDOWS`, `IS_LINUX`, `ALLOW_VIBRANCY`) — never a raw
   `'win32'`/`'darwin'` string literal.
3. Keep handlers thin. The handler validates/serializes; the provider does the
   platform work.

---

## Inbound channels (renderer → main)

### Audio / Cue — **platform-dispatched** (`electron/audio/audioManager.ts` → `IAudioProvider`)

| Channel | Kind | Notes |
|---|---|---|
| `record-cue` | invoke | The press of Start (SAYSO-788). Starts recording prospect (system-audio) + user (mic) and keeps the audio in memory, at most 2 minutes per speaker; nothing is sent yet. All native capture goes through the provider; Windows impl = the WASAPI native module. Returns right away: a capture failure, missing permissions included, comes back from `start-cue`. The renderer makes the `startId` that ties the next channels to this start. |
| `start-cue` | invoke | The server has created the session: opens both audio sockets, sends what was recorded so far, then streams. Answers `cue_start_cancelled` if that start was stopped or replaced meanwhile. |
| `cue-start-failed` | invoke | A start that failed before `start-cue` (creating the session, or no token): stops recording, discards the audio and logs the start's timing (SAYSO-789). |
| `cue-start-settled` | send | The renderer has nothing left to do for that start. A coach window closed mid-start is only hidden until this arrives (10 s at most), so its renderer can close the session on the server. |
| `stop-cue` | invoke | Tears down both streams + native capture via the provider. |

### Permissions — **platform-dispatched** (`electron/permissions/permissionsManager.ts` → `IPermissionsProvider`)

| Channel | Kind | Notes |
|---|---|---|
| `permissions-check` | invoke | `{ mic, screen, systemAudio, requirements, upgrade }`. Live grant status plus the provider's static `requirements: { screen, relaunchOnComplete, systemAudio }` (macOS SCK `{ true, true, 'screen-recording' }`, macOS tap `{ true, false, 'audio-capture' }`, Windows `{ false, false, 'none' }`) so the screen can lay itself out from the payload, not the platform. `systemAudio` is the tap backend's System Audio state (`null` elsewhere). `upgrade` is true for an existing macOS user on the tap backend who has Screen Recording but hasn't granted System Audio yet; the screen then shows the upgrade copy and lets a decline continue on ScreenCaptureKit. Windows: mic = live `getMediaAccessStatus` (`denied`/`restricted` block, anything else counts as granted); `screen` always `true`. |
| `permissions-request-mic` | invoke | macOS: inline prompt when not-determined, else opens the Microphone privacy pane. Windows: no dialog exists — opens `ms-settings:privacy-microphone` and returns `action: 'open-settings'`. |
| `permissions-check-screen` | invoke | Screen-recording grant. **darwin-relevant** (ScreenCaptureKit); Windows has no equivalent gate → returns `true`. |
| `permissions-request-screen` | invoke | Surfaces the macOS Screen Recording prompt. **darwin-only meaning**; Windows no-op. |
| `permissions-open-screen-settings` | invoke | Opens macOS Screen Recording privacy pane. **darwin-only meaning**; Windows no-op. |
| `permissions-complete` | invoke | `provider.markComplete()`, then `app.relaunch()` only when `requirements.relaunchOnComplete` (macOS — the flag write must succeed first). Windows: no flag, no relaunch; returns, and the renderer navigates to `/` itself. |
| `permissions-get-flag` | invoke | `isComplete()`: flag + live grants on macOS; live mic status on Windows (no flag file). |

> **Windows mic-privacy gate:** Windows 10/11 gates the mic behind two global
> switches (Settings → Privacy & security → Microphone) with no dialog and no
> per-app switch. It lives entirely in `WindowsPermissionsProvider` behind the
> existing interface — no new channel, no handler change. See the Windows
> section of `docs/PERMISSIONS_FLOW.md`.

### Auth — **universal** (`electron/auth/`)

| Channel | Kind |
|---|---|
| `auth:sign-in` | invoke |
| `auth:verify-mfa` | invoke |
| `auth:sign-out` | invoke |
| `auth:get-token` | invoke |
| `auth:force-refresh-token` | invoke |
| `auth:get-state` | invoke |
| `auth:open-web-app` | invoke |
| `get-user-auth` | send |
| `update-user-auth` | send |

> `auth:open-web-app` takes an optional page name (`'subscription'`); main maps it
> to a fixed path and anything else opens the dashboard. Never accept a URL or path
> from a renderer: the opened URL carries a sign-in token (SAYSO-547).

> `auth:sign-out` triggers `audioManager.cleanupAllAudioCapture()`; the cleanup
> itself is platform-dispatched, but the auth handler is not.

### Network — **universal**

| Channel | Kind |
|---|---|
| `network:get-state` | invoke |
| `network:report-status` | send |

### Windows / UI / navigation — **universal**

| Channel | Kind | Notes |
|---|---|---|
| `open-external` | send | `shell.openExternal` — cross-platform. |
| `open-coach-window` | send | Window creation is universal; the mic pre-flight gate is routed through the permissions provider (platform-dispatched). |
| `close-coach-window` | send | |
| `coach:open-sign-in` | send | |
| `get-coach-window-state` | send | |
| `get-coach-window-open-state` | invoke | |
| `resize-coach-window` | send | |
| `coach-window:ui-rects` | send | `{x, y, width, height}[]` in page coordinates: where the bar and the panels under it are, sent when that changes. macOS only: main checks the cursor against them every 33 ms and turns the coach window's click-through off over them and on elsewhere, so clicks on its transparent part (it stays at the in-call width, wider than the idle bar, SAYSO-811) reach the app behind. Main does the check rather than the page, because the bar is a drag area and a drag area hides the pointer from the page. Ignored on Windows, for the reason at `call-prompt:hover` (SAYSO-813). |
| `get-coach-work-area-bottom` | invoke | |
| `get-window-position` / `set-window-position` | invoke / send | |
| `open-app-settings-window` | send | |
| `close-app-settings-window` | send | |
| `app-settings:session-expired-redirect` | send | |
| `get-app-settings-window-state` | send | |
| `get-app-settings-window-open-state` | invoke | |
| `app-settings:open-update-tab` | send | |
| `open-onboarding-window` | send | |
| `close-onboarding-window` | send | |
| `complete-onboarding` | send | |
| `onboarding:set-status` | send | Records `'complete'`/`'dismissed'`. Main owns the API write so it survives the window closing. |
| `splash-login-success` | send | Closes the splash, then opens one of: the onboarding tour if due, the coach (`openCoach: true`, or a pending launch link, SAYSO-802), nothing. Decided in `electron/utils/coachLaunch.ts`. |
| `open-playbook-window` | send | |
| `close-playbook-window` | send | |
| `get-playbook-window-state` | send | |
| `get-playbook-window-position` / `set-playbook-window-position` | invoke / send | |
| `get-playbooks-cache` / `set-playbooks-cache` | invoke / send | |
| `get-open-last-used-cache` / `set-open-last-used-cache` | invoke / send | Narrow single-field cache, not the rest of `coach_settings`. |
| `get-enabled-features` | send | |
| `set-font-size` | send | |
| `set-tray-menu-height` | send | Height is measured from the rendered menu (`.tray-menu-items`), not computed from a row count — the renderer reports after every render and on `visibilitychange`. |
| `tray-show-window` | send | |
| `tray-logout` | send | |
| `quit-app` | send | Goes through `requestQuit()` (`utils/quitConfirm.ts`, SAYSO-613): a native confirmation dialog, worded for an active Cue session, active call detection, or neither. Cue keeps running until the user confirms. |

### Updates — **universal** (Electron autoUpdater abstracts the platform)

| Channel | Kind | Notes |
|---|---|---|
| `update:get-state` | invoke | |
| `update:start-download` | send | |
| `update:dismiss` | send | |
| `update:check-for-updates` | send | |
| `app:get-version` | invoke | |

> The autoUpdater **channels** are universal, but the underlying updater
> **feed** differs per OS (Squirrel.Mac vs. Squirrel.Windows / NSIS) and the
> ShipIt-watchdog install step is darwin-only — see "Non-IPC platform code".

### Call-detected prompt — **universal** (`electron/callDetection/callPrompt.ts`)

The prompt is the coach window in its prompt state (SAYSO-566). `call-prompt:*` messages are ignored unless they come from the current prompt window (not one still playing its exit, nor one already promoted to the coach).

| Channel | Kind | Notes |
|---|---|---|
| `call-prompt:launch` | invoke | Start for Seller / Buyer. Same gates as opening the coach (online, mic), then promotes the window to the coach. Resolves `true` once it's the coach (the renderer then starts Cue); `false` if not launched: offline, no mic, or the prompt timed out or was replaced/promoted during the mic check (the sender is re-checked after it). |
| `coach:get-mode` | invoke | `'prompt'` while the sender is the current prompt, `'coach'` otherwise. The coach window's renderer asks on mount and after a launch that didn't go through, because `call-prompt:promoted` is one-shot and can land before its listener. |
| `coach:get-opener` | invoke | How the open coach was opened: `'shortcut' \| 'tray' \| 'web_app' \| 'call_prompt' \| 'other'` (`electron/utils/coachOpener.ts`, SAYSO-696). Recorded when a coach appears (created, or this prompt promoted: `call_prompt` for a lead pick, otherwise the opener that promoted it), kept while it stays open, cleared on close. The renderer sends it as `launchSource` with `POST /cue/session/new`; Reset sends `'reset'` + `resetFromSessionId` instead. |
| `call-prompt:dismiss` | send | Hides the prompt; no re-show for the same mic session. |
| `call-prompt:hover` | send | `boolean`: pointer entered / left the pill. Pauses / resumes the auto-hide with the remaining time, and, on macOS only, turns the window's click-through off / on (Windows stays clickable: toggling it there fires a synthetic `mouseleave` that re-enables it, so clicks fell through). |
| `dev:show-call-prompt` | send | Tray "Test Call Detection Widget" trigger (dev + staging); no-op in packaged production builds. |
| `set-call-detection-prompt-enabled-cache` | send | Settings pushes the confirmed "Meeting detection" value into main's cache (SAYSO-531); `false` also closes an open prompt. |
| `set-echo-cancellation-enabled-cache` | send | Settings > Audio pushes the confirmed "Echo cancellation" value into main's cache (SAYSO-739). It takes effect at the next Cue start: a session keeps the value it started with, as stored on `coach_sessions.echo_cancellation_enabled`. Effective only when the build flag `echo_cancellation_on` is on too. |

> The **channels** are universal. The window's above-full-screen behavior uses
> `setVisibleOnAllWorkspaces` on macOS only, inside `createCallPromptWindow()`.

### Launch at login — **universal**

| Channel | Kind | Notes |
|---|---|---|
| `get-launch-at-login` | invoke | `app.getLoginItemSettings()` — Electron maps macOS login items ↔ Windows registry run key. |
| `set-launch-at-login` | invoke | `openAsHidden` is a macOS-only sub-option; harmless on Windows. |

> The **channels** are universal, but on Windows the entry Electron writes is a
> pair of `HKCU` registry values whose **name is the AppUserModelId**. `main.ts`
> pins that to the appId at module scope (packaged builds only — see
> "Non-IPC platform code"), so the value is `com.asksayso.app`
> (`…​.staging` on beta) rather than Electron's derived `electron.app.<app.name>`.
> Two consequences live outside the IPC layer:
> `electron/utils/launchAtLogin.ts` rehomes entries written under the old name at
> startup, and `assets/installer.nsh` deletes both values on uninstall, which
> electron-builder's own uninstaller does not do.
>
> The settings-row copy is platform-specific (tray/Mac vs taskbar/computer) and
> lives in `LAUNCH_AT_LOGIN_DESCRIPTION` in
> `src/appSettingsWindow/settingsRegistry.ts`, shared with the rendered row so the
> search index cannot drift from it.

---

## Outbound channels (main → renderer)

All outbound events carry platform-agnostic payloads — **universal**. Many are
fan-out via the `broadcastToAllWindows(channel, payload)` /
`sendToOnboardingWindow(channel)` helpers rather than a literal `.send()` at the
call site.

**Auth (broadcast to all windows)**

| Channel | Purpose |
|---|---|
| `user-auth` | Auth-state push (legacy per-window). |
| `auth:state` | Auth state (user / isAuthenticated / accessToken). |
| `auth:token-refreshed` | Access token was refreshed (signal only). |
| `auth-tokens-refreshed` | Refreshed tokens payload (backward-compat for unmigrated windows). |
| `auth:session-expired` | Session expired. |
| `auth-session-expired` | Session expired (backward-compat alias). |

**Call-detected prompt (to the coach window in its prompt state only)**

| Channel | Purpose |
|---|---|
| `call-prompt:exit` | Play the exit; main closes the window `CALL_PROMPT_EXIT_MS` later (timeout, dismiss). |
| `call-prompt:promoted` | The window is now the coach (launch, or the coach opened from elsewhere): swap the prompt view for the coach's. |

**Cue**

| Channel | Purpose |
|---|---|
| `cue-status` | Per-stream connected/disconnected. |
| `cue-insight` | Coaching insight. |
| `cue-smart-capture` | Smart-capture items. |
| `cue-error` | Stream error. |
| `cue-auto-stop` | Server-driven auto-stop. |
| `cue-cancel-start` | The coach window was closed mid-start: the renderer cancels the start and closes its session (SAYSO-788). |
| `cue-audio-levels` | `{ user, prospect }`, each 0–1: the loudest block of each side in the last ~66 ms, for the widget's voice bars (SAYSO-811). Sent only for ticks in which audio arrived, so its absence means capture isn't delivering. |
| `cue-low-user-audio` | Mic-silence warning. |
| `cue-mic-recovery-failed` | Mid-session mic route recovery exhausted its ~30s backoff (SAYSO-353) — mic audio is lost and the native side has stopped actively retrying, but it is not truly terminal: a later device-change notification can still recover it (see `cue-mic-recovery-succeeded`). The banner tells the user to Reset since that's the reliable fix, not because recovery is provably impossible. |
| `cue-mic-recovery-succeeded` | Native mic route recovery succeeded after a prior `cue-mic-recovery-failed` was already shown (SAYSO-353) — clears that banner. |

**Network / update / windows / features**

| Channel | Purpose |
|---|---|
| `network:state-changed` | Online/offline/reconnecting push. |
| `update:state-changed` | Update lifecycle state (the current update channel). |
| `update-check-complete` | Manual update-check finished. |
| `coach-window-state` / `app-settings-window-state` / `playbook-window-state` | Window open/closed pushes. |
| `enabled-features-changed` | Feature-flag push. |
| `font-size-changed` | Font-size preference push. |
| `playbooks-updated` | Playbooks cache changed. |
| `open-last-used-updated` | `open_last_used` cache changed. |
| `reset-to-home` | Route the renderer back to home. |
| `splash:show-reason` | Splash routing reason. |
| `app-settings:navigate-to-update` | Focus the Update tab in app settings. |

**Onboarding (`sendToOnboardingWindow`)**

| Channel | Purpose |
|---|---|
| `onboarding:coach-opened` | Coach window opened. |
| `onboarding:session-started` | Cue session started. |
| `onboarding:session-stopped` | Cue session stopped. |
| `onboarding:tray-clicked` | Tray icon clicked during onboarding. |

> `update-available`, `download-progress`, `update-downloaded` are **not** IPC
> channels — they are electron-updater's own event names, consumed by main in
> `setupAutoUpdater()` and folded into the `update:state-changed` broadcast.
> Don't add `ipcRenderer.on` subscriptions for them; renderers read update
> state through `update:get-state` / `update:state-changed`.

---

## Non-IPC platform code (flagged for the Windows port)

These are not IPC handlers but branch on the platform inline. They already use
`process.platform`/`utils/platform.ts` guards; listed here so the Windows
engineer knows where the OS seams are outside the provider layer.

| Location (`electron/main.ts`) | Platform | What |
|---|---|---|
| `browser-window-focus` → `app.setBadgeCount(0)` (~1279) | darwin-only | Dock badge reset. No Windows equivalent. |
| `window-all-closed` | darwin **and** win32 | Both targets are tray-resident, so an empty window list is an idle state, not a shutdown signal. Quitting is explicit: the tray's Quit item (`quit-app`), SIGTERM/SIGINT, and the updater's `quitAndInstall`, none of which reach this handler. Quitting here used to kill the app on Windows at the end of a login — the tray menu window is created lazily, and a `Tray` is not a window. |
| `WindowManager.calculateTrayMenuPosition()` | per-platform | Tray/taskbar placement. macOS resolves the display from the cursor (`tray.getBounds()` can report the primary display when the icon was clicked on a secondary menu bar) and anchors the **top** edge below the menu bar — `tray.getBounds()` also reports another monitor's copy of the icon when a fullscreen app hides this display's menu bar. A menu opened from the Dock passes `anchor: 'tray'` (SAYSO-435): the display still comes from the cursor, but x keeps the icon's distance from its display's right edge (extras are right-aligned on every menu bar), pinned to the right edge when the icon reports the origin (hidden by the notch, or not yet laid out). The anchor lives as long as the open menu, so the renderer's follow-up `set-tray-menu-height` re-position uses the same one. Windows anchors the **bottom** edge above the taskbar, so it takes the height as an argument — the caller applies size and position in one `setBounds` rather than resizing top-left-anchored and correcting after. Both axes are clamped to the work area off macOS; the `x` clamp is not an edge case, a tray icon near the right edge of a normal bottom taskbar overflows without it. |
| `WindowManager.trayMenuHeightWithSlack()` | win32-only | One pixel added to the measured tray content height. A scaled Windows display round-trips the size through physical pixels and can come back a fraction short, which makes `body { overflow: hidden }` shave the bottom border off the CSS-drawn card. The renderer reports the true height; the compensation is main's. |
| `ALLOW_VIBRANCY` (window vibrancy, ~679–709) | darwin (Apple Silicon) only | NSVisualEffectView blur; `undefined` elsewhere. |
| Tray menu background + `nativeTheme` repaint (`createTrayMenuWindow`) | per-platform | Windows keeps the window transparent and draws the popover surface in CSS (`TrayMenu.css`, gated on `data-platform`) so `border-radius` is visible; the theme-change repaint is skipped there because `prefers-color-scheme` drives it. Intel Macs keep the opaque native background and its repaint. |
| ShipIt watchdog on update install (~388–431) | darwin-only | `launchctl kickstart` workaround for pended Squirrel.Mac ShipIt jobs. Windows uses its own updater flow. |
| `x-apple.systempreferences:` deep links | darwin-only | Opening privacy panes — lives inside `MacPermissionsProvider`. |
| `ms-settings:privacy-microphone` deep link | win32-only | Opens the Microphone privacy page — lives inside `WindowsPermissionsProvider.requestMic()`. |
| `app.disableHardwareAcceleration()` at module scope (~1521) | win32-only, emulated ARM only | Runs only when the x64 build is translated on Windows ARM (`app.runningUnderARM64Translation`). The emulated GPU process there can crash through every Chromium fallback mode, which `LOG(FATAL)`s the app (SAYSO-479). Gated on `IS_WINDOWS` because an x64 Mac build under Rosetta also reports translation. Must precede `whenReady()`. |
| Safe GPU mode (`utils/gpuCrashMarker.ts`, `gpuSafeMode` in `main.ts`) | win32-only | A GPU `child-process-gone` other than `clean-exit` writes `<userData>/gpu-crash.json` synchronously, because Chromium can kill the app before Sentry sends anything (SAYSO-568). The next launches of the **same version** call `disableHardwareAcceleration()` and add `disable-gpu-compositing`; another version ignores the marker. The next launch reports it as "GPU crash in previous run" and marks it reported once Sentry flushes, so an unconfirmed report is sent again on the following launch, and every event carries a `gpu_safe_mode` tag (always `false` on macOS, where the marker is never read or written). Not recorded while quitting or once a window gets `session-end` (Windows shutdown, restart, logoff), where `before-quit` never fires. |
| `app.setAppUserModelId(APP_ID)` at module scope (~97) | win32-only, packaged only | Windows identity string. Drives taskbar grouping, toast identity and — the reason it is set — the **value name** Electron writes for Launch at Login. Unset, Electron derives `electron.app.<app.name>`, matching neither the appId nor the AUMID electron-builder stamps on the shortcuts. **Not read from `build.appId`:** electron-builder strips the whole `build` key out of the packaged `package.json`, after applying `extraMetadata`, so that read throws at module scope in any packaged build on every platform. Each channel publishes a top-level `app_id` through `extraMetadata` instead, with `build.appId` as the dev fallback and a literal backstop — see `docs/VERSIONING.md`. **Module scope, not `whenReady()`:** it must precede any window, tray or login-item call, and `whenReady()` early-returns behind the OS-version and `/Applications` guards. Skipped when unpackaged so a dev toggle can't repoint the installed app's Run value at the dev binary. |
| `migrateLegacyWindowsLoginItem()` in `whenReady()` (`utils/launchAtLogin.ts`) | win32-only, packaged only | One-shot rehoming of a Run value written under the pre-AUMID name. Matches `launchItems` on the exe path rather than hardcoding the old name, preserves the Task Manager enabled state, and never throws. Without it, flipping the AUMID would strand the old value: Windows keeps launching the app while the toggle reads Disabled. |
| `Menu.setApplicationMenu(null)` in `whenReady()` | win32-only | Windows renders the default app menu as an in-window File/Edit/View strip. macOS keeps a menu: it supplies ⌘Q and the Edit-role clipboard accelerators. The `before-input-event` DevTools shortcut below exists because removing it also removed F12 / Ctrl+Shift+I. |
| Custom app menu in `whenReady()` | darwin-only | Electron's default macOS menu rebuilt from roles, except the Quit item: ⌘Q calls `requestQuit()` so it confirms like the tray's Quit (SAYSO-613). Other quits (updater, signals, OS shutdown/logout) skip the dialog, which is why it isn't a `before-quit` hook. Windows has no ⌘Q and no menu. |
| DevTools shortcut via `before-input-event` (`browser-window-created`) | win32, dev builds only | Restores F12 / Ctrl+Shift+I after the app menu is removed. macOS still has ⌥⌘I from its menu. |
| `WindowManager.getTitleBarConfig()` | per-platform | `titleBarStyle: 'hiddenInset'` on macOS; Window Controls Overlay (`'hidden'` + `titleBarOverlay`) on Windows, which has no `hiddenInset`. Used by splash, onboarding and app settings. **`titleBarOverlay` is not Windows-only:** `color`/`symbolColor` are (`@platform win32,linux`), but `height` applies on macOS too — it sizes the band the traffic lights sit in. Both platforms get `height`; only Windows gets the colours. |
| `'activate'` → `handleLauncherActivation()` | darwin-only | Dock click / re-open while running (SAYSO-435). Toggles the tray menu; an open splash, onboarding or settings window is focused instead, and signed-out / permissions-incomplete gets the splash. |
| `'second-instance'` → `handleLauncherActivation()` | win32-only | Windows has no `activate`: a taskbar, desktop or Start-menu shortcut click on a running app starts a second process whose lock loss forwards here (SAYSO-436). Same routing as the Dock, except it always **opens** the menu rather than toggling — the click usually blurs an open menu first and a second instance starts far slower than the toggle grace. A `sayso://` argv still goes to `handleDeepLink()`, and a click during boot (`launcherActivationReady` false) keeps the old `focusExistingWindow()`. |
| `armUnfocusedMenuDismissal()` | win32-only | Windows grants focus to the process the click launched — the short-lived second instance, not us — so a launcher-opened menu can show without focus, and a window that never had focus never blurs, which is the only thing that closes it. While shown unfocused it polls the cursor and closes the menu once the pointer leaves it, or after `UNFOCUSED_MENU_TIMEOUT_MS` (5s) untouched. Stands down the moment the menu gains focus. `app.focus({ steal: true })` is no help here: `steal` is macOS-only. |
| `skipTaskbar` on the coach and playbook configs (`windowManager.ts`) | win32-only | Windows gives every window its own taskbar button where the macOS Dock shows one per app; without it the two overlays would each claim one. Splash / onboarding / settings deliberately keep theirs. |
| `setVisibleOnAllWorkspaces` on the coach and playbook windows | darwin-only | Pins both overlays across Spaces and over fullscreen apps. Electron documents it as darwin/linux; it returns `false` on Windows, where `alwaysOnTop` alone covers it (there is no Electron API to pin across Windows virtual desktops). |

**Renderer-side platform seam.** `preload.ts` exposes `window.sayso.platform`
(`process.platform`, a static value — not a channel, so there is no main-side
handler, same as `indexHtmlPath`). Renderers must read it through
`src/utils/platform.ts` (`IS_MAC`, `IS_WINDOWS`), which mirrors
`electron/utils/platform.ts` for code that can't import the main-process module —
never `navigator.userAgent` or a raw `'darwin'`/`'win32'` literal.

That module also writes `document.documentElement.dataset.platform` as an import
side effect, so CSS can gate on the platform. Every window entry point imports
it for that, alongside `@/services/networkReporter`.

Gate on the **negation** — `:root:not([data-platform="darwin"])` — not on
`[data-platform="win32"]`, wherever the rule paints something macOS must not
get. The attribute only exists because of a side-effect import with no named
binding, which an editor's "remove unused imports" will happily delete. A
positive gate then paints nothing; the negation still paints. That is the whole
difference between a tray menu that looks wrong and a transparent, still
click-blocking rectangle. `TrayMenu.css` is the current example.

---

## Orphaned bridges (no main handler)

None. `upload-file`, `upload-both-files`, `demo-insight` and the legacy
`autoUpdater.on*` subscriptions were removed in the SAYSO-354 cleanup. Every
channel exposed in `preload.ts` now has a main-side counterpart — keep it that
way, and record new channels in the tables above.
