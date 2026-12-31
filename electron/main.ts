/// <reference path="./globals.d.ts" />
import type { 
  BrowserWindow as BrowserWindowType, 
  DevicePermissionHandlerHandlerDetails, 
  Tray as TrayType,
  WebContents
} from 'electron';
import type { Event } from 'electron';
import type {
  AuthUser
} from './globals';

import { app, BrowserWindow, ipcMain, screen as electronScreen, shell, globalShortcut, dialog, Tray, Menu, nativeTheme, powerMonitor } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { nativeImage } from 'electron/common';
import * as Sentry from '@sentry/electron/main';
import sentryConfig from './sentry.config';
import { WindowManager, type TrayMenuAnchor } from './utils/windowManager';
import { WINDOW_CONFIG } from './utils/windowConfig';
import { cornerResizeBounds } from './utils/cornerResize';
import { isOverCoachUi, parseUiRects, type UiRect } from './utils/coachHitTest';
import { loadRefreshToken, saveRefreshToken } from './utils/tokenStore';
import { resetPermissionsIfCertChanged } from './utils/permissionsMigration';
import { IS_MAC, IS_WINDOWS, ALLOW_VIBRANCY } from './utils/platform';
import { isWindowsTaskbarLight } from './utils/windowsTrayTheme';
import { classifyUpdaterError, isTransientNetworkError, updaterErrorMessage, READ_ONLY_VOLUME_MESSAGE } from './utils/transientErrors';
import { sendAppVersionReport, isRefusedReport } from './utils/appVersionReport';
import { collectDesktopHardware, isSameHardware } from './utils/desktopHardware';
import os from 'os';
import { enforceApplicationsFolderLocation, isOutsideApplicationsFolder } from './utils/applicationsFolder';
import { enforceMinimumMacOSVersion } from './utils/osVersion';
import { applyLaunchAtLoginDefault, migrateLegacyWindowsLoginItem, setLaunchAtLoginByUser } from './utils/launchAtLogin';
import { getAssetPath } from './utils/assetPath';
import { isGpuSafeMode, markGpuCrashReported, readGpuCrashMarker, recordGpuCrash, shouldRecordGpuCrash, shouldReportGpuCrash } from './utils/gpuCrashMarker';
import { trayIconFileName, EMBEDDED_TRAY_ICONS, resolveTrayIcon, createOncePerKey } from './utils/trayIcon';
import type { UpdateState } from './shared/update';
import { AuthManager } from './auth/AuthManager';
import type { AuthState } from './auth/AuthManager';
import * as audioManager from './audio/audioManager';
import type { CallAudioStats } from './audio/callAudioStats';
import * as permissions from './permissions/permissionsManager';
import * as cacheStore from './store/cacheManager';
import { callDetection, startMicActivityMonitor, stopMicActivityMonitor, isMicActivityMonitorRunning, type MicSession } from './callDetection/micActivityMonitor';
import { initQuitConfirm, requestQuit } from './utils/quitConfirm';
import { initCallPrompt, onCallCandidate, onCallEnded, showCallDetectedPrompt, hideCallDetectedPrompt, launchFromCallPrompt, setCallPromptHovered, onCallPromptShown, isCallPromptShowing, CALL_PROMPT_EXIT_MS } from './callDetection/callPrompt';
import { removeLegacyCacheFiles } from './store/persistentStore';
import { formatLogArgs } from './shared/redact';
import { enforceLogRetention } from './utils/logRetention';
import { noteCoachOpened, noteCoachClosed, getCoachOpener } from './utils/coachOpener';
import { resolveCoachLaunch, resolveAfterSplash } from './utils/coachLaunch';
import type { CoachOpener } from './shared/cueLaunchSource';

Sentry.init(sentryConfig);
// Persisted into native minidump events too, so emulated installs are filterable (SAYSO-479).
Sentry.setTag('arm64_translation', String(app.runningUnderARM64Translation));

// Read lazily, never captured at module scope: loadEnvironmentVariables() runs
// ~1100 lines below this point, so anything evaluated here sees an unset
// VITE_BACKEND_BASE_URL and would pin every main-process call to localhost in
// packaged builds. A getter keeps the DRY win without the ordering dependency.
const backendBaseUrl = () => process.env.VITE_BACKEND_BASE_URL || 'http://localhost:4000';
const pkg = require('../package.json') as {
  version: string;
  build_env?: string;
  app_id?: string;
  build?: { appId?: string };
};
const IS_STAGING = pkg.build_env === 'staging';

if (IS_STAGING) {
  // Give staging its own safeStorage keychain entry so it doesn't conflict
  // with production's "Sayso Safe Storage" item (different binary, same entry name = prompt every launch)
  app.setName('sayso-app-staging');
  app.setPath('userData', path.join(app.getPath('appData'), 'sayso-app-staging'));
} else if (!app.isPackaged) {
  // Dev runs (`npm run dev`) are unpackaged and carry no build_env, so without this
  // they fall through to the default "sayso-app" userData — the SAME directory the
  // installed production app uses — and pollute its auth/permissions state (e.g.
  // writing permissions-team-id.json, which then suppresses the prod cert migration).
  // Isolate dev into its own directory. (app.isPackaged is reliable here; NODE_ENV is not.)
  app.setName('sayso-app-dev');
  app.setPath('userData', path.join(app.getPath('appData'), 'sayso-app-dev'));
} else {
  // Production. Align the Electron app name with the display name ("Sayso") so the
  // safeStorage keychain item is named "Sayso Safe Storage" (matching the convention
  // other apps use) instead of "sayso-app Safe Storage". The default app name comes
  // from package.json ("sayso-app"); npm names must be lowercase, so we rename at
  // runtime here rather than in package.json.
  //
  // app.getName() also drives userData, so PIN it to the existing "sayso-app" dir —
  // otherwise renaming would relocate auth.json / permissions flags / logs and treat
  // every user as a fresh install. Bundle ID, code signature and Team ID come from
  // Info.plist and are unchanged, so the cert/TCC migration is unaffected.
  //
  // NOTE: this changes the keychain service name, so the new "Sayso Safe Storage"
  // item is created fresh (silently) on first login and the old "sayso-app Safe
  // Storage" item is left orphaned. Every existing user re-logs in once — intended.
  app.setName('Sayso');
  app.setPath('userData', path.join(app.getPath('appData'), 'sayso-app'));
}

// A GPU crash on this version puts the next launches in safe GPU mode (SAYSO-568).
// Must stay below the userData block above, which decides where the marker lives.
const gpuCrashMarker = IS_WINDOWS ? readGpuCrashMarker(app.getPath('userData')) : null;
const gpuSafeMode = isGpuSafeMode(gpuCrashMarker, pkg.version);
Sentry.setTag('gpu_safe_mode', String(gpuSafeMode));

// ─── Windows app identity (AppUserModelId) ───────────────────────────────────
// Windows keys three things off the AUMID: taskbar grouping, toast notification
// identity, and — the reason this exists — the value NAME that
// app.setLoginItemSettings() writes under HKCU\…\CurrentVersion\Run. Unset, Electron
// derives "electron.app.<app.name>", which matches neither our appId nor the AUMID
// electron-builder stamps on the Start Menu/desktop shortcuts. Pin it to the appId so
// all three agree.
//
// Sourced from package.json rather than hardcoded, but NOT from `build.appId`:
// electron-builder deletes the whole `build` key when it writes the packaged
// package.json (app-builder-lib ignoredPackageMetadataProperties), and it does so
// AFTER applying extraMetadata, so `build` is unreadable at runtime and cannot be
// injected back. Each channel therefore publishes a top-level `app_id` through
// extraMetadata, which survives — the same mechanism IS_STAGING's `build_env` uses.
// `build.appId` remains the dev fallback (on disk the key is still there), and the
// literal is a backstop so a missing key degrades instead of throwing at module
// scope, where a throw would kill the main process on every platform.
//
// Packaged only: an unpackaged dev run has no shortcuts to group with, and claiming
// the production AUMID would let a dev-build toggle overwrite the INSTALLED app's Run
// value with a path to the dev binary. Dev keeps Electron's default, consistent with
// the separate app name + userData dir above.
//
// Must stay at module scope: setAppUserModelId has to precede any window, tray,
// notification or login-item call, and everything in app.whenReady() runs behind
// early-return guards (OS version, /Applications) that would skip it.
const APP_ID = pkg.app_id ?? pkg.build?.appId ?? 'com.asksayso.app';
if (IS_WINDOWS && app.isPackaged) app.setAppUserModelId(APP_ID);

// ─── Auth: single source of truth ────────────────────────────────────────────
// Owns all token state for the app's lifetime. Renderers ask main via IPC.
export const authManager = new AuthManager();

// True when init() failed transiently at boot (offline at startup).
// The token-refreshed handler checks this to run the deferred profile/features fetch.
let startupOfflinePending = false;

function broadcastToAllWindows(channel: string, data?: unknown): void {
  BrowserWindow.getAllWindows().forEach((win: BrowserWindowType) => {
    if (!win.isDestroyed()) win.webContents.send(channel, data);
  });
}

function setAuthUser(user: AuthUser | null): void {
  global.authUser = user;
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.webContents.send('user-auth', { authUser: user });
  }
  if (global.mainWindow && !global.mainWindow.isDestroyed()) {
    global.mainWindow.webContents.send('user-auth', { authUser: user });
  }
}

/**
 * Temporarily off on every platform: the tour animations still show the old
 * coach widget. Skipping it here writes no status, so accounts that haven't seen
 * the tour still get it once this flips.
 *
 * SAYSO-571 restores this to `!IS_WINDOWS`, not `true`: the tour only has macOS
 * scenery so far (Windows version: SAYSO-422..426).
 */
const ONBOARDING_TOUR_AVAILABLE = false;

/**
 * Whether the onboarding window should be opened for the current account.
 *
 * SAYSO-338: a missing profile reads as `undefined`, which is NOT the same as
 * "onboarding is pending". Treating them alike meant any moment where main had
 * no profile forced onboarding open — including the reopen loop this issue is
 * about. Only a profile we actually hold gets to decide; a genuinely new user
 * carries an explicit `null` status and still gets onboarding.
 */
function shouldOpenOnboarding(): boolean {
  if (!ONBOARDING_TOUR_AVAILABLE) return false;
  if (onboardingStatusThisSession) return false;
  const profile = global.authUser || undefined;
  if (!profile) return false;
  const status = profile.onboarding_status;
  return status !== 'complete' && status !== 'dismissed';
}

// Onboarding status (SAYSO-338)
type OnboardingStatus = 'complete' | 'dismissed';

let onboardingStatusThisSession: OnboardingStatus | null = null;

const ONBOARDING_PUT_RETRY_DELAYS_MS = [1000, 3000, 10000, 30000];

const pendingOnboardingStatusPath = () =>
  path.join(app.getPath('userData'), 'pending-onboarding-status.json');

function writePendingOnboardingStatus(email: string, status: OnboardingStatus): void {
  try {
    fs.writeFileSync(pendingOnboardingStatusPath(), JSON.stringify({ email, status }));
  } catch (err) {
    console.warn('[onboarding] could not persist pending status:', (err as Error)?.message);
  }
}

function clearPendingOnboardingStatus(): void {
  try {
    fs.rmSync(pendingOnboardingStatusPath(), { force: true });
  } catch {}
}

// Bumped by every setOnboardingStatus() call. A retry chain carries the
// generation it was started with and stands down as soon as a newer write
// exists, so a slow 'dismissed' chain can't land after — and overwrite — a
// 'complete' that was decided later.
let onboardingStatusGeneration = 0;

async function pushOnboardingStatus(
  email: string,
  status: OnboardingStatus,
  generation: number,
  attempt = 0,
): Promise<void> {
  if (authManager.getState().user?.email !== email) {
    return;
  }
  if (generation !== onboardingStatusGeneration) {
    console.log(`[onboarding] dropping superseded '${status}' write`);
    return;
  }

  const token = await authManager.getAccessToken().catch(() => null);

  if (token) {
    // Re-check after the await — a newer status may have been set while the
    // token request was in flight.
    if (generation !== onboardingStatusGeneration) {
      console.log(`[onboarding] dropping superseded '${status}' write`);
      return;
    }
    try {
      await axios.put(
        `${backendBaseUrl()}/accounts/update-account`,
        { updateData: { onboarding_status: status } },
        { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 },
      );
      console.log(`[onboarding] status '${status}' persisted`);
      if (generation === onboardingStatusGeneration) clearPendingOnboardingStatus();
      return;
    } catch (err) {
      console.warn(`[onboarding] persisting '${status}' failed (attempt ${attempt + 1}):`, (err as Error)?.message);
      if (attempt >= ONBOARDING_PUT_RETRY_DELAYS_MS.length && !isTransientNetworkError(err)) {
        Sentry.captureException(err);
      }
    }
  }

  if (attempt >= ONBOARDING_PUT_RETRY_DELAYS_MS.length) {
    console.warn('[onboarding] giving up for now — the write will replay on next launch');
    return;
  }
  setTimeout(() => {
    void pushOnboardingStatus(email, status, generation, attempt + 1);
  }, ONBOARDING_PUT_RETRY_DELAYS_MS[attempt]);
}

function setOnboardingStatus(status: OnboardingStatus): void {
  if (onboardingStatusThisSession === 'complete' && status === 'dismissed') {
    console.log("[onboarding] ignoring 'dismissed' — already completed this session");
    return;
  }

  console.log(`[onboarding] status set to '${status}'`);
  onboardingStatusThisSession = status;

  const profile = global.authUser || undefined;
  if (profile) setAuthUser({ ...profile, onboarding_status: status });

  const email = authManager.getState().user?.email;
  if (!email) return;
  const generation = ++onboardingStatusGeneration;
  writePendingOnboardingStatus(email, status);
  void pushOnboardingStatus(email, status, generation);
}

function replayPendingOnboardingStatus(): void {
  let pending: { email?: string; status?: OnboardingStatus } | null = null;
  try {
    pending = JSON.parse(fs.readFileSync(pendingOnboardingStatusPath(), 'utf8'));
  } catch {
    return;
  }
  if (pending?.status !== 'complete' && pending?.status !== 'dismissed') {
    clearPendingOnboardingStatus();
    return;
  }
  if (!pending.email || pending.email !== authManager.getState().user?.email) {
    clearPendingOnboardingStatus();
    return;
  }
  console.log(`[onboarding] replaying pending status '${pending.status}' from a previous session`);
  onboardingStatusThisSession = pending.status;
  const profile = global.authUser || undefined;
  if (profile) setAuthUser({ ...profile, onboarding_status: pending.status });
  void pushOnboardingStatus(pending.email, pending.status, ++onboardingStatusGeneration);
}

// Backoff schedule for re-fetching the account profile after a failed attempt.
// The profile drives the tray's subscription-gated rows and the onboarding gate,
// and a single failed shot at boot used to leave it missing for the entire
// session — no retry, no re-broadcast, recoverable only by restarting.
const PROFILE_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

// The boot fetch and the startup-offline recovery both call scheduleProfileRetry
// independently. The `global.authUser` guard keeps two chains correct, but they
// double the request volume on exactly the flaky network that triggered them.
let profileRetryInFlight = false;

function scheduleProfileRetry(email: string | undefined, attempt = 0): void {
  // Only exhaustion releases the guard. A no-op call with no email must not,
  // or scheduleProfileRetry(state.user?.email) with an undefined email would
  // clear the flag out from under a chain that is still running and let the
  // next attempt-0 call start a second one — the exact duplication the flag
  // exists to prevent.
  if (attempt >= PROFILE_RETRY_DELAYS_MS.length) {
    profileRetryInFlight = false;
    return;
  }
  if (!email) return;
  if (attempt === 0 && profileRetryInFlight) {
    console.log('[MAIN] Profile retry already in flight — not starting a second chain');
    return;
  }
  profileRetryInFlight = true;
  setTimeout(async () => {
    if (global.authUser) {
      profileRetryInFlight = false;
      return;
    }
    if (authManager.getState().user?.email !== email) {
      profileRetryInFlight = false;
      return;
    }

    const token = await authManager.getAccessToken().catch(() => null);
    if (!token) {
      scheduleProfileRetry(email, attempt + 1);
      return;
    }
    try {
      const res = await axios.get(`${backendBaseUrl()}/accounts/${email}`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 5000,
      });
      profileRetryInFlight = false;
      setAuthUser(res.data.data);
      console.log('[MAIN] Profile retry succeeded — tray and onboarding gate now have the account');
      // The gate is otherwise consulted once, at whenReady or splash-login-success.
      // Without this a boot fetch that only lands on retry leaves the user with no
      // onboarding for the entire session, even though their profile says pending.
      maybeOpenOnboardingLate();
    } catch (err) {
      console.warn(`[MAIN] Profile retry ${attempt + 1}/${PROFILE_RETRY_DELAYS_MS.length} failed:`, (err as Error)?.message);
      scheduleProfileRetry(email, attempt + 1);
    }
  }, PROFILE_RETRY_DELAYS_MS[attempt]);
}

/**
 * Re-evaluates the onboarding gate after a late-arriving profile. Deliberately
 * conservative: a profile can land up to ~52 s after boot, or later still after
 * a reconnect, so it never pops the tour over a splash, a tour already showing,
 * or a coach/playbook window the user is actively working in.
 */
function maybeOpenOnboardingLate(): void {
  if (splashWindowInstance && !splashWindowInstance.isDestroyed()) return;
  if (onboardingWindowInstance && !onboardingWindowInstance.isDestroyed()) return;
  if (isCoachWindowOpen() || isPlaybookWindowOpen()) return;
  if (!shouldOpenOnboarding()) return;
  console.log('[MAIN] Profile arrived late and onboarding is pending — opening onboarding window');
  createOnboardingWindow();
}

let authUserReady: Promise<void> = Promise.resolve();

// Fetches the full account profile into global.authUser (main's source of truth
// for subscription/onboarding state and the tray's logged-in display). Mirrors
// the silent-restore fetch at startup. Never throws — on failure the tray falls
// back to its logged-out state, same as the restore path.
async function loadAuthUserProfile(accessToken: string, email: string | undefined): Promise<void> {
  if (!email) return;
  try {
    const res = await axios.get(`${backendBaseUrl()}/accounts/${email}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 5000,
    });
    setAuthUser(res.data.data);
	maybeReportAppVersion(backendBaseUrl(), accessToken, res.data.data);
  } catch (err) {
    console.warn('[MAIN] sign-in: profile fetch failed — retrying in background', (err as Error)?.message);
    if (!isTransientNetworkError(err)) Sentry.captureException(err);
    scheduleProfileRetry(email);
  }
}

// The full session load an authenticated boot runs at whenReady: reconcile every cached
// value, fetch the account profile and report the app version. Shared by both boot
// branches — the permissions splash runs it un-awaited so a session that never presses
// Continue is still loaded. Never throws — each leg owns its recovery. The caller owns
// replayPendingOnboardingStatus(), which must run exactly once per path.
async function loadBootSession(accessToken: string, email: string | undefined): Promise<void> {
  const headers = { Authorization: `Bearer ${accessToken}` };

  // A restored session never emits 'signed-in', so the monitor starts here too.
  startMicActivityMonitor();

  void cacheStore.refreshKey('playbooks', accessToken)
    .catch((err) => cacheStore.reportCacheFailure('playbooks', err));
  void cacheStore.refreshKey('openLastUsed', accessToken)
    .catch((err) => cacheStore.reportCacheFailure('openLastUsed', err));
  cacheStore.refreshKey('callDetectionPromptEnabled', accessToken).catch((err) => {
    cacheStore.reportCacheFailure('callDetectionPromptEnabled', err);
    cacheStore.scheduleRetry('callDetectionPromptEnabled');
  });
  cacheStore.refreshKey('echoCancellationEnabled', accessToken).catch((err) => {
    cacheStore.reportCacheFailure('echoCancellationEnabled', err);
    cacheStore.scheduleRetry('echoCancellationEnabled');
  });

  const [profileResult, fontSizeResult, featuresResult] = await Promise.allSettled([
    axios.get(`${backendBaseUrl()}/accounts/${email}`, { headers, timeout: 5000 }),
    cacheStore.refreshKey('fontSize', accessToken),
    cacheStore.refreshKey('enabledFeatures', accessToken),
  ]);

  if (profileResult.status === 'fulfilled') {
    // The session can end while the fetch is in flight (tray Log Out, or a sign-out
    // from the splash). Never repopulate a profile for a user who is no longer signed
    // in — the same guard scheduleProfileRetry already makes.
    if (authManager.getState().user?.email === email) {
      setAuthUser(profileResult.value.data.data);
    } else {
      console.log('[MAIN] boot session load: session changed during the profile fetch — dropping it');
    }
  } else {
    console.warn('[MAIN] Silent auth succeeded but profile fetch failed — retrying in background', profileResult.reason);
    if (!isTransientNetworkError(profileResult.reason)) Sentry.captureException(profileResult.reason);
    scheduleProfileRetry(email);
  }

  if (fontSizeResult.status === 'rejected') {
    cacheStore.reportCacheFailure('fontSize', fontSizeResult.reason);
    cacheStore.scheduleRetry('fontSize');
  }

  if (featuresResult.status === 'rejected') {
    cacheStore.reportCacheFailure('enabledFeatures', featuresResult.reason);
    cacheStore.scheduleRetry('enabledFeatures');
  }

  maybeReportAppVersion(backendBaseUrl(), accessToken, global.authUser);
}

authManager.on('signed-in', (state: AuthState) => {
  console.log('[AuthManager] signed-in:', state.user?.email);
  global.authAccessToken = state.accessToken;
  startMicActivityMonitor();
  broadcastToAllWindows('auth:state', { user: state.user, isAuthenticated: state.isAuthenticated, accessToken: state.accessToken });
  if (state.accessToken) {
    // Load the account profile into global.authUser now, so the tray shows the
    // logged-in state and the onboarding gate sees the real onboarding_status.
    authUserReady = loadAuthUserProfile(state.accessToken, state.user?.email);
    // Configuration now survives sign-out, so a same-machine account switch is
    // the only thing left that can invalidate it. Runs before the new session's
    // fetches so nothing lands on top of the previous user's values.
    cacheStore.setAccount(state.user?.id ?? null);
    cacheStore.refreshKey('enabledFeatures', state.accessToken).catch((err) => {
      cacheStore.reportCacheFailure('enabledFeatures', err);
      cacheStore.scheduleRetry('enabledFeatures');
    });
    // Font size was never fetched on this path — only at boot and on
    // offline recovery — so a re-login after a session expiry left it at 's'.
    cacheStore.refreshKey('fontSize', state.accessToken).catch((err) => {
      cacheStore.reportCacheFailure('fontSize', err);
      cacheStore.scheduleRetry('fontSize');
    });
    void cacheStore.refreshKey('playbooks', state.accessToken)
      .catch((err) => cacheStore.reportCacheFailure('playbooks', err));
    void cacheStore.refreshKey('openLastUsed', state.accessToken)
      .catch((err) => cacheStore.reportCacheFailure('openLastUsed', err));
    cacheStore.refreshKey('callDetectionPromptEnabled', state.accessToken).catch((err) => {
      cacheStore.reportCacheFailure('callDetectionPromptEnabled', err);
      cacheStore.scheduleRetry('callDetectionPromptEnabled');
    });
    cacheStore.refreshKey('echoCancellationEnabled', state.accessToken).catch((err) => {
      cacheStore.reportCacheFailure('echoCancellationEnabled', err);
      cacheStore.scheduleRetry('echoCancellationEnabled');
    });
  }
});

authManager.on('signed-out', () => {
  console.log('[AuthManager] signed-out');
  stopMicActivityMonitor();
  global.authAccessToken = null;
  global.authRefreshToken = null;
  setAuthUser(null);
  onboardingStatusThisSession = null;
  cacheStore.clearFor('sign-out');
  cacheStore.cancelAllRetries();
  broadcastToAllWindows('auth:state', { user: null, isAuthenticated: false, accessToken: null });
  broadcastToAllWindows('auth-session-expired');   // backward-compat for unmigrated windows
  broadcastToAllWindows('auth:session-expired');
  tearDownSignedInWindows();
});

authManager.on('token-refreshed', async (state: AuthState) => {
  console.log('[AuthManager] token-refreshed');
  global.authAccessToken = state.accessToken;
  broadcastToAllWindows('auth:state', { user: state.user, isAuthenticated: state.isAuthenticated, accessToken: state.accessToken });
  broadcastToAllWindows('auth:token-refreshed');
  // Also broadcast old event so any remaining unmigrated axios listeners stay warm
  broadcastToAllWindows('auth-tokens-refreshed', { accessToken: state.accessToken, refreshToken: '' });
  // Keep the active audio WebSocket's token current so reconnects after a refresh
  // don't fail with an expired JWT. updateToken() stores the value and the next
  // _connect() call will embed it in the WebSocket URL query string.
  if (state.accessToken) {
    audioManager.updateCueToken(state.accessToken);
  }

  // Startup-offline recovery: the first successful refresh after init() failed
  // transiently at boot. Run the deferred profile/features/font-size fetch now.
  if (startupOfflinePending && state.isAuthenticated) {
    startupOfflinePending = false;
    startMicActivityMonitor();
    console.log('[MAIN] Startup-offline recovery — fetching profile and features');
    void cacheStore.refreshKey('playbooks', state.accessToken!)
      .catch((err) => cacheStore.reportCacheFailure('playbooks', err));
    void cacheStore.refreshKey('openLastUsed', state.accessToken!)
      .catch((err) => cacheStore.reportCacheFailure('openLastUsed', err));
    cacheStore.refreshKey('callDetectionPromptEnabled', state.accessToken!).catch((err) => {
      cacheStore.reportCacheFailure('callDetectionPromptEnabled', err);
      cacheStore.scheduleRetry('callDetectionPromptEnabled');
    });
    cacheStore.refreshKey('echoCancellationEnabled', state.accessToken!).catch((err) => {
      cacheStore.reportCacheFailure('echoCancellationEnabled', err);
      cacheStore.scheduleRetry('echoCancellationEnabled');
    });
    const headers = { Authorization: `Bearer ${state.accessToken}` };
    const [profileResult, fontSizeResult, featuresResult] = await Promise.allSettled([
      axios.get(`${backendBaseUrl()}/accounts/${state.user?.email}`, { headers, timeout: 5000 }),
      cacheStore.refreshKey('fontSize', state.accessToken!),
      cacheStore.refreshKey('enabledFeatures', state.accessToken!),
    ]);
    if (profileResult.status === 'fulfilled') {
      setAuthUser(profileResult.value.data.data);
	  maybeReportAppVersion(backendBaseUrl(), state.accessToken!, profileResult.value.data.data);
      // This was the one profile-success path that skipped the gate — its own
      // failure branch reaches it via scheduleProfileRetry, so launching offline
      // and recovering left the user with no onboarding for the whole session.
      replayPendingOnboardingStatus();
      maybeOpenOnboardingLate();
    } else {
      console.warn('[MAIN] Startup-offline recovery: profile fetch failed — retrying in background', profileResult.reason);
      if (!isTransientNetworkError(profileResult.reason)) Sentry.captureException(profileResult.reason);
      scheduleProfileRetry(state.user?.email);
    }
    if (fontSizeResult.status === 'rejected') {
      cacheStore.reportCacheFailure('fontSize', fontSizeResult.reason);
      cacheStore.scheduleRetry('fontSize');
    }
    if (featuresResult.status === 'rejected') {
      cacheStore.reportCacheFailure('enabledFeatures', featuresResult.reason);
      cacheStore.scheduleRetry('enabledFeatures');
    }
  }
});

authManager.on('session-expired', () => {
  console.log('[AuthManager] session-expired');
  stopMicActivityMonitor();
  global.authAccessToken = null;
  global.authRefreshToken = null;
  setAuthUser(null);
  onboardingStatusThisSession = null;
  cacheStore.clearFor('session-expired');
  cacheStore.cancelAllRetries();
  broadcastToAllWindows('auth:state', { user: null, isAuthenticated: false, accessToken: null });
  broadcastToAllWindows('auth-session-expired');   // backward-compat
  broadcastToAllWindows('auth:session-expired');
  // Stop reconnect loops that have no valid token, and close the secondary
  // windows so the user isn't left clicking around with broken auth
  tearDownSignedInWindows();
  createSplashWindow({ reason: 'session-expired' });
});

// Call detection (SAYSO-528). Monitor runs while signed in; the subscription is
// checked per call because the profile can land after 'signed-in'. A candidate
// shows the "Launch Sayso?" prompt (SAYSO-529, electron/callDetection/callPrompt.ts).
// The "Meeting detection" setting (SAYSO-531) gates only the prompt, read from
// the cache so a call never waits on the network; the monitor keeps running.
const hasActiveSubscription = () => !!global.authUser && global.authUser.subscription_plan_id !== null;
// No prompt during first-run setup (SAYSO-627). Live grants alone aren't enough:
// they land before the splash's Continue / Quit and Reopen, so an open splash or
// onboarding window still counts as setup.
const isSetupComplete = () =>
  permissions.isPermissionsComplete() && !isSplashWindowOpen() && !isOnboardingWindowOpen();

initCallPrompt({
  canPrompt: () =>
    hasActiveSubscription()
    && isSetupComplete()
    && global.networkState !== 'reconnecting'
    && cacheStore.getValue('callDetectionPromptEnabled'),
  isCoachOpen: () => !!isCoachWindowOpen(),
  isCueActive: () => audioManager.isCueActive(),
  openWindow: () => createCallPromptWindow(),
  closeWindow: (animate) => closeCallPromptWindow(animate),
  promoteWindow: (reason) => promoteCallPromptWindow(reason === 'coach-opened'),
});

// Quit confirmation (SAYSO-613). "Call detection active" is the effective gate
// for the prompt minus the network: reconnecting doesn't turn detection off.
initQuitConfirm({
  isCueActive: () => audioManager.isCueActive(),
  isCallDetectionActive: () =>
    isMicActivityMonitorRunning()
    && hasActiveSubscription()
    && isSetupComplete()
    && !!cacheStore.getValue('callDetectionPromptEnabled'),
  isQuitting: () => isAppQuitting,
});

callDetection.on('call-candidate', (session: MicSession) => {
  console.log(`[CallDetection] call detected: ${session.appKey} (session ${session.id})`);
  onCallCandidate(session);
});

callDetection.on('call-ended', (session: MicSession) => {
  console.log(`[CallDetection] call ended: ${session.appKey} (session ${session.id})`);
  onCallEnded(session);
});

let autoUpdater: import('electron-updater').AppUpdater | null = null;

function semverGt(a: string, b: string): boolean {
  // Strip pre-release suffix (e.g. "1.2.0-beta.1" → "1.2.0") before comparing
  const parse = (v: string) => v.replace(/^v/, '').split('-')[0].split('.').map(Number);
  const [aMaj, aMin, aPat] = parse(a);
  const [bMaj, bMin, bPat] = parse(b);
  if (aMaj !== bMaj) return aMaj > bMaj;
  if (aMin !== bMin) return aMin > bMin;
  return aPat > bPat;
}

// ─── Update State Machine ─────────────────────────────────────────────────────
let updateState: UpdateState = {
  phase: 'idle',
  currentVersion: app.getVersion(),
  newVersion: null,
  progressPercent: 0,
  errorMessage: null,
};

let updateDeferralTimer: ReturnType<typeof setTimeout> | null = null;

function setUpdateState(partial: Partial<UpdateState>): void {
  updateState = { ...updateState, ...partial };
  broadcastUpdateState();
}

function broadcastUpdateState(): void {
  const targets: Array<BrowserWindowType | null | undefined> = [
    splashWindowInstance,
    trayMenuWindow,
    global.appSettingsWindow as BrowserWindowType | null,
  ];
  for (const win of targets) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('update:state-changed', updateState);
    }
  }
}

/**
 * Single funnel for every updater failure. electron-updater reports the same
 * failure twice (it emits 'error' *and* rejects the promise), so all call sites
 * race to write this state — routing them through one function is what keeps
 * the phase and the message consistent no matter which one lands last.
 *
 * 'read-only-volume' gets its own phase rather than 'error': the update didn't
 * fail, the app is in the wrong place, and no amount of retrying fixes that.
 */
function setUpdateError(err: any): void {
  setUpdateState({
    phase: classifyUpdaterError(err) === 'read-only-volume' ? 'blocked' : 'error',
    errorMessage: updaterErrorMessage(err),
  });
}

/**
 * Pre-flight gate for both update entry points. Squirrel can't write to a
 * bundle running from a .dmg or an App Translocation mount, so calling into
 * electron-updater from there only produces a raw Squirrel error — answer with
 * the actionable message instead of letting the call through.
 *
 * Defence in depth: enforceApplicationsFolderLocation() in whenReady() means
 * no user, staging or production, should ever be here under normal operation —
 * this only fires if that check itself failed (see the fail-closed handling
 * in isOutsideApplicationsFolder()).
 */
function isUpdateBlockedByLocation(): boolean {
  if (!isOutsideApplicationsFolder()) return false;
  setUpdateState({ phase: 'blocked', errorMessage: READ_ONLY_VOLUME_MESSAGE });
  return true;
}

function isCoachSessionActive(): boolean {
  return audioManager.isCueActive();
}

function openSplashForUpdate(): void {
  if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
    splashWindowInstance.webContents.send('update:state-changed', updateState);
    splashWindowInstance.focus();
  } else {
    try {
      createSplashWindow();
    } catch (err) {
      Sentry.captureException(err);
    }
  }
}

function scheduleUpdateDeferralRecheck(): void {
  if (updateDeferralTimer) clearTimeout(updateDeferralTimer);
  updateDeferralTimer = setTimeout(() => {
    updateDeferralTimer = null;
    if (updateState.phase !== 'available') return;
    if (!isCoachSessionActive()) {
      openSplashForUpdate();
    } else {
      scheduleUpdateDeferralRecheck();
    }
  }, 10 * 60 * 1000);
}
// ─────────────────────────────────────────────────────────────────────────────

// Global error handler to prevent app crashes from unhandled exc eptions
// (e.g. native module failures on unsupported hardware)
process.on('uncaughtException', (error) => {
  console.error('[MAIN] Uncaught Exception:', error);
  Sentry.captureException(error);
  // Do NOT exit the process. This allows the app to stay alive
  // so the auto-updater can still run or the user can see an error UI.
});

if (app.isPackaged) {
  const { autoUpdater: updater } = require('electron-updater');
  const log = require('electron-log');

  updater.logger = log;
  updater.logger.transports.file.level = 'info';
  log.info('Auto-updater initialized');

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  if (IS_STAGING) {
    updater.allowPrerelease = true;
    updater.channel = 'staging';
  }

  updater.on('checking-for-update', () => {
    log.info('Checking for updates...');
    setUpdateState({ phase: 'checking', errorMessage: null });
  });

  updater.on('update-available', (info: { version: string }) => {
    log.info('Update available:', info.version);
    const current = app.getVersion();
    if (!semverGt(info.version, current)) {
      log.warn(`[Updater] Ignoring update to ${info.version} — not newer than current ${current}`);
      setUpdateState({ phase: 'idle', newVersion: null });
      if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
        splashWindowInstance.webContents.send('update-check-complete');
      }
      return;
    }
    setUpdateState({ phase: 'available', newVersion: info.version });

    if (isCoachSessionActive()) {
      // Don't interrupt an active call — defer splash; tray entry still shows via broadcastUpdateState
      scheduleUpdateDeferralRecheck();
    } else {
      openSplashForUpdate();
    }
  });

  updater.on('update-not-available', (info: { version: string }) => {
    log.info('Update not available. Current version:', info.version);
    setUpdateState({ phase: 'idle', newVersion: null });
    // Signal splash to stop showing the loader (no update found)
    if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
      splashWindowInstance.webContents.send('update-check-complete');
    }
  });

  updater.on('error', (err: Error & { statusCode?: number }) => {
    log.error('Error in auto-updater:', err);
    if (classifyUpdaterError(err) === 'fatal') Sentry.captureException(err);
    setUpdateError(err);
  });

  updater.on('download-progress', (progressObj: { percent?: number; transferred?: number; total?: number; bytesPerSecond?: number }) => {
    const percent = progressObj.percent ?? 0;
    const speed = progressObj.bytesPerSecond ?? 0;
    log.info(`Download progress: ${percent.toFixed(1)}% - Speed: ${speed} bytes/sec`);
    setUpdateState({ phase: 'downloading', progressPercent: percent });
  });

  updater.on('update-downloaded', (info: { version: string }) => {
    log.info('Update downloaded:', info.version);
    setUpdateState({ phase: 'downloaded' });
    setImmediate(() => {
      try {
        // macOS: launchd sometimes pends Squirrel's submitted ShipIt job
        // instead of spawning it ("pended nondemand spawn = semaphore" in
        // `launchctl print`, `runs = 0`) — typically every update after the
        // first successful one since boot. The app then quits but never
        // installs or relaunches, with no error surfaced anywhere. Spawn a
        // detached watcher that outlives this process: once we exit, if the
        // ShipIt job was submitted but never ran, kick it manually.
        // `launchctl kickstart` on the pended job reliably completes the
        // install + relaunch; if Squirrel's own spawn worked (runs >= 1) the
        // watcher is a no-op, so it can never double-install.
        // The watchdog is best-effort: its own try/catch guarantees a spawn
        // failure degrades to "no watchdog", never to "no install".
        if (process.platform === 'darwin') {
          try {
            const shipItLabel = `${IS_STAGING ? 'com.asksayso.app.staging' : 'com.asksayso.app'}.ShipIt`;
            const watchdogLog = path.join(app.getPath('logs'), 'shipit-watchdog.log');
            // Ensure the log dir exists — a failed `exec >>` redirect would
            // abort the whole watchdog script.
            fs.mkdirSync(path.dirname(watchdogLog), { recursive: true });
            const watcherScript = [
              // Everything below lands in a log file so the outcome (no-op,
              // kickstart, timeout) is diagnosable after the fact.
              `exec >> "${watchdogLog}" 2>&1`,
              `echo "[$(date '+%Y-%m-%d %H:%M:%S')] armed for ${shipItLabel}; waiting on pid ${process.pid}"`,
              `i=0`,
              // Wait (max ~10 min) for the app process to exit.
              `while kill -0 ${process.pid} 2>/dev/null; do i=$((i+1)); [ $i -gt 600 ] && { echo "app never exited — giving up"; exit 0; }; sleep 1; done`,
              // Grace period for Squirrel's own ShipIt spawn to do its job.
              `sleep 6`,
              // Only intervene if the job is loaded but never ran. NOTE: this
              // parses `launchctl print` output ("runs = 0"), a private format
              // with no stability guarantee — if a macOS release changes it,
              // the watchdog degrades to a logged no-op, never a false kick.
              `if launchctl print "gui/$(id -u)/${shipItLabel}" 2>/dev/null | grep -q "runs = 0"; then`,
              `  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ShipIt job never ran — kickstarting"`,
              `  launchctl kickstart "gui/$(id -u)/${shipItLabel}" && echo "kickstart ok" || echo "kickstart failed (exit $?)"`,
              `else`,
              `  echo "[$(date '+%Y-%m-%d %H:%M:%S')] ShipIt ran normally — no-op"`,
              `fi`,
            ].join('\n');
            spawn('/bin/sh', ['-c', watcherScript], { detached: true, stdio: 'ignore' }).unref();
            log.info(`[Updater] Spawned ShipIt watchdog for ${shipItLabel} (outcome log: ${watchdogLog})`);
          } catch (watchdogErr) {
            log.warn('[Updater] Failed to spawn ShipIt watchdog — continuing with install', watchdogErr);
          }
        }
        app.removeAllListeners('window-all-closed');
        updater.quitAndInstall(true, true);
      } catch (err) {
        Sentry.captureException(err);
        setUpdateState({
          phase: 'error',
          errorMessage: 'Failed to install update. Please restart the app manually.',
        });
      }
    });
  });

  autoUpdater = updater;
}

// Add file logging for production
function setupLogging() {
  // Always create a debug file to see what's happening
  const debugPath = path.join(app.getPath('userData'), 'debug-startup.log');
  
  try {
    const debugInfo = {
      timestamp: new Date().toISOString(),
      appName: app.getName(),
      nodeEnv: process.env.NODE_ENV,
      userDataPath: app.getPath('userData'),
      processType: process.type
    };

    fs.writeFileSync(debugPath, JSON.stringify(debugInfo, null, 2));
  } catch (error) {
    console.error('[DEBUG] Error creating debug file:', error);
    Sentry.captureException(error);
  }
  
  // Then proceed with normal logging setup
  if (process.env.NODE_ENV === 'production') {
    const logDir = path.join(app.getPath('userData'), 'logs');
    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch (err) {
      console.error('[MAIN] File logging disabled — cannot create log dir:', err);
      Sentry.captureException(err, { tags: { log_setup: 'mkdir' }, extra: { logDir } });
      return;
    }

    const logFile = path.join(logDir, `sayso-${new Date().toISOString().split('T')[0]}.log`);
    
    // Redirect console.log to both console and file
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalInfo = console.info;
    const originalDebug = console.debug;
    
    // THE serialization boundary for the log file. Redaction lives here and
    // nowhere else, so no call site can reintroduce the leak that SAYSO-460
    // found
    function writeToFile(level: string, ...args: any[]) {
      const timestamp = new Date().toISOString();
      const message = formatLogArgs(args);

      const logEntry = `[${timestamp}] [${level}] ${message}\n`;

      try {
        fs.appendFileSync(logFile, logEntry);
      } catch (err: any) {
        // Fallback to original console if file writing fails
        originalError(`Failed to write to log file: ${err.message}`);
      }
    }

    console.log = (...args) => {
      originalLog(...args);
      writeToFile('INFO', ...args);
    };

    console.error = (...args) => {
      originalError(...args);
      writeToFile('ERROR', ...args);
    };

    console.warn = (...args) => {
      originalWarn(...args);
      writeToFile('WARN', ...args);
    };

    // Nothing calls these two today. They are patched anyway because Sentry's
    // console integration already captures every level — so a future
    // `console.info(err)` would reach Sentry while silently missing both the log
    // file and the redaction above.
    console.info = (...args) => {
      originalInfo(...args);
      writeToFile('INFO', ...args);
    };

    console.debug = (...args) => {
      originalDebug(...args);
      writeToFile('DEBUG', ...args);
    };

    // After the patch, so the pruner's own output is persisted; before the first
    // real write, so purging today's contaminated file can't race an append.
    enforceLogRetention(logDir);

    console.log(`[MAIN] Logging to file: ${logFile}`);
  }
}

// ===== CACHED CONFIG =====
//
// The values, their shape rules and their persistence live in electron/store.
// main.ts keeps only the wiring: how to reach the backend, who is signed in,
// and which windows each value is broadcast to.
cacheStore.initCacheManager({
  backendBaseUrl,
  getAccessToken: () => authManager.getAccessToken().catch(() => null),
  isAuthenticated: () => authManager.getState().isAuthenticated,
  getAccountId: () => authManager.getState().user?.id ?? null,
  broadcast: (target, channel, payload) => {
    switch (target) {
      case 'all-windows':
        broadcastToAllWindows(channel, payload);
        return;
      case 'coach-and-playbook':
        if (isCoachWindowOpen()) global.coachWindow!.webContents.send(channel, payload);
        if (isPlaybookWindowOpen()) global.playbookWindow!.webContents.send(channel, payload);
        return;
      case 'playbook':
        if (isPlaybookWindowOpen()) global.playbookWindow!.webContents.send(channel, payload);
        return;
    }
  },
});
async function reportAppVersionIfChanged(baseUrl: string, accessToken: string, user: AuthUser): Promise<void> {
	const runningVersion = app.getVersion();
	// SAYSO-740: the machine too, so existing installs report it on their next launch and a
	// moved account picks up the new machine.
	const hardware = collectDesktopHardware({
		cpuModels: os.cpus().map((cpu) => cpu.model),
		totalMemBytes: os.totalmem(),
		processArch: process.arch,
		runningUnderArm64Translation: app.runningUnderARM64Translation,
	});
	if (runningVersion === user.desktop_app_latest_version && isSameHardware(hardware, user.desktop_app_hardware)) return;
	const osLabel = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform;
	await sendAppVersionReport(axios.put, baseUrl, accessToken, runningVersion, `${osLabel} ${process.getSystemVersion()}`, hardware);
}

function maybeReportAppVersion(baseUrl: string, accessToken: string, user: AuthUser | false | null): void {
	if (!app.isPackaged || IS_STAGING || !user) return;
	reportAppVersionIfChanged(baseUrl, accessToken, user).catch((err) => {
		console.warn('[MAIN] Failed to report app version:', err?.message);
		if (!isRefusedReport(err) && !isTransientNetworkError(err)) Sentry.captureException(err);
	});
}

// ===== HELPER FUNCTIONS =====
function isCoachWindowOpen() {
  return global.coachWindow && !global.coachWindow.isDestroyed();
}
function isAppSettingsWindowOpen() {
  return global.appSettingsWindow && !global.appSettingsWindow.isDestroyed();
}
function isPlaybookWindowOpen() {
  return global.playbookWindow && !global.playbookWindow.isDestroyed();
}
function isSplashWindowOpen() {
  return !!splashWindowInstance && !splashWindowInstance.isDestroyed();
}
function isOnboardingWindowOpen() {
  return !!onboardingWindowInstance && !onboardingWindowInstance.isDestroyed();
}

/**
 * Releases everything that only makes sense while a user is signed in: the Cue
 * websocket reconnect loop, which has no valid token to reconnect with, and the
 * secondary windows that assume an authenticated session.
 *
 * Shared by both ways a session ends — an explicit logout and an expired session.
 * Those two paths had drifted: only the expiry path closed the windows, so
 * logging out left the coach window floating on screen after the user was
 * already back at the login form. Keep them calling this, not their own copies.
 *
 * Idempotent: stop() early-returns when not streaming, and the window checks
 * guard against destroyed handles.
 */
function tearDownSignedInWindows(): void {
  // Stop the Cue reconnect loop (no valid token to reconnect with). The streamer
  // lives in audioManager now; this is the same shouldReconnect=false + stop(false).
  audioManager.stopCueForSessionExpired();
  hideCallDetectedPrompt('signed-out');
  if (isCoachWindowOpen()) global.coachWindow!.close();
  if (isPlaybookWindowOpen()) global.playbookWindow!.close();
  closeOnboardingWindowForSignOut();
}
function windowSourceFromEvent(event: Electron.IpcMainEvent): 'coach' | 'independent' {
  const coach = global.coachWindow;
  if (coach && !coach.isDestroyed() && event.sender === coach.webContents) {
    return 'coach';
  }
  return 'independent';
}
function broadcastAppSettingsWindowState(isOpen: boolean) {
  const payload = { isOpen };
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.webContents.send('app-settings-window-state', payload);
  }
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.webContents.send('app-settings-window-state', payload);
  }
}
function broadcastPlaybookWindowState(isOpen: boolean) {
  const payload = { isOpen };
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.webContents.send('playbook-window-state', payload);
  }
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.webContents.send('playbook-window-state', payload);
  }
}

// ===== CUSTOM TRAY MENU WINDOW =====
let tray: TrayType | null = null;
let trayMenuWindow: BrowserWindowType | null = null;
let trayMenuShownAt = 0;
const TRAY_BLUR_GRACE_MS = 250;
// What the open menu is positioned against. Kept for the menu's lifetime, not
// just the reveal: the renderer re-measures after showing and the resulting
// set-tray-menu-height re-position must not jump a Dock-opened menu to the Dock.
let trayMenuAnchor: TrayMenuAnchor = 'cursor';
let trayMenuHiddenAt = 0;
// A Dock click on an open menu blurs it (hiding it) just before 'activate'
// fires; without this the activate would immediately re-show it.
const LAUNCHER_TOGGLE_GRACE_MS = 300;
// Set once boot has restored the session, built the tray and routed the first
// window. A Windows launcher click or a launch-coach link can arrive during boot,
// when opening the menu or a splash isn't safe yet.
let launcherActivationReady = false;
// Windows: a launcher-opened menu may never be given focus, and blur is the only
// thing that closes it. Without focus it closes itself instead — after this
// long untouched, or as soon as the pointer leaves it (SAYSO-436).
const UNFOCUSED_MENU_TIMEOUT_MS = 5000;
const UNFOCUSED_MENU_POLL_MS = 200;
let unfocusedMenuTimer: NodeJS.Timeout | null = null;
let onboardingWindowInstance: BrowserWindowType | null = null;
let onboardingClosedIntentionally = false;
let isAppQuitting = false;

// Ensure isAppQuitting is set before any window close events fire, regardless
// of whether the process is terminated via Cmd+Q, SIGTERM, or SIGINT.
process.on('SIGTERM', () => { isAppQuitting = true; app.quit(); });
process.on('SIGINT',  () => { isAppQuitting = true; app.quit(); });

function sendToOnboardingWindow(channel: string) {
  if (onboardingWindowInstance && !onboardingWindowInstance.isDestroyed()) {
    onboardingWindowInstance.webContents.send(channel);
  }
}

function closeOnboardingWindowForSignOut(): void {
  if (!onboardingWindowInstance || onboardingWindowInstance.isDestroyed()) return;
  console.log('[onboarding] closing — session ended');
  onboardingClosedIntentionally = true;
  onboardingWindowInstance.close();
}
/**
 * Creates and positions the custom tray menu window near the tray icon
 */
// Windows shows the longer "Alt + Shift + S" combo, so its menu needs a little more room.
const TRAY_MENU_WIDTH = IS_WINDOWS ? 270 : 230;
function createTrayMenuWindow() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    if (trayMenuWindow.isVisible()) {
      hideTrayMenu();
    } else {
      showTrayMenu();
    }
    return;
  }

  const preloadScriptPath = path.join(__dirname, 'preload.js');

  // Create a frameless, always-on-top window
  trayMenuWindow = new BrowserWindow({
    width: TRAY_MENU_WIDTH,
    height: 92,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    vibrancy: ALLOW_VIBRANCY ? 'menu' : undefined,
    visualEffectState: ALLOW_VIBRANCY ? 'active' : undefined,
    backgroundColor: (ALLOW_VIBRANCY || IS_WINDOWS) ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#1f2937' : '#F9FAFB'),
    webPreferences: {
      preload: preloadScriptPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  const trayMenuUrl = isDev
    ? 'http://localhost:5173/tray-menu.html'
    : `file://${path.join(__dirname, '../dist/tray-menu.html')}`;

  if (trayMenuWindow) {
    trayMenuWindow.loadURL(trayMenuUrl);
    
    trayMenuWindow.on('closed', () => {
        trayMenuWindow = null;
    });

    trayMenuWindow.on('blur', () => {
        // Ignore blur events that fire during/right after show — on macOS,
        // Space transitions (opening the menu from a fullscreen Space) cause
        // focus to flicker, which would otherwise hide the menu immediately.
        if (Date.now() - trayMenuShownAt < TRAY_BLUR_GRACE_MS) return;
        hideTrayMenu();
    });
    
    if (!ALLOW_VIBRANCY && !IS_WINDOWS) {
      nativeTheme.on('updated', () => {
        if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
          trayMenuWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1f2937' : '#F9FAFB');
        }
      });
    }
  }
}

/**
 * Shows the tray menu window positioned near the tray icon
 */
function showTrayMenu(anchor: TrayMenuAnchor = 'cursor') {
  trayMenuAnchor = anchor;
  const reveal = () => {
    if (!trayMenuWindow || trayMenuWindow.isDestroyed()) return;
    // Pin to all workspaces (incl. fullscreen) while visible so macOS doesn't
    // slide the user to the window's "home" Space. Revoked on hide.
    trayMenuWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    positionTrayMenu();
    trayMenuShownAt = Date.now();
    trayMenuWindow.show();
    trayMenuWindow.focus();
    if (IS_WINDOWS && anchor === 'tray') armUnfocusedMenuDismissal();
    trayMenuWindow.webContents.send('coach-window-state', {
      isOpen: isCoachWindowOpen()
    });
    trayMenuWindow.webContents.send('playbook-window-state', {
      isOpen: isPlaybookWindowOpen()
    });
    trayMenuWindow.webContents.send('enabled-features-changed', {
      enabledFeatures: cacheStore.getValue('enabledFeatures')
    });
  };

  if (!trayMenuWindow || trayMenuWindow.isDestroyed()) {
    createTrayMenuWindow();
    setTimeout(reveal, 100);
  } else {
    reveal();
  }
}

/**
 * Hides the tray menu window
 */
function hideTrayMenu() {
  disarmUnfocusedMenuDismissal();
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    if (trayMenuWindow.isVisible()) trayMenuHiddenAt = Date.now();
    trayMenuWindow.hide();
    // Revoke the all-workspaces pin set during show so the window doesn't
    // linger on other Spaces (incl. fullscreen) while hidden.
    trayMenuWindow.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: true });
  }
}

/**
 * Closes a menu that was shown but never given focus (see UNFOCUSED_MENU_TIMEOUT_MS).
 *
 * Windows only grants focus to the process the user's click launched. For a
 * launcher click that is the short-lived second instance, not us, so the
 * menu can appear without ever being focused — and a window that never had
 * focus never blurs, which would leave it on screen until an item is clicked.
 * Polls because an unfocused window gets no event for "the user clicked
 * elsewhere". Stands down as soon as the menu is focused (normal blur
 * dismissal takes over) or hidden.
 */
function armUnfocusedMenuDismissal() {
  disarmUnfocusedMenuDismissal();
  const shownAt = Date.now();
  let pointerEntered = false;

  unfocusedMenuTimer = setInterval(() => {
    const win = trayMenuWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || win.isFocused()) {
      disarmUnfocusedMenuDismissal();
      return;
    }

    const cursor = electronScreen.getCursorScreenPoint();
    const b = win.getBounds();
    const pointerOver = cursor.x >= b.x && cursor.x < b.x + b.width
      && cursor.y >= b.y && cursor.y < b.y + b.height;
    if (pointerOver) {
      pointerEntered = true;
      return;
    }

    if (pointerEntered || Date.now() - shownAt >= UNFOCUSED_MENU_TIMEOUT_MS) {
      console.log('[MAIN] tray menu never got focus — closing it (pointer left or timed out)');
      hideTrayMenu();
    }
  }, UNFOCUSED_MENU_POLL_MS);
}

function disarmUnfocusedMenuDismissal() {
  if (!unfocusedMenuTimer) return;
  clearInterval(unfocusedMenuTimer);
  unfocusedMenuTimer = null;
}

/**
 * Positions the tray menu window near the tray icon, at its current size.
 */
function positionTrayMenu() {
  if (!trayMenuWindow || trayMenuWindow.isDestroyed() || !tray) return;

  const { x, y } = WindowManager.calculateTrayMenuPosition(
    tray.getBounds(), TRAY_MENU_WIDTH, trayMenuWindow.getBounds().height, trayMenuAnchor,
  );
  trayMenuWindow.setPosition(x, y, false);
}

/**
 * The user clicked the app icon itself rather than the tray: the macOS Dock
 * ('activate'), or on Windows the taskbar, desktop or Start-menu shortcut
 * while the app is already running ('second-instance', SAYSO-436).
 *
 * Stand-in until the hub window exists (SAYSO-435): with nothing else to show,
 * open the tray menu, as tray-first apps like Loom do. Before this the click
 * built a splash window only for it to find the user signed in and close
 * itself again — or, once the tray menu had been opened (it is hidden, never
 * closed, so it counts as a window), did nothing at all.
 */
function handleLauncherActivation() {
  // A framed window already on screen is what the user is after.
  const framed = [splashWindowInstance, onboardingWindowInstance, global.appSettingsWindow]
    .find((win): win is BrowserWindowType => !!win && !win.isDestroyed());
  if (framed) {
    console.log('[MAIN] launcher activation — focusing open framed window');
    if (framed.isMinimized()) framed.restore();
    framed.show();
    framed.focus();
    return;
  }

  // Mirrors the boot routing: signed out, or signed in without the permissions
  // flow finished, still belongs on the splash.
  const { isAuthenticated } = authManager.getState();
  const needsSplash = isAuthenticated
    ? !permissions.isPermissionsComplete()
    : !authManager.isNetworkRetryPending();
  if (needsSplash) {
    console.log('[MAIN] launcher activation — not signed in or permissions incomplete, showing splash');
    createSplashWindow();
    return;
  }

  // The Dock icon toggles the menu. A Windows shortcut click always opens it:
  // the click itself usually blurs the open menu, and a second instance takes
  // far longer than the toggle grace to start, so a toggle there would close
  // and immediately re-open it.
  if (IS_MAC && trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible()) {
    console.log('[MAIN] launcher activation — tray menu open, closing it');
    hideTrayMenu();
    return;
  }
  if (IS_MAC && Date.now() - trayMenuHiddenAt < LAUNCHER_TOGGLE_GRACE_MS) {
    console.log('[MAIN] launcher activation — tray menu just closed by this click, leaving it closed');
    return;
  }
  // A boot glyph that never loaded leaves no tray to anchor the menu to. The
  // click is the user asking for it, so try once more (SAYSO-550).
  if (!registerTray('launcher')) {
    console.log('[MAIN] launcher activation — no tray, focusing existing window');
    focusExistingWindow();
    return;
  }
  console.log('[MAIN] launcher activation — opening tray menu');
  showTrayMenu('tray');
}

/** Disk path of the tray glyph; `trayIconFileName` has the per-platform rule. */
function getTrayIconPath(useWhiteGlyph: boolean): string {
  return getAssetPath(trayIconFileName(IS_STAGING, IS_WINDOWS, useWhiteGlyph));
}

/** Sizes a decoded glyph for the platform's tray; null when it decoded empty. */
function buildTrayIcon(image: Electron.NativeImage): Electron.NativeImage | null {
  if (image.isEmpty()) return null;

  const size = IS_WINDOWS ? 16 : 19;
  const icon = image.resize({ width: size, height: size });
  if (IS_MAC) icon.setTemplateImage(true);

  return icon;
}

type TrayIconCaller = 'boot' | 'launcher' | 'theme-refresh';

// One warning per glyph file per process: the theme refresh runs on every
// `nativeTheme` update, and a blocked file stays blocked, so repeats add
// nothing, but a second blocked file (the other theme's glyph) still reports.
const shouldReportTrayIconFallback = createOncePerKey();

/**
 * Loads a tray glyph from disk, falling back to the copy embedded in the main
 * bundle when the file decodes empty (SAYSO-606). Null only when both fail.
 */
function loadTrayIcon(useWhiteGlyph: boolean, caller: TrayIconCaller): Electron.NativeImage | null {
  const fileName = trayIconFileName(IS_STAGING, IS_WINDOWS, useWhiteGlyph);
  const iconPath = getAssetPath(fileName);
  const resolved = resolveTrayIcon({
    loadDisk: () => buildTrayIcon(nativeImage.createFromPath(iconPath)),
    loadEmbedded: () => {
      const base64 = EMBEDDED_TRAY_ICONS[fileName];
      return base64 ? buildTrayIcon(nativeImage.createFromBuffer(Buffer.from(base64, 'base64'))) : null;
    },
    onFallback: () => {
      if (!shouldReportTrayIconFallback(fileName)) return;
      console.warn('[MAIN] Tray icon file is empty, using the embedded copy:', iconPath);
      Sentry.captureMessage('Tray icon loaded from embedded fallback', {
        level: 'warning',
        tags: { 'tray.caller': caller, 'tray.platform': process.platform },
        extra: { glyph: IS_WINDOWS && useWhiteGlyph ? 'white' : 'template', ...describeTrayIconFile(iconPath) },
      });
    },
  });
  return resolved?.icon ?? null;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * What was on disk when a tray glyph decoded empty — tells a missing file
 * (bad package, mid-update swap) apart from a present-but-unreadable one
 * (AV lock, truncated write) (SAYSO-550).
 */
function describeTrayIconFile(iconPath: string) {
  let sizeBytes: number;
  try {
    sizeBytes = fs.statSync(iconPath).size;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { iconPath, exists: code !== 'ENOENT' && code !== 'ENOTDIR', statError: code };
  }
  try {
    const header = Buffer.alloc(PNG_SIGNATURE.length);
    const fd = fs.openSync(iconPath, 'r');
    try {
      fs.readSync(fd, header, 0, header.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    return { iconPath, exists: true, sizeBytes, pngSignature: header.equals(PNG_SIGNATURE) };
  } catch (err) {
    return { iconPath, exists: true, sizeBytes, readError: (err as NodeJS.ErrnoException).code };
  }
}

/**
 * Repaints the Windows tray glyph to contrast with the current taskbar theme.
 */
async function refreshWindowsTrayIcon() {
  if (!IS_WINDOWS || !tray || tray.isDestroyed()) return;

  const taskbarIsLight = await isWindowsTaskbarLight();
  if (!tray || tray.isDestroyed()) return;

  const icon = loadTrayIcon(!taskbarIsLight, 'theme-refresh');
  if (icon) {
    tray.setImage(icon);
    return;
  }
  // Disk and embedded glyph both empty. The current glyph stays up, but it was
  // picked for the other taskbar theme and can be near-invisible on this one,
  // so it still warrants an event.
  const iconPath = getTrayIconPath(!taskbarIsLight);
  console.warn('[MAIN] Tray icon repaint skipped, icon is empty:', iconPath);
  Sentry.captureMessage('Tray icon failed to load - icon is empty', {
    level: 'warning',
    tags: { 'tray.caller': 'theme-refresh' },
    extra: describeTrayIconFile(iconPath),
  });
}

// With the embedded fallback (SAYSO-606) the tray only fails to build when the
// embedded glyph decodes empty too, i.e. a broken build. Without it there is no
// tray at all, so still retry before giving up; a launcher click retries again
// after that.
const TRAY_ICON_BOOT_RETRY_DELAYS_MS = [2000, 5000];

/**
 * Builds the tray at boot, retrying on the schedule above and reporting once
 * every attempt has come up empty.
 */
function registerTrayIconMenu(attempt = 0) {
  if (isAppQuitting || registerTray()) return;

  const retryDelay = TRAY_ICON_BOOT_RETRY_DELAYS_MS[attempt];
  if (retryDelay !== undefined) {
    console.warn(`[MAIN] Tray icon is empty, retrying in ${retryDelay}ms`);
    setTimeout(() => registerTrayIconMenu(attempt + 1), retryDelay);
    return;
  }
  console.error('[MAIN] Tray icon failed to load, no tray until a launcher click');
  Sentry.captureMessage('Tray icon failed to load - icon is empty', {
    level: 'error',
    tags: { 'tray.caller': 'boot' },
    extra: {
      attempts: attempt + 1,
      icon: describeTrayIconFile(getTrayIconPath(true)),
      embeddedIconEmpty: true,
    },
  });
}

/**
 * Creates the tray icon and sets up click handlers. Returns false, with no
 * tray, when neither the disk nor the embedded glyph loads.
 */
function registerTray(caller: Exclude<TrayIconCaller, 'theme-refresh'> = 'boot'): boolean {
  if (tray && !tray.isDestroyed()) return true;

  // Assume a dark taskbar (the Windows 11 default) so the first paint is right
  // in the common case; the async theme read below corrects a light one, and
  // retries the disk glyph if this paint used the embedded copy. macOS has no
  // such repaint, so an embedded glyph stays for the process (same bytes).
  const icon = loadTrayIcon(true, caller);
  if (!icon) return false;

  tray = new Tray(icon);
  if (tray) {
    if (IS_WINDOWS) {
      void refreshWindowsTrayIcon();
      nativeTheme.on('updated', () => { void refreshWindowsTrayIcon(); });
    }

    tray.setToolTip(IS_STAGING ? 'Sayso Staging' : 'Sayso');

    tray.on('click', () => {
      sendToOnboardingWindow('onboarding:tray-clicked');
      if (trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible()) {
        hideTrayMenu();
      } else {
        showTrayMenu();
      }
    });

    tray.on('right-click', () => {
      if (trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible()) {
        hideTrayMenu();
      } else {
        showTrayMenu();
      }
    });
  }
  return true;
}

/**
 * Updates tray menu state when coach window opens/closes
 */
function updateTrayMenu() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    trayMenuWindow.webContents.send('coach-window-state', {
      isOpen: isCoachWindowOpen()
    });
  }
}

// Tray "Test Call Detection Widget" trigger: dev and staging builds only,
// no-op in packaged production builds (SAYSO-720).
const TEST_CALL_PROMPT_ENABLED = !app.isPackaged || IS_STAGING;

function showTestCallPrompt() {
  if (!TEST_CALL_PROMPT_ENABLED) return;
  showCallDetectedPrompt({ id: `dev-${Date.now()}`, appKey: 'dev', startedAt: Date.now() });
}

// ===== GLOBAL SHORTCUTS =====
const shortcuts = [
  {
    // Open coach window widget
    fn: () => {
      if (global.networkState === 'reconnecting') return;
      if (!global.authUser || global.authUser?.subscription_plan_id === null) return;

      if (isCoachWindowOpen()) {
        global.coachWindow?.close();
      } else {
        createCoachWindow('shortcut');
        sendToOnboardingWindow('onboarding:coach-opened');
      }
    },
    keyCombination: IS_WINDOWS ? 'Alt+Shift+S' : 'Control+S'
  },
  {
    // Toggle playbook window
    fn: () => {
      if (global.networkState === 'reconnecting') return;
      if (!global.authUser || global.authUser?.subscription_plan_id === null) return;
      if (!cacheStore.getValue('enabledFeatures').includes('playbooks')) return;

      if (isPlaybookWindowOpen()) {
        global.playbookWindow!.close();
      } else {
        createPlaybookWindow();
      }
    },
    keyCombination: IS_WINDOWS ? 'Alt+Shift+B' : 'Control+B'
  },
  // Test Call Detection Widget: same action as the tray item. macOS dev and
  // staging builds only, so production never takes Ctrl+T from other apps.
  ...(IS_MAC && TEST_CALL_PROMPT_ENABLED
    ? [{
        fn: () => {
          if (global.networkState === 'reconnecting') return;
          if (!global.authUser) return;
          showTestCallPrompt();
        },
        keyCombination: 'Control+T'
      }]
    : [])
];

function setupGlobalShortcut() {
  shortcuts.forEach(({ fn, keyCombination }) => {
    const registered = globalShortcut.register(keyCombination, () => {
      fn();
    });
    if (!registered) console.warn(`[MAIN] Global shortcut ${keyCombination} is taken by another app; not registered`);
  })
}

function unregisterGlobalShortcuts() {
  shortcuts.forEach(({ keyCombination }) => {
    globalShortcut.unregister(keyCombination);
  })
}

// Load environment variables FIRST, before any other modules
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}


const CUE_STOP_PERSIST_TIMEOUT_MS = 5000;

/**
 * Ends an active Cue session end-to-end from main: tears down the capture stack
 * (via audioManager.stopCue) and persists the session server-side. `reason` is for
 * logging only.
 *
 * Until this existed, only the renderer could persist a session — POST
 * /cue/session/stop/:id lived solely in the coach window's store, so teardown was
 * unreachable from any main-process lifecycle event. Logging out cleared the tokens
 * first, so the renderer's stop went out with no Authorization header; the 401 meant
 * updateSupabaseSession() never ran and the session was lost when the Redis key
 * expired two hours later. Main owns the streamer and the token, so it does it here.
 *
 * Safe with no active session, and idempotent — audioManager.stopCue() dedupes via
 * its in-flight mutex and clears the streamer, so a second call returns immediately.
 * SAYSO-335.
 */
async function stopAndPersistCueSession(reason: string): Promise<void> {
  const sessionId = audioManager.getActiveCueSessionId();
  if (!sessionId) return;

  // Tear down capture first (local + fast), regardless of connectivity.
  await audioManager.stopCue();

  // Offline: skip the server persist rather than stall logout on a 5s POST that
  // can't succeed. The session reconciles server-side when the Redis key expires.
  if (global.networkState === 'reconnecting') {
    console.warn(`[MAIN] ${reason}: offline — cue session ${sessionId} not persisted`);
    return;
  }

  // Fetch a fresh token (refreshes if within 60s of expiry, shares the in-flight
  // refresh mutex) so the POST can't 401 on a stale cached global. Both callers still
  // hold a refresh token here — both callers run before their authManager.signOut()
  // (tray-logout and the auth:sign-out handler).
  const accessToken = await authManager.getAccessToken();
  if (!accessToken) {
    console.warn(`[MAIN] ${reason}: no access token — cue session ${sessionId} not persisted`);
    return;
  }

  try {
    await axios.post(`${backendBaseUrl()}/cue/session/stop/${sessionId}`, null, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: CUE_STOP_PERSIST_TIMEOUT_MS,
    });
    console.log(`[MAIN] ${reason}: cue session ${sessionId} stopped and persisted`);
  } catch (err: any) {
    // 404 = the session already ended server-side (e.g. expired while the Mac
    // slept) — nothing left to persist, and not a failure (SAYSO-532).
    if (err?.response?.status === 404) {
      console.log(`[MAIN] ${reason}: cue session ${sessionId} already ended server-side`);
      return;
    }
    console.warn(`[MAIN] ${reason}: cue stop failed —`, err?.message);
    if (!isTransientNetworkError(err)) Sentry.captureException(err);
  }
}

/**
 * Saves a finished call's audio numbers on its session (SAYSO-737). Best effort: a call that ends
 * offline, by signing out or by quitting goes without, and so does a server without the endpoint
 * yet. The server reports the ones it refuses, so a failure here is only logged.
 */
async function sendCallAudioStats(sessionId: string, stats: CallAudioStats): Promise<void> {
  try {
    const accessToken = global.networkState === 'reconnecting' ? null : await authManager.getAccessToken();
    if (!accessToken) return;
    await axios.put(`${backendBaseUrl()}/cue/session/${sessionId}/audio-stats`, stats, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 5000,
    });
  } catch (err: any) {
    console.warn(`[MAIN] Call audio stats not saved for session ${sessionId} —`, err?.message);
  }
}

// Function to load environment variables
function loadEnvironmentVariables() {
  const isDev = process.env.NODE_ENV !== 'production';

  if (isDev) {
    // Which .env file to load is chosen by whoever is running the app — e.g.
    // ENV_FILE=.env.hestabit for the external Hestabit dev environment
    // (SAYSO-379). Defaults to .env, matching prior behavior exactly. Vite's
    // renderer build has its own separate --mode-based env loading (see the
    // dev:hestabit script) — this only covers the main process.
    require('dotenv').config({ path: path.resolve(__dirname, '..', process.env.ENV_FILE || '.env') });
    return;
  }

  const basePaths = [
    path.resolve(__dirname, '.env'),
    path.resolve(__dirname, '../.env'),
  ];
  for (const basePath of basePaths) {
    if (fs.existsSync(basePath)) {
      require('dotenv').config({ path: basePath });
      break;
    }
  }

  const envFile = IS_STAGING ? '.env.staging' : '.env.production';
  const possiblePaths = [
    path.resolve(__dirname, envFile),
    path.resolve(__dirname, `../${envFile}`),
    path.resolve(__dirname, `../dist/${envFile}`),
  ];

  let loaded = false;
  for (const envPath of possiblePaths) {
    if (fs.existsSync(envPath)) {
      require('dotenv').config({ path: envPath, override: true });
      loaded = true;
      break;
    }
  }

  if (!loaded) {
    console.warn(`[MAIN] ${envFile} not found in any expected location`);
  }
}

// Load environment variables
loadEnvironmentVariables();

// Now require other modules that depend on environment variables
const axios = require('axios');

// Add command line switches for better camera support
app.commandLine.appendSwitch('enable-features', 'WebRTC,MediaDevices,MediaStream');
app.commandLine.appendSwitch('enable-media-stream');
app.commandLine.appendSwitch('enable-usermedia-screen-capturing');
app.commandLine.appendSwitch('allow-running-insecure-content');
app.commandLine.appendSwitch('disable-web-security');

// x64 build emulated on Windows ARM (Snapdragon/Adreno): the translated GPU
// process can crash through every Chromium fallback mode, which then
// LOG(FATAL)s the whole app (SAYSO-479). Software rendering is plenty for our
// UI. Gated on IS_WINDOWS: an x64 Mac build under Rosetta also reports true.
if (IS_WINDOWS && app.runningUnderARM64Translation) app.disableHardwareAcceleration();

// Safe GPU mode, any Windows machine: the marker is only ever read there.
if (gpuSafeMode) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

// Windows doesn't emit 'before-quit' on shutdown, restart or logoff, only this per-window
// event, so isAppQuitting alone misses them.
let isWindowsSessionEnding = false;
if (IS_WINDOWS) {
  app.on('browser-window-created', (_event, window) => {
    window.on('session-end', () => { isWindowsSessionEnding = true; });
  });
}

// Sentry's ChildProcess integration only breadcrumbs a GPU 'crashed'/'oom' exit;
// report it so the fallback cycle before a fatal GPU teardown is visible.
app.on('child-process-gone', (_event, details) => {
  if (details.type !== 'GPU' || details.reason === 'clean-exit') return;
  // First, and synchronous: if the next crash is the fatal one, the Sentry event below
  // never leaves the machine.
  if (shouldRecordGpuCrash(details, { isWindows: IS_WINDOWS, isShuttingDown: isAppQuitting || isWindowsSessionEnding })) {
    recordGpuCrash(app.getPath('userData'), {
      reason: details.reason,
      exitCode: details.exitCode,
      appVersion: pkg.version,
    });
  }
  Sentry.captureMessage(`GPU process gone: ${details.reason}`, {
    level: 'warning',
    tags: { 'gpu.exit_reason': details.reason },
    extra: { exitCode: details.exitCode, gpuFeatureStatus: app.getGPUFeatureStatus() },
  });
});

app.setAsDefaultProtocolClient('sayso');

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (require('electron-squirrel-startup')) {
  app.quit();
}

// Enforce a single running instance. Without this lock the 'second-instance'
// event never fires, so a deep link opened while the app is already running
// (Windows/Linux) would spawn a new process instead of routing to the existing
// one. The OS forwards the second instance's argv to the primary via the
// 'second-instance' event.
//
// app.quit() is async and does NOT stop synchronous module execution, so the
// doomed second instance must skip deep-link setup and whenReady (gated on
// gotSingleInstanceLock below) — otherwise it would re-register listeners and
// race window creation before the quit lands.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// Marked as reported only once the event is flushed: if this launch dies first, the next
// one sends it again. A repeat is better than losing it. The flush waits for whenReady
// because Sentry's transport can't send earlier.
if (shouldReportGpuCrash(gpuCrashMarker, gotSingleInstanceLock)) {
  const { reported: _reported, ...crash } = gpuCrashMarker;
  Sentry.captureMessage('GPU crash in previous run', { level: 'warning', extra: crash });
  app.whenReady()
    .then(() => Sentry.flush(10_000))
    .then(flushed => { if (flushed) markGpuCrashReported(app.getPath('userData'), gpuCrashMarker); })
    .catch(err => console.warn('[GPU] Could not confirm the crash report:', err));
}

// Prefer Electron's packaging flag to detect development vs production
const isDev = !app.isPackaged;

// Keep track of window instances
let splashWindowInstance: BrowserWindowType | null = null;
// Set when splash-login-success closes the splash: it runs the post-permissions steps itself.
let splashFinishHandled = false;
// A launch link arrived while signed out or on the permissions screen: open the coach once
// this splash is done (SAYSO-802).
// Lives and dies with the splash, so closing it without signing in forgets the launch.
let openCoachAfterSplash = false;
// This splash opened with permissions missing. They read complete as soon as they're granted,
// while its permissions screen is still up.
let splashOwesPermissions = false;

// --- Splash Window (Auth / Loading Screen) ---
const createSplashWindow = (opts: { logout?: boolean; reason?: 'session-expired' } | boolean = {}) => {
  // Support legacy boolean call sites (createSplashWindow(true))
  const { logout = false, reason } = typeof opts === 'boolean' ? { logout: opts, reason: undefined } : opts;

  if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
    if (reason) splashWindowInstance.webContents.send('splash:show-reason', reason);
    if (splashWindowInstance.isMinimized()) splashWindowInstance.restore();
    splashWindowInstance.focus();
    return;
  }

  const preloadScriptPath = path.join(__dirname, 'preload.js');

  const splashWindow = new BrowserWindow({
    show: false,
    width: 380,
    height: 560,
    center: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: true,
    ...WindowManager.getTitleBarConfig('#02192f', 36),
    // Matches the app's dark UI (rgba(2, 25, 47, 0.97)) so there's no white
    // flash when the renderer isn't painted over the native backing yet/anymore
    // (e.g. during the native close animation).
    backgroundColor: '#02192f',
    webPreferences: {
      preload: preloadScriptPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  splashWindowInstance = splashWindow;
  splashOwesPermissions = !permissions.isPermissionsComplete();

  const params = new URLSearchParams();
  if (logout) params.set('logout', 'true');
  if (reason) params.set('reason', reason);
  const query = params.toString() ? `?${params.toString()}` : '';
  const splashUrl = isDev
    ? `http://localhost:5173/splash-window.html${query}`
    : `file://${path.join(__dirname, '../dist/splash-window.html')}${query}`;

  splashWindow.once('ready-to-show', () => {
    splashWindow.show();
  });

  splashWindow.loadURL(splashUrl);

  if (isDev) {
    splashWindow.webContents.openDevTools();
  }

  splashWindow.on('closed', () => {
    const finishedByRenderer = splashFinishHandled;
    const launchPending = openCoachAfterSplash;
    splashFinishHandled = false;
    openCoachAfterSplash = false;
    splashOwesPermissions = false;
    splashWindowInstance = null;
    authManager.cancelSignIn();
    // The tap-backend upgrade screen ends with a "Done" button that just closes the window (or the user
    // closes it by hand), so splash-login-success never runs. When boot found permissions
    // incomplete it deferred the post-permissions steps to that IPC, so run them here instead.
    if (finishedByRenderer || isAppQuitting) return;
    if (!authManager.getState().isAuthenticated || !permissions.isPermissionsComplete()) {
      if (launchPending) console.log('[MAIN] splash closed before sign-in or permissions were done — dropping the pending coach launch');
      return;
    }
    void runPostSplashSteps().then((openOnboarding) => {
      // The session can end during that wait (tray Log Out, expiry)
      if (isAppQuitting || !authManager.hasSession()) return;
      openAfterSplash('splash closed by user after permissions', { openOnboarding, launchPending, launchCoachPressed: false });
    });
  });
};

// Handler for opening URLs externally
ipcMain.on('open-external', (event: Electron.IpcMainInvokeEvent, url: string) => {
  try {
    shell.openExternal(url);

    // If it's a Slack OAuth URL, send reset-to-home
    if (url.includes('slack/auth')) {
      BrowserWindow.getAllWindows().forEach((win: BrowserWindowType) => {
        win.webContents.send('reset-to-home', { source: 'open-external-ipc', service: 'slack' });
      });
    }
  } catch (error) {
    console.error('[MAIN] [Electron][open-external] Error opening URL externally:', error);
    Sentry.captureException(error);
  }
});

// Permissions IPC (permissions-*) is registered via permissions.registerPermissionsIpc().

// Set when a `launch-coach` deep link arrives before boot is done, and flushed at the
// end of whenReady(). Before 'ready', createCoachWindow() crashes because the `screen`
// module is not yet available (SAYSO-268); after it but mid-boot, the session may still
// be being restored and would read as signed out (SAYSO-802).
let pendingLaunchCoach = false;

function openCoachFromProtocol() {
  const splashOpen = !!splashWindowInstance && !splashWindowInstance.isDestroyed();
  const action = resolveCoachLaunch({
    bootDone: launcherActivationReady,
    hasSession: authManager.hasSession(),
    splashUnfinished: splashOpen
      && (openCoachAfterSplash || splashFinishHandled || splashOwesPermissions || !permissions.isPermissionsComplete()),
  });
  console.log('[MAIN] launch-coach link:', action);

  switch (action) {
    case 'defer':
      pendingLaunchCoach = true;
      return;
    case 'splash-first':
      openCoachAfterSplash = true;
      createSplashWindow();
      return;
    case 'open-coach':
      if (isCoachWindowOpen()) global.coachWindow?.focus();
      else createCoachWindow('web_app');
  }
}

// Restore and focus an existing window. Used when a second instance launches
// (the user re-opened the app while it was already running).
function focusExistingWindow(): void {
  const win = global.coachWindow && !global.coachWindow.isDestroyed()
    ? global.coachWindow
    : (splashWindowInstance && !splashWindowInstance.isDestroyed() ? splashWindowInstance : null);
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
}

// Platform-agnostic deep link router. Called from open-url (macOS) and from the
// process argv on Windows/Linux (cold launch via argv, warm launch via
// second-instance). Parsing is guarded so malformed input can't crash the
// main process.
function handleDeepLink(url: string): void {
  if (isDev) console.log('[Electron] deep link:', url);

  let urlObj: URL;
  try {
    urlObj = new URL(url);
  } catch {
    // Malformed sayso:// is OS/attacker-controlled input, not an app fault.
    // Report as a warning with the URL as context (stable grouping) rather than
    // an exception, so junk input can't flood Sentry with errors.
    console.warn('[Electron] Ignoring malformed deep link:', url);
    Sentry.withScope(scope => {
      scope.setLevel('warning');
      scope.setExtra('url', url);
      Sentry.captureMessage('Malformed deep link');
    });
    return;
  }

  if (urlObj.hostname === 'launch-coach') {
    openCoachFromProtocol();
  }
}

// Returns the first sayso:// deep link found in a process argv list, if any.
// Windows/Linux pass the protocol URL as a launch argument rather than via
// the macOS-only open-url event.
function findDeepLinkArg(argv: string[]): string | undefined {
  return argv.find(arg => arg.startsWith('sayso://'));
}

// Wires up sayso:// deep-link routing for the current platform. macOS and
// Windows/Linux deliver protocol activations through entirely different
// mechanisms, so each platform gets its own explicit branch.
function setupDeepLinkHandling(): void {
  if (IS_MAC) {
    // macOS delivers the URL through the open-url event — for both a cold
    // launch (fires before whenReady) and while the app is already running.
    app.on('open-url', (event: Event, url: string) => {
      event.preventDefault();
      handleDeepLink(url);
    });
    return;
  }

  // Windows/Linux deliver the URL as a process argument.
  // Warm launch: the OS starts a second process; with the single-instance lock
  // held, its argv is forwarded to the primary via 'second-instance'.
  app.on('second-instance', (_event: Event, argv: string[]) => {
    if (isDev) console.log('Second instance detected, command line:', argv);
    const url = findDeepLinkArg(argv);
    if (url) {
      focusExistingWindow();
      handleDeepLink(url);
      return;
    }
    // A plain launcher click (taskbar, desktop or Start-menu shortcut). During
    // boot there is no tray yet to open a menu from; keep the old behaviour.
    if (launcherActivationReady) {
      handleLauncherActivation();
    } else {
      focusExistingWindow();
    }
  });

  // Cold launch: the URL is in this process's own argv. It waits for the end of
  // boot (pendingLaunchCoach), just like macOS open-url, and the flush at the end
  // of whenReady opens the window.
  const coldLaunchUrl = findDeepLinkArg(process.argv);
  if (coldLaunchUrl) handleDeepLink(coldLaunchUrl);
}

// Only the primary instance routes deep links and boots the app.
if (gotSingleInstanceLock) {
  setupDeepLinkHandling();
}

// When the system wakes from sleep, the network/DNS stack may not be ready for
// a few seconds. Firing network requests immediately produces ERR_NAME_NOT_RESOLVED
// / "fetch failed" errors that get reported to Sentry on every resume. This helper
// defers `fn` by an initial delay and retries with backoff — but only for transient
// DNS/connection errors — so the first attempt lands after the network has settled.
const RESUME_NETWORK_DELAY_MS = 4000;

// Labels currently running under a given dedupe `key`, so that e.g. the
// 'resume' and 'unlock-screen' events firing back-to-back (common when
// closing a laptop lid) don't each spin up their own overlapping retry chain.
const inFlightNetworkSettleKeys = new Set<string>();

function runAfterNetworkSettles(
  label: string,
  fn: () => Promise<unknown>,
  { 
    initialDelay = RESUME_NETWORK_DELAY_MS,
    retries = 3,
    backoff = 3000,
    key, 
    report = true 
  }: { 
    initialDelay?: number; 
    retries?: number; 
    backoff?: number; 
    key?: string; 
    report?: boolean 
  } = {}
): void {
  if (key) {
    if (inFlightNetworkSettleKeys.has(key)) {
      console.log(`[Resume] ${label} skipped — '${key}' already in flight`);
      return;
    }
    inFlightNetworkSettleKeys.add(key);
  }
  const done = () => {
    if (key) inFlightNetworkSettleKeys.delete(key);
  };

  let attempt = 0;
  const tryRun = () => {
    // Re-check on every attempt (not just at schedule time) — the OS can flip
    // networkState between when this was scheduled and when it actually runs,
    // and again between retries.
    if (global.networkState === 'reconnecting') {
      console.log(`[Resume] ${label} skipped — network still reconnecting`);
      done();
      return;
    }
    fn().then(done, (err) => {
      if (isTransientNetworkError(err) && attempt < retries) {
        const wait = backoff * Math.pow(2, attempt);
        attempt++;
        console.warn(`[Resume] ${label} transient failure, retry ${attempt}/${retries} in ${wait}ms`);
        setTimeout(tryRun, wait);
      } else {
        console.warn(`[Resume] ${label} failed:`, err?.message);
        if (report && !isTransientNetworkError(err)) Sentry.captureException(err);
        done();
      }
    });
  };
  setTimeout(tryRun, initialDelay);
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  // Second instance is quitting (lock not acquired) — don't boot/create windows.
  if (!gotSingleInstanceLock) return;

  // Block before anything else can touch macOS-13-only APIs (native ScreenCaptureKit
  // audio capture chief among them — SAYSO-A3 crashed here on macOS 12).
  // LSMinimumSystemVersion is the first line of defense but isn't airtight; this is
  // the backstop and gives a real explanation instead of a hard crash.
  if (!enforceMinimumMacOSVersion()) return;

  // macOS-only seam: a bundle running from a .dmg or an App Translocation mount
  // can never update itself, and any permission granted from there is bound to
  // a path that disappears the moment the user moves the app. Block before ANY
  // window exists — must stay right after the OS-version gate above.
  if (!enforceApplicationsFolderLocation()) return;

  if (IS_WINDOWS) Menu.setApplicationMenu(null);
  // macOS: Electron's default menu, except ⌘Q goes through the quit
  // confirmation (SAYSO-613). Edit keeps the clipboard accelerators, View the
  // ⌥⌘I DevTools toggle.
  if (IS_MAC) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: `Quit ${app.name}`, accelerator: 'Command+Q', click: () => { void requestQuit(); } },
        ],
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]));
  }

  // Rehome any Run value written under the pre-AUMID name (see launchAtLogin.ts).
  // Must run before the settings window can read the toggle, and it is cheap.
  migrateLegacyWindowsLoginItem(APP_ID);
  // On by default for new installs (SAYSO-734). Must stay before setupLogging(), whose
  // debug-startup.log is how an existing install is recognized.
  applyLaunchAtLoginDefault();

  if (IS_WINDOWS && isDev) {
    app.on('browser-window-created', (_event, window) => {
      window.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const isToggle = input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i');
        if (!isToggle) return;
        window.webContents.toggleDevTools();
        event.preventDefault();
      });
    });
  }

  global.appSettingsWindowSource = null;
  global.playbookWindowSource = null;

  setupLogging();
  resetPermissionsIfCertChanged();

  // Run auto-updater check FIRST, before any potential native module crashes.
  // Skipped entirely from a read-only location (staging only in practice — the
  // guard above already sent production users to Applications or to quit):
  // both the immediate check and the hourly one would fail the same way, so
  // arm neither and leave the state on the actionable message.
  if (autoUpdater && !isUpdateBlockedByLocation()) {
    // Check immediately (with small delay to ensure network is ready)
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(err => {
        console.error('Failed to check for updates:', err);
      });
    }, 1000); // 1 second delay

    // Check every hour. JS timers are driven by wall-clock time, so on any OS
    // a setInterval whose tick elapsed during sleep fires the instant the
    // system wakes — route it through the resume-settle helper so it waits
    // for the network instead of hitting ERR_NAME_NOT_RESOLVED.
    setInterval(() => {
      if (!autoUpdater) return;
      runAfterNetworkSettles('auto-updater check', () => autoUpdater!.checkForUpdates(), { report: false });
    }, 60 * 60 * 1000);
  }

  app.on('browser-window-focus', () => {
    if (process.platform === 'darwin') {
      app.setBadgeCount(0);
    }
  });
  
  // Load native audio module AFTER logging is set up, then register the Cue IPC.
  // ORDERING CONSTRAINT: start-cue/stop-cue and permissions-* are registered here,
  // inside app.whenReady() and BEFORE any renderer window is created below. Keep it
  // that way — a window opened earlier in whenReady() would hit "No handler
  // registered for '<channel>'" for these channels.
  audioManager.initAudioProvider();
  audioManager.registerCueIpc({
    checkOSPermissionsGranted: permissions.checkOSPermissionsGranted,
    createSplashWindow,
    sendToOnboardingWindow,
    onCueStartPressed: () => WindowManager.fitCoachWindowForCall(global.coachWindow),
    saveCallAudioStats: (sessionId, stats) => void sendCallAudioStats(sessionId, stats),
  });
  permissions.registerPermissionsIpc();

  // Always attempt silent auth via AuthManager first.
  // init() reads the persisted refresh token, exchanges it for a fresh access
  // token, and schedules the proactive refresh timer. If it fails or there is
  // no stored token it returns cleanly and we fall through to the splash.
  await authManager.init();

  // Re-validate auth on system wake and screen unlock so the first API call
  // after a sleep/lock cycle never races a half-connected network.
  //
  // 'resume' fires on macOS, Windows, and Linux. 'unlock-screen' fires on
  // macOS and Windows only — Electron never emits it on Linux. Closing the
  // lid on mac/Windows commonly fires both in quick succession, which is why
  // they share the 'token-refresh' dedupe key below.
  //
  // retries:0 is deliberate — AuthManager arms its own backoff ladder
  // (1/3/10/30/60 s) on any transient refresh failure, so retrying here too
  // would run two independent chains for the same wake. We keep the initial
  // delay, which is the part AuthManager can't do, and let it own the rest.
  powerMonitor.on('resume', () => {
    if (global.networkState === 'reconnecting') return;
    console.log('[PowerMonitor] System resumed — scheduling delayed token refresh');
    runAfterNetworkSettles('token refresh (resume)', () => authManager.forceRefresh(), { key: 'token-refresh', retries: 0 });
  });

  powerMonitor.on('unlock-screen', () => {
    if (global.networkState === 'reconnecting') return;
    console.log('[PowerMonitor] Screen unlocked — scheduling delayed token refresh');
    runAfterNetworkSettles('token refresh (unlock)', () => authManager.forceRefresh(), { key: 'token-refresh', retries: 0 });
  });

  // The two files the store replaces. Not gated on auth — a boot that fails to
  // restore the session must still clean them up, which is exactly the boot
  // where they would otherwise be left behind forever.
  removeLegacyCacheFiles();

  const authState = authManager.getState();
  if (authState.isAuthenticated) {
    // Hydrate every cached value from disk now that we have a *confirmed*
    // signed-in user, before any window is created and can read one.
    // Deliberately gated on isAuthenticated rather than running right after
    // init(): on a transient (offline) init() failure user is null even though
    // a valid session still exists — init() only failed to *refresh* it — and
    // comparing the cache's accountId against that null would read as a
    // mismatch and wrongly delete an otherwise-good cache.
    cacheStore.hydrate();

    if (!permissions.isPermissionsComplete()) {
      // Token restored but permissions flow was never completed — show splash.
      // PostAuthRedirect will see the user is authenticated and route to /permissions.
      console.log('[MAIN] Authenticated but permissions-complete flag missing — showing splash for permissions');
      authUserReady = loadBootSession(authState.accessToken!, authState.user?.email);
      createSplashWindow();
    } else {
      await loadBootSession(authState.accessToken!, authState.user?.email);
      replayPendingOnboardingStatus();

      // Open onboarding directly if not yet complete — no splash shown.
      if (shouldOpenOnboarding()) {
        console.log('[MAIN] Permissions complete but onboarding not done — opening onboarding window');
        createOnboardingWindow();
      }
    }
  } else if (authManager.isNetworkRetryPending()) {
    // Offline at startup — session exists but network was down during init().
    // Silent: no splash, tray boots in disabled state. Pause auth retries until
    // the renderer reports 'online'; the token-refreshed handler then runs the
    // deferred profile/features fetch.
    global.networkState = 'reconnecting';
    startupOfflinePending = true;
    authManager.pauseRefresh();
    console.log('[MAIN] Started offline — silent tray mode, awaiting network recovery');
  } else {
    createSplashWindow();
  }
  registerTrayIconMenu();
  setupGlobalShortcut();

  launcherActivationReady = true;

  // Flush a launch-coach deep link that arrived during boot — queued by
  // openCoachFromProtocol on any platform (macOS open-url / Windows-Linux argv).
  // Safe to create windows now (SAYSO-268).
  if (pendingLaunchCoach) {
    pendingLaunchCoach = false;
    openCoachFromProtocol();
  }

  // macOS only: Dock click, or re-opening the app while it is running. Not
  // emitted for the initial launch, which deliberately opens nothing when
  // signed in — the app just appears in the tray. Windows launcher clicks come
  // through 'second-instance' instead, which waits for this point via
  // launcherActivationReady.
  app.on('activate', handleLauncherActivation);
});

// Cleanup audio capture before app quits
app.on('before-quit', async (event: Event) => {
  isAppQuitting = true;
  if (isDev) {
    console.log('App quitting - cleaning up audio capture...');
  }

  // Synchronously, before the first await: an async before-quit isn't waited for.
  audioManager.finishEchoCancellationCallNow();
  // Force cleanup of all audio capture before quitting
  await audioManager.cleanupAllAudioCapture();
  stopMicActivityMonitor();
  closeCallPromptWindow(false);
  if (closingCallPromptWindow && !closingCallPromptWindow.isDestroyed()) closingCallPromptWindow.close();
  unregisterGlobalShortcuts();
});

app.on('window-all-closed', () => {
  if (IS_MAC || IS_WINDOWS) return;
  app.quit();
});

let lastLeaveUrl: string | null = null;
let lastLeaveUrlTime = 0;
let isProcessingPostCall = false;

// Intercept navigation in ALL windows
app.on('web-contents-created', (event: Event, contents: WebContents) => {
  contents.on('will-navigate', (event: Event, url: string) => {
    if (url.includes('post-call')) {
      const now = Date.now();
      if ((url === lastLeaveUrl && now - lastLeaveUrlTime < 3000) || isProcessingPostCall) {
        event.preventDefault();
        return;
      }

      isProcessingPostCall = true;
      lastLeaveUrl = url;
      lastLeaveUrlTime = now;

      setTimeout(() => {
        isProcessingPostCall = false;
      }, 3000);

      event.preventDefault();
      shell.openExternal(url);
      const urlObj = new URL(url);
      const params = new URLSearchParams(urlObj.search);
      const meetingId = params.get('meetingId');
      const prospectId = params.get('prospectId');
      const sessionId = params.get('sessionId');
      BrowserWindow.getAllWindows().forEach((win: BrowserWindowType) => {
        win.webContents.send('reset-to-home', { meetingId, prospectId, sessionId });
      });
    }
  });

  contents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (isDev) {
      console.log('[Electron][setWindowOpenHandler] Attempt to open URL:', url);
    }
    if (url.includes('post-call')) {
      const now = Date.now();
      // Enhanced duplicate prevention
      if ((url === lastLeaveUrl && now - lastLeaveUrlTime < 3000) || isProcessingPostCall) {
        if (isDev) {
          console.log('[Electron][DEBUG] Skipping duplicate post-call open in setWindowOpenHandler:', url);
        }
        return { action: 'deny' };
      }
      
      isProcessingPostCall = true;
      lastLeaveUrl = url;
      lastLeaveUrlTime = now;
      
      // Reset processing flag after a delay
      setTimeout(() => {
        isProcessingPostCall = false;
      }, 3000);
      
      shell.openExternal(url);
      // Extract meetingId and prospectId from query parameters
      const urlObj = new URL(url);
      const params = new URLSearchParams(urlObj.search);
      const meetingId = params.get('meetingId');
      const prospectId = params.get('prospectId');
      const sessionId = params.get('sessionId'); // Added sessionId extraction
      if (isDev) {
        console.log('[Electron][setWindowOpenHandler] Extracted params:', { meetingId, prospectId, sessionId });
      }
      BrowserWindow.getAllWindows().forEach((win: BrowserWindowType) => {
        if (isDev) {
          console.log('[Electron][setWindowOpenHandler] Sending reset-to-home to window:', win.id, { meetingId, prospectId, sessionId });
        }
        win.webContents.send('reset-to-home', { meetingId, prospectId, sessionId });
      });
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  contents.session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details: Electron.OnBeforeRequestListenerDetails, callback: (response: { cancel?: boolean; redirectURL?: string }) => void) => {
    callback({});
  });
});


// ════════════════════════════════════════════════════════════════════════════
// IPC HANDLERS
//
// Every handler below is UNIVERSAL (identical behavior on darwin + win32) unless
// tagged otherwise. Platform-specific channels live in their provider modules,
// not here: audio/Cue → electron/audio/audioManager.ts (IAudioProvider);
// permissions → electron/permissions/permissionsManager.ts (IPermissionsProvider).
// Full classification: docs/IPC_CONTRACT.md. Do NOT branch on process.platform
// inside a handler — put OS differences behind a provider interface, or use the
// flags in utils/platform.ts for small presentational branches.
// ════════════════════════════════════════════════════════════════════════════

// Authenticated User
global.authUser = false;
/**
 * Handler for getting user auth state
 * Sends current authentication status to requesting window
 */
ipcMain.on('get-user-auth', (event: Electron.IpcMainInvokeEvent) => {
  event.sender.send('user-auth', {
    authUser: global.authUser
  });
});

ipcMain.handle('get-launch-at-login', () => {
  return app.getLoginItemSettings().openAtLogin;
});

ipcMain.handle('set-launch-at-login', (_event: Electron.IpcMainInvokeEvent, enabled: boolean) => {
  setLaunchAtLoginByUser(enabled);
});

ipcMain.handle('auth:sign-in', async (_event, { email, password }: { email: string; password: string }) => {
  return authManager.signIn(email, password);
});

ipcMain.handle('auth:verify-mfa', async (_event, { factorId, code }: { factorId: string; code: string }) => {
  return authManager.verifyMFA(factorId, code);
});

ipcMain.handle('auth:sign-out', async () => {
  // Persist any in-flight cue session while the token is still valid. SAYSO-335.
  await stopAndPersistCueSession('sign-out');
  await authManager.signOut();
});

/**
 * Returns a valid access token, proactively refreshing if within 60 s of expiry.
 * All windows call this instead of caching a token themselves.
 */
ipcMain.handle('auth:get-token', async () => {
  return authManager.getAccessToken();
});

/**
 * Forces an immediate token refresh, bypassing the 60-second proactive window.
 * Returns a discriminated result so the renderer can distinguish permanent
 * session expiry (invalid_grant) from a transient network failure — without
 * relying on IPC error serialisation which strips typed error fields.
 */
ipcMain.handle('auth:force-refresh-token', async () => {
  try {
    const token = await authManager.forceRefresh();
    if (token === null) return { ok: false, kind: 'invalid_grant' } as const;
    return { ok: true, token } as const;
  } catch {
    return { ok: false, kind: 'transient' } as const;
  }
});

ipcMain.handle('auth:get-state', () => {
  return authManager.getState();
});

const WEB_APP_URL = 'https://app.asksayso.com/';

/**
 * Opens the web app in the browser with the user already signed in: on the dashboard,
 * or on Subscription for page 'subscription' (SAYSO-547). Renderers name a page, never
 * a URL or path: the result carries a sign-in token.
 *
 * Lives in main rather than the tray because the token must not have to cross into a
 * renderer for this, because main reads the live session instead of a captured React
 * value (a sign-out mid-flight cannot leave us opening a signed-in browser), and because
 * the renderer's shared axios interceptor would retry a timeout three times with backoff
 * — turning a 5 s ceiling into ~26 s of the user staring at "Opening…".
 *
 * The hash carries a single-use token minted by the server, never this app's access
 * token. Sending the access token was the old approach and it failed silently: the web
 * app needs a refresh token to call setSession, main never gives renderers one by
 * design, and supabase-js reads an `access_token` hash with no refresh token as a failed
 * implicit-grant callback — clearing whatever session the browser already had. The
 * server-minted token_hash lets the browser mint a session of its own (SAYSO-433).
 *
 * Every path opens the page. Landing on the login screen is worse than being signed in
 * and far better than a click that does nothing.
 */
ipcMain.handle('auth:open-web-app', async (_event, page?: unknown) => {
  const url = page === 'subscription' ? `${WEB_APP_URL}subscription` : WEB_APP_URL;
  const openPlain = () => shell.openExternal(url);

  if (global.networkState === 'reconnecting') {
    openPlain();
    return;
  }

  try {
    const token = await authManager.getAccessToken();
    if (!token) {
      openPlain();
      return;
    }

    const res = await axios.post(`${backendBaseUrl()}/auth/desktop-handoff`, null, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    });

    const tokenHash = res.data?.token_hash;
    if (!tokenHash) {
      // Expected while a password reset is outstanding: the two share one Supabase
      // token slot, so the server declines rather than killing the reset link.
      console.log('[MAIN] Handoff declined:', res.data?.reason ?? 'no token returned');
      openPlain();
      return;
    }

    shell.openExternal(`${url}#token_hash=${encodeURIComponent(tokenHash)}`);
  } catch (err: any) {
    // A blip or a 5xx is expected state, not a bug worth a Sentry event.
    if (!isTransientNetworkError(err)) Sentry.captureException(err);
    console.warn('[MAIN] Handoff failed, opening web app signed out:', err?.message);
    openPlain();
  }
});

// ─── Network state (renderer-driven) ────────────────────────────────────────
// Renderers report online/offline via OS events (window.addEventListener).
// Main mirrors the state globally and broadcasts so all windows stay in sync.
global.networkState = 'online';

ipcMain.on('network:report-status', (_event, status: 'online' | 'offline') => {
  const next = status === 'offline' ? 'reconnecting' : 'online';
  if (global.networkState === next) return;
  console.log('[Network] state changed:', next);
  global.networkState = next;
  broadcastToAllWindows('network:state-changed', next);

  if (next === 'reconnecting') {
    // OS says we're offline — pause both the proactive refresh timer and any
    // pending backoff retry. forceRefresh() on the 'online' event lifts the pause.
    authManager.pauseRefresh();
  } else {
    // OS says we're back online — trigger one immediate refresh instead of
    // waiting for the next scheduled tick.
    authManager.forceRefresh().catch((err) => {
      console.warn('[Network] forceRefresh on reconnect failed:', err?.message);
    });
    // The profile backoff gives up permanently after ~52 s. If we were offline
    // for longer than that at boot the session would stay profile-less until
    // restart, which is the state SAYSO-338 is about. Re-arm it here for free.
    const authState = authManager.getState();
    if (authState.isAuthenticated && !global.authUser) {
      console.log('[Network] Back online without a profile — re-arming the profile retry');
      scheduleProfileRetry(authState.user?.email);
    }
    if (authState.isAuthenticated) {
      cacheStore.scheduleRetriesForUnloaded();
    }
  }
});

ipcMain.handle('network:get-state', () => global.networkState);

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Handler for updating user auth state
 *
 * SAYSO-338: a renderer is never the authority on whether a session exists.
 * The splash's AuthProvider mounts with `user === null` — it has to read the
 * real state from main over async IPC — and an effect reports that initial
 * null up here before the answer arrives. That wiped a perfectly good profile
 * and logged the tray out on a valid session, with no path back short of a
 * restart. Ignore any clearing update while AuthManager still holds a session;
 * genuine clears (sign-out, session-expired) always run after AuthManager has
 * already dropped it, so they still get through.
 */
ipcMain.on('update-user-auth', (_event: Electron.IpcMainInvokeEvent, { userAuthenticated }: { userAuthenticated: AuthUser | null }) => {
  if (!userAuthenticated && authManager.getState().isAuthenticated) {
    console.log('[MAIN] update-user-auth: ignored a null from a renderer — AuthManager still holds a session');
    return;
  }
  setAuthUser(userAuthenticated);
})
// Handle for opening Coach settings window
ipcMain.on('open-app-settings-window', (event: Electron.IpcMainEvent) => {
    createAppSettingsWindow(undefined, windowSourceFromEvent(event));
})
ipcMain.on('close-app-settings-window', () => {
    if (global.appSettingsWindow && !global.appSettingsWindow.isDestroyed()) {
        global.appSettingsWindow.close();
        global.appSettingsWindow = null;
    } else {
        global.appSettingsWindow = null;
    }
})

ipcMain.on('app-settings:session-expired-redirect', () => {
    createSplashWindow({ reason: 'session-expired' });
    if (global.appSettingsWindow && !global.appSettingsWindow.isDestroyed()) {
        global.appSettingsWindow.close();
        global.appSettingsWindow = null;
    } else {
        global.appSettingsWindow = null;
    }
})
ipcMain.on('get-app-settings-window-state', (event: Electron.IpcMainInvokeEvent) => {
    event.sender.send('app-settings-window-state', {
        isOpen: isAppSettingsWindowOpen()
    })
})
ipcMain.handle('get-app-settings-window-open-state', () => {
    return isAppSettingsWindowOpen();
})

// Opens the coach window on a user action — checks mic permission first; if missing, opens splash for permissions flow.
// Focuses the coach instead if it's already open. Shared by the tray and the call prompt.
async function openCoachWindowFromUser(opener: CoachOpener): Promise<void> {
  // The launch link opens the coach offline too, so a drop during its login doesn't lose the click
  if (global.networkState === 'reconnecting' && opener !== 'web_app') return;
  if (isCoachWindowOpen()) {
    global.coachWindow!.focus();
    sendToOnboardingWindow('onboarding:coach-opened');
    return;
  }
  if (!(await isMicGrantedForCoach())) {
    // Not when permissions read complete (the mic check itself failed): that splash closes at
    // once and would come straight back here
    if (opener === 'web_app' && !permissions.isPermissionsComplete()) openCoachAfterSplash = true;
    createSplashWindow();
    return;
  }
  createCoachWindow(opener);
  sendToOnboardingWindow('onboarding:coach-opened');
}

// Mic-only gate, routed through the permissions provider (isMicGranted avoids
// the screen-recording preflight the coach doesn't need). Fail closed: any
// provider error routes the caller to the splash/permissions flow rather than
// silently leaving the coach unopened.
async function isMicGrantedForCoach(): Promise<boolean> {
  try {
    return await permissions.isMicGranted();
  } catch (e) {
    console.error('[MAIN] coach mic permission check failed:', e);
    Sentry.captureException(e);
    return false;
  }
}

// Classification: universal (the mic pre-flight gate is platform-dispatched via the permissions provider).
ipcMain.on('open-coach-window', () => {
  // Sent by the tray menu only.
  void openCoachWindowFromUser('tray');
});

// Call-detected prompt (SAYSO-529). Classification: universal.
// Only the current prompt counts, not one still sliding out.
const isCallPromptSender = (event: { sender: Electron.WebContents }) => event.sender === callPromptWindow?.webContents;
// A lead pill was picked. Same gates as opening the coach from the tray
// (online, mic); on success the window is already the coach when this
// resolves, and its renderer starts the session. False: not launched (offline,
// no mic, or the prompt timed out or was promoted meanwhile); the renderer asks
// coach:get-mode which view to show.
ipcMain.handle('call-prompt:launch', async (event) => {
  if (!isCallPromptSender(event)) return false;
  if (global.networkState === 'reconnecting') return false;
  if (!(await isMicGrantedForCoach())) {
    // Only if this prompt is still the one up: it may have timed out meanwhile
    if (isCallPromptSender(event)) {
      hideCallDetectedPrompt('no-mic');
      createSplashWindow();
    }
    return false;
  }
  // Re-checked after the await: a newer prompt may have replaced this one
  if (!isCallPromptSender(event) || !launchFromCallPrompt()) return false;
  noteCoachOpened('call_prompt');
  sendToOnboardingWindow('onboarding:coach-opened');
  return true;
});
// How the open coach was opened, sent with each new Cue session (SAYSO-696).
ipcMain.handle('coach:get-opener', () => getCoachOpener());
// Which view the coach window's renderer should show: 'prompt' while it's the
// prompt, 'coach' once promoted. Asked on mount and after a launch that didn't
// go through, so a missed call-prompt:promoted can't leave it on the prompt.
ipcMain.handle('coach:get-mode', (event) => (isCallPromptSender(event) ? 'prompt' : 'coach'));
ipcMain.on('call-prompt:dismiss', (event) => {
  if (!isCallPromptSender(event)) return;
  hideCallDetectedPrompt('dismiss');
});
ipcMain.on('call-prompt:hover', (event, hovered: boolean) => {
  if (!isCallPromptSender(event)) return;
  setCallPromptHovered(hovered === true);
  // macOS: clicks pass through the transparent part of the window (the shadow
  // room around the pill) until the pointer is over the pill itself. Not on
  // Windows: turning click-through off there fires a synthetic mouseleave,
  // which turns it back on, so a click always lands on the app behind.
  if (IS_MAC) callPromptWindow?.setIgnoreMouseEvents(hovered !== true, { forward: true });
});
ipcMain.on('dev:show-call-prompt', () => {
  showTestCallPrompt();
});
ipcMain.on('close-coach-window', () => {
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.close();
  }
  global.coachWindow = null;
});
// "Sign in" on the coach's signed-out banner (SAYSO-792). Opens (or focuses) the
// login window and closes the coach, which is always on top and would cover it.
// Coach only, and only when main has no session: with a refresh token still held
// the splash would bounce straight back out and the coach would just vanish.
// Nothing to persist here: without a session there is no token to stop a Cue
// session with, and the coach already tore its side down (handleSessionExpired).
// A Cue session live at expiry is left to the server, as it was before this
// button existed.
ipcMain.on('coach:open-sign-in', (event) => {
  if (event.sender !== global.coachWindow?.webContents) return;
  if (authManager.hasSession()) {
    console.warn('[MAIN] coach:open-sign-in ignored: a session is still held');
    return;
  }
  createSplashWindow({ reason: 'session-expired' });
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.close();
  }
  global.coachWindow = null;
});
// Handler for getting coach window state
ipcMain.on('get-coach-window-state', (event: Electron.IpcMainInvokeEvent) => {
  event.sender.send('coach-window-state', {
    isOpen: isCoachWindowOpen()
  });
});
// Handler for getting coach window state (async version for invoke)
ipcMain.handle('get-coach-window-open-state', () => {
  return isCoachWindowOpen();
});

ipcMain.on('get-enabled-features', (event: Electron.IpcMainInvokeEvent) => {
  event.sender.send('enabled-features-changed', { enabledFeatures: cacheStore.getValue('enabledFeatures') });
});

// ─── Update IPC handlers ──────────────────────────────────────────────────────
ipcMain.handle('update:get-state', () => updateState);

ipcMain.handle('app:get-version', () => app.getVersion());

ipcMain.on('update:start-download', () => {
  if (global.networkState === 'reconnecting') return;
  if (!autoUpdater || updateState.phase !== 'available') return;

  // Close coach window before downloading
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.close();
    global.coachWindow = null;
  }

  autoUpdater.downloadUpdate().catch((err: Error) => {
    // Reporting is owned by updater.on('error') — see the startup check.
    console.error('[Updater] Download failed:', err);
    setUpdateError(err);
  });
});

ipcMain.on('update:dismiss', () => {
  // State intentionally stays 'available' — tray entry persists so user can update later
});

ipcMain.on('update:check-for-updates', () => {
  if (updateState.phase === 'downloading' || updateState.phase === 'downloaded') return;

  // Before 'checking', so the tab never shows a spinner for a check that can't
  // succeed. Re-probed on every click rather than cached: the user may have
  // moved the app since launch.
  if (isUpdateBlockedByLocation()) return;

  // Flip to 'checking' immediately so the UI reflects the click without depending
  // on autoUpdater's 'checking-for-update' event timing (which can race against
  // 'update-not-available' on fast networks).
  setUpdateState({ phase: 'checking', errorMessage: null });

  if (!autoUpdater) {
    // Dev mode: no real auto-updater is wired up (only initialized when app.isPackaged).
    // Flip back to idle after a short delay so the loading UX is testable locally.
    setTimeout(() => setUpdateState({ phase: 'idle' }), 1500);
    return;
  }

  autoUpdater.checkForUpdates().catch((err: Error) => {
    // Reporting is owned by updater.on('error') — see the startup check.
    console.error('[Updater] Check failed:', err);
    setUpdateError(err);
  });
});

ipcMain.on('app-settings:open-update-tab', () => {
  if (global.networkState === 'reconnecting') return;
  createAppSettingsWindow('software-update');
});
// ─────────────────────────────────────────────────────────────────────────────

ipcMain.on('set-font-size', (_event, size: string) => {
  // Sent from App Settings only after the POST succeeded, so this is a value
  // the server has accepted. Recording it as a user write stands the retry
  // ladder down and drops any fetch still in flight for this key.
  cacheStore.setValue('fontSize', size, 'user');
});

ipcMain.on('open-onboarding-window', () => {
  if (!ONBOARDING_TOUR_AVAILABLE) return;
  if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
    console.log('[MAIN] open-onboarding-window: blocked — splash still open');
    return;
  }
  createOnboardingWindow();
});

ipcMain.on('onboarding:set-status', (_event, status: OnboardingStatus) => {
  if (status !== 'complete' && status !== 'dismissed') return;
  setOnboardingStatus(status);
});

ipcMain.on('close-onboarding-window', (_event) => {
  onboardingClosedIntentionally = true;
  const win = BrowserWindow.fromWebContents(_event.sender);
  if (win && !win.isDestroyed()) win.close();
});

ipcMain.on('complete-onboarding', (_event) => {
  onboardingClosedIntentionally = true;
  const win = BrowserWindow.fromWebContents(_event.sender);
  if (win && !win.isDestroyed()) win.close();
});

// Handler for the splash window to signal successful login — closes splash, then opens onboarding if needed
// Steps owed once the splash is done (signed in, permissions complete). Returns whether the
// onboarding tour should open.
async function runPostSplashSteps(): Promise<boolean> {
  // Wait for the sign-in profile fetch so the gate reads a fresh
  // onboarding_status rather than a stale `false` from before login.
  await authUserReady;
  // A status written in a previous session that never reached the server would
  // otherwise only replay on a launch that happens to go through silent auth,
  // leaving the pending file to sit in userData indefinitely. SAYSO-338.
  replayPendingOnboardingStatus();
  return shouldOpenOnboarding();
}

function openAfterSplash(source: string, state: Parameters<typeof resolveAfterSplash>[0]): void {
  const target = resolveAfterSplash(state);
  console.log(`[MAIN] ${source} — profile:`, global.authUser ? 'present' : 'missing', '| opening:', target ?? 'nothing');
  if (target === 'onboarding') createOnboardingWindow();
  else if (target) void openCoachWindowFromUser(target);
}

// `openCoach` (the permissions screen's "Launch Coach") or a launch link that arrived signed out:
// open the coach after the splash closes, unless the onboarding tour is due, in which case the
// tour opens instead and leads to the coach itself.
ipcMain.on('splash-login-success', async (_event: Electron.IpcMainEvent, opts?: { openCoach?: boolean }) => {
  // Read before the await: the splash's 'closed' handler clears it.
  const launchPending = openCoachAfterSplash;
  // Also before it: closed by hand during the wait, the splash leaves the next step to this handler.
  splashFinishHandled = !!splashWindowInstance;
  const openOnboarding = await runPostSplashSteps();
  if (!authManager.hasSession()) {
    // Signed out during the wait (tray Log Out, expiry): the splash is the login window again
    console.log('[MAIN] splash-login-success — session ended meanwhile, leaving the splash as is');
    splashFinishHandled = false;
    return;
  }
  // Or the link arrived during the wait
  const openCoach = launchPending || openCoachAfterSplash;
  const next = () => openAfterSplash('splash-login-success', { openOnboarding, launchPending: openCoach, launchCoachPressed: !!opts?.openCoach });
  if (splashWindowInstance && !splashWindowInstance.isDestroyed()) {
    splashFinishHandled = true;
    splashWindowInstance.once('closed', next);
    splashWindowInstance.close();
  } else {
    next();
  }
});

// Handler for showing the splash window from the tray menu (e.g. Log In)
ipcMain.on('tray-show-window', () => {
  if (!splashWindowInstance || splashWindowInstance.isDestroyed()) {
    createSplashWindow();
  } else {
    if (splashWindowInstance.isMinimized()) splashWindowInstance.restore();
    splashWindowInstance.show();
    splashWindowInstance.focus();
  }
});

// Handler for triggering logout from the tray menu — opens splash window with sign-out flag
ipcMain.on('tray-logout', async () => {
  hideTrayMenu();
  openCoachAfterSplash = false;
  // Must run before the session is torn down: once the refresh token is gone,
  // getAccessToken() returns null and the stop call can only 401. SAYSO-335.
  await stopAndPersistCueSession('tray-logout');
  // End the session through AuthManager rather than clearing the token store
  // behind its back. clearRefreshToken() wiped the persisted token and nothing
  // else — AuthManager kept reporting isAuthenticated, and since the tray now
  // derives its logged-in state from auth:state / auth:get-state (SAYSO-338),
  // it went on rendering a logged-in menu for a dead session with no Log In row
  // to click. The tray window is built once and only hidden on blur, so its
  // one-shot auth:get-state never re-ran and nothing corrected it short of a
  // restart. signOut() clears the session, clears the token and emits
  // 'signed-out', whose handler already does the profile clear, the onboarding
  // flag reset, tearDownSignedInWindows() and the auth:state broadcast — so the
  // splash's LogoutGate round-trip is now a redundant no-op rather than the
  // only thing standing between a logout and a coherent state. SAYSO-335/338.
  await authManager.signOut();
  if (!splashWindowInstance || splashWindowInstance.isDestroyed()) {
    createSplashWindow({ logout: true });
  } else {
    const logoutUrl = isDev
      ? 'http://localhost:5173/splash-window.html?logout=true'
      : `file://${path.join(__dirname, '../dist/splash-window.html')}?logout=true`;
    if (splashWindowInstance.isMinimized()) splashWindowInstance.restore();
    splashWindowInstance.show();
    splashWindowInstance.focus();
    splashWindowInstance.loadURL(logoutUrl);
  }
});

// Handler for resizing the tray menu window (e.g. when items are shown/hidden)
ipcMain.on('set-tray-menu-height', (_event: Electron.IpcMainEvent, height: number) => {
  if (!trayMenuWindow || trayMenuWindow.isDestroyed()) return;

  const target = WindowManager.trayMenuHeightWithSlack(height);

  if (!tray) {
    WindowManager.setWindowSize(trayMenuWindow, TRAY_MENU_WIDTH, target);
    return;
  }

  const { x, y } = WindowManager.calculateTrayMenuPosition(tray.getBounds(), TRAY_MENU_WIDTH, target, trayMenuAnchor);
  trayMenuWindow.setBounds({ x, y, width: TRAY_MENU_WIDTH, height: target });
});

// Tray → Quit. Confirms first (SAYSO-613).
ipcMain.on('quit-app', () => {
  void requestQuit();
});

// --- Coach Settings Window ---
const createOnboardingWindow = (tab?: string) => {
  if (onboardingWindowInstance && !onboardingWindowInstance.isDestroyed()) {
    onboardingWindowInstance.focus();
    return;
  }

  if (onboardingWindowInstance && onboardingWindowInstance.isDestroyed()) {
    onboardingWindowInstance = null;
  }

  onboardingClosedIntentionally = false;

  const preloadScriptPath = path.join(__dirname, 'preload.js');
  const onboardingWindow = new BrowserWindow({
    width: 720,
    height: 560,
    ...WindowManager.getTitleBarConfig('#2a3f5f', 36),
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
	backgroundColor: '#2a3f5f',
	roundedCorners: true,
    webPreferences: {
      preload: preloadScriptPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  const onboardingUrl = isDev
    ? 'http://localhost:5173/onboarding-window.html'
    : `file://${path.join(__dirname, '../dist/onboarding-window.html')}`;

  onboardingWindow.loadURL(onboardingUrl);

  onboardingWindowInstance = onboardingWindow;

  onboardingWindow.on('close', (e) => {
    console.log('[onboarding] close event fired — intentionally:', onboardingClosedIntentionally, '| isAppQuitting:', isAppQuitting);
    if (!onboardingClosedIntentionally && !isAppQuitting) {
      setOnboardingStatus('dismissed');
    }
    onboardingClosedIntentionally = false;
  });

  onboardingWindow.on('closed', () => { onboardingWindowInstance = null; });

  if (isDev) {
    onboardingWindow.webContents.openDevTools({ mode: 'detach' });
  }
};

const createAppSettingsWindow = (tab?: string, source: 'coach' | 'independent' = 'independent') => {
    if (global.appSettingsWindow && !global.appSettingsWindow.isDestroyed()) {
        if (isDev) {
            console.log('Coach window already exists and is not destroyed, focusing...');
        }
        global.appSettingsWindowSource = source;
        global.appSettingsWindow.focus();
        if (tab) {
            global.appSettingsWindow.webContents.send('app-settings:navigate-to-update');
        }
        return;
    }

    if (global.appSettingsWindow && global.appSettingsWindow.isDestroyed()) {
        global.appSettingsWindow = null;
    }

    global.appSettingsWindowSource = source;

    const preloadScriptPath = path.join(__dirname, 'preload.js');
    const windowConfig = WindowManager.getAppSettingsWindowConfig();
    const appSettingsWindow = new BrowserWindow({
        ...windowConfig,
        icon: getAssetPath('icon.icns'),
        ...WindowManager.getTitleBarConfig('#02192f', 30),
        webPreferences: {
            preload: preloadScriptPath,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            enableBlinkFeatures: 'MediaDevices,MediaStream,WebRTC',
            allowRunningInsecureContent: false,
            experimentalFeatures: false
        },
    });

    global.appSettingsWindow = appSettingsWindow;

    const tabParam = tab ? `?tab=${tab}` : '';
    const appSettingsUrl = isDev
      ? `http://localhost:5173/app-settings-window.html${tabParam}`
      : `file://${path.join(__dirname, '../dist/app-settings-window.html')}${tabParam}`;

    // Closed before the page finished loading (double-clicked toggle, or Coach
    // closed) rejects loadURL with ERR_FAILED — expected, not a failure. The
    // rejection lands while the window is still tearing down, so isDestroyed()
    // alone is still false then (SAYSO-503 didn't hold); 'close' fires as soon as
    // close() is called, before the rejection (SAYSO-581).
    let closing = false;
    appSettingsWindow.once('close', () => { closing = true; });
    appSettingsWindow.loadURL(appSettingsUrl).catch((err: Error) => {
        if (closing || appSettingsWindow.isDestroyed() || appSettingsWindow.webContents.isDestroyed()) return;
        Sentry.captureException(err);
    });
    broadcastAppSettingsWindowState(true);

    appSettingsWindow.on('closed', () => {
        global.appSettingsWindow = null;
        global.appSettingsWindowSource = null;
        broadcastAppSettingsWindowState(false);
    })
}

// --- Coach Window (Sales Coach Interface) ---
// `opener` is recorded only when a coach actually appears (SAYSO-696): an already-open coach
// keeps the opener it has.
const createCoachWindow = (opener: CoachOpener) => {
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    if (isDev) {
      console.log('Coach window already exists and is not destroyed, returning...');
    }
    return;
  }
  
  if (global.coachWindow && global.coachWindow.isDestroyed()) {
    global.coachWindow = null;
  }

  // The prompt (SAYSO-566) is the coach window in its prompt state: it becomes
  // the coach rather than a second window opening next to it.
  if (isCallPromptShowing()) {
    noteCoachOpened(opener);
    hideCallDetectedPrompt('coach-opened');
    return;
  }

  noteCoachOpened(opener);
  const windowConfig = WindowManager.getCoachWindowConfig();
  
  const coachWindow = new BrowserWindow({
    ...windowConfig,
    icon: getAssetPath('icon.icns'),
    webPreferences: getCoachWebPreferences(),
  });

  coachWindow.loadURL(getCoachWindowUrl());
  
  if (isDev) {
    // coachWindow.webContents.openDevTools();
  }

  adoptCoachWindow(coachWindow);

  if (isDev) {
    console.log('Coach window created successfully at position:', { x: windowConfig.x, y: windowConfig.y });
  }
};

function getCoachWebPreferences(): Electron.WebPreferences {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    enableBlinkFeatures: 'MediaDevices,MediaStream,WebRTC',
    // permissions: ['media', 'microphone'], 'permissions' does not exist in type 'WebPreferences'.
    allowRunningInsecureContent: false,
    experimentalFeatures: false
  };
}

// dev vs prod URL for the coach window (the HTML that bootstraps src/coachWindow/index.tsx).
// mode=prompt starts it in its prompt state (SAYSO-566).
function getCoachWindowUrl(mode?: 'prompt'): string {
  const query = `?fontSize=${cacheStore.getValue('fontSize')}${mode ? `&mode=${mode}` : ''}`;
  return isDev
    ? `http://localhost:5173/coach-window.html${query}`
    : `file://${path.join(__dirname, '../dist/coach-window.html')}${query}`;
}

/** Creating and then closing a session on the server takes 1-2 s. */
const COACH_CLOSE_MAX_WAIT_MS = 10_000;

// Makes `win` the coach window: a freshly created one, or the prompt window
// once it's promoted.
function adoptCoachWindow(coachWindow: BrowserWindowType): void {
  global.coachWindow = coachWindow;

  if (IS_MAC) {
    coachWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  // Closed while a session starts: gone from the screen and from the rest of main right away, but
  // destroyed only once its renderer has closed that session on the server (SAYSO-788).
  let closedMidStart = false;
  coachWindow.on('close', (event) => {
    if (isAppQuitting || closedMidStart) return;
    const settled = audioManager.whenCueStartsSettle(coachWindow.webContents, COACH_CLOSE_MAX_WAIT_MS);
    if (!settled) return;

    event.preventDefault();
    closedMidStart = true;
    coachWindow.hide();
    coachWindow.webContents.send('cue-cancel-start');
    onCoachGone();
    void settled.then(() => { if (!coachWindow.isDestroyed()) coachWindow.destroy(); });
  });

  coachWindow.on('closed', () => {
    if (!closedMidStart) void onCoachGone();
  });

  const onCoachGone = async () => {
    // Before the await below, so a coach reopened meanwhile keeps its own
    // opener and its own reference: only clear the reference if it's still
    // this window.
    noteCoachClosed();
    if (global.coachWindow === coachWindow) {
      global.coachWindow = null;
    }

    // Force cleanup of all audio capture when coach window closes
    await audioManager.cleanupAllAudioCapture();

    // Close Settings/Playbooks windows that were opened from Coach
    if (global.appSettingsWindowSource === 'coach' && isAppSettingsWindowOpen()) {
      global.appSettingsWindow!.close();
    }
    if (global.playbookWindowSource === 'coach' && isPlaybookWindowOpen()) {
      global.playbookWindow!.close();
    }

    updateTrayMenu();
  };

  updateTrayMenu();
}

// --- Call-detected prompt (SAYSO-529, SAYSO-566) ---
// The coach window in its prompt state. Created on show; on dismiss/timeout it's
// destroyed, on launch it becomes the coach (promoteCallPromptWindow).
// callPrompt.ts owns when; this only owns the window.
let callPromptWindow: BrowserWindowType | null = null;
// A window playing its exit. Kept apart from callPromptWindow so a new prompt
// can open meanwhile and its 'closed' isn't read as an outside dismiss.
let closingCallPromptWindow: BrowserWindowType | null = null;

function createCallPromptWindow(): void {
  if (callPromptWindow && !callPromptWindow.isDestroyed()) return;

  const win = new BrowserWindow({
    ...WindowManager.getCallPromptWindowConfig(cacheStore.getValue('fontSize')),
    icon: getAssetPath('icon.icns'),
    webPreferences: getCoachWebPreferences(),
  });
  callPromptWindow = win;
  // macOS: click-through until the pointer reaches the pill; forward keeps the
  // mouse moves coming so the renderer still sees it arrive (call-prompt:hover).
  // Windows stays clickable throughout, see the call-prompt:hover handler.
  if (IS_MAC) win.setIgnoreMouseEvents(true, { forward: true });

  // Above full-screen apps (a full-screen browser call) without taking focus
  win.setAlwaysOnTop(true, 'screen-saver');
  if (IS_MAC) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  win.loadURL(getCoachWindowUrl('prompt'));

  win.once('ready-to-show', () => {
    // Not if it was hidden while loading: it's closing
    if (callPromptWindow !== win || win.isDestroyed()) return;
    win.showInactive();
    onCallPromptShown();
  });
  win.on('closed', () => {
    // Still referenced = closed from outside callPrompt.ts; treat as a dismiss
    // so the controller doesn't think a prompt is still up.
    if (callPromptWindow === win) {
      callPromptWindow = null;
      hideCallDetectedPrompt('dismiss');
    }
  });
}

function closeCallPromptWindow(animate: boolean): void {
  const win = callPromptWindow;
  callPromptWindow = null;
  if (!win || win.isDestroyed()) return;
  if (!animate) {
    win.close();
    return;
  }

  win.webContents.send('call-prompt:exit');
  closingCallPromptWindow = win;
  // Closes whether or not the renderer animated (reduced motion, not loaded yet)
  setTimeout(() => {
    if (!win.isDestroyed()) win.close();
    if (closingCallPromptWindow === win) closingCallPromptWindow = null;
  }, CALL_PROMPT_EXIT_MS + 50);
}

// The prompt becomes the coach in place: same window, so no second one opens
// and the renderer swaps its prompt view for the coach's. focus: the coach was
// opened (tray, onboarding), so it gets the keyboard like any opened coach; a
// launch leaves it on the call.
function promoteCallPromptWindow(focus: boolean): void {
  const win = callPromptWindow;
  callPromptWindow = null;
  if (!win || win.isDestroyed()) return;

  win.setIgnoreMouseEvents(false);
  win.setFocusable(true);
  win.setAlwaysOnTop(true);
  win.setSkipTaskbar(IS_WINDOWS);
  adoptCoachWindow(win);
  win.webContents.send('call-prompt:promoted');

  // Promoted before its page loaded: the prompt's own ready-to-show no longer
  // shows it (it's not the prompt any more), so show it here once it's ready
  if (!win.isVisible()) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      if (focus) win.show();
      else win.showInactive();
    });
  } else if (focus) {
    win.focus();
  }
}

// Update the resize handler to use WindowManager
// macOS: the coach window is wider than its bar before and after a call (it
// stays at the in-call width, SAYSO-811), and clicks on that transparent part go
// to the app behind. The renderer reports where its UI is (the bar and the
// panels under it); main checks the cursor against that and turns click-through
// on and off. Not from page mouse events: the bar is a drag area, and a drag
// area hides the pointer from the page, so crossing onto or off the grip went
// unseen. Not on Windows, for the reason given at call-prompt:hover (SAYSO-813).
const COACH_HIT_TEST_MS = 33;
let coachUi: { webContentsId: number; rects: UiRect[] } | null = null;
let coachOverUi: boolean | null = null;
let coachHitTimer: NodeJS.Timeout | null = null;

function coachHitTestTick(): void {
  const win = global.coachWindow;
  if (!win || win.isDestroyed()) {
    if (coachHitTimer) clearInterval(coachHitTimer);
    coachHitTimer = null;
    coachOverUi = null;
    return;
  }
  // Nothing reported by this window yet: leave it clickable
  if (!win.isVisible() || coachUi?.webContentsId !== win.webContents.id) return;
  const over = isOverCoachUi(electronScreen.getCursorScreenPoint(), win.getContentBounds(), coachUi.rects);
  if (over === coachOverUi) return;
  coachOverUi = over;
  win.setIgnoreMouseEvents(!over, { forward: true });
}

ipcMain.on('coach-window:ui-rects', (event, raw: unknown) => {
  const win = global.coachWindow;
  if (!IS_MAC || !win || win.isDestroyed() || event.sender !== win.webContents) return;
  const rects = parseUiRects(raw);
  if (!rects) return;
  if (coachUi?.webContentsId !== win.webContents.id) coachOverUi = null;
  coachUi = { webContentsId: win.webContents.id, rects };
  coachHitTimer ??= setInterval(coachHitTestTick, COACH_HIT_TEST_MS);
});

ipcMain.on('resize-coach-window', (event: Electron.IpcMainInvokeEvent, width: number, height: number) => {
  if (global.coachWindow) {
    WindowManager.resizeCoachWindow(global.coachWindow, width, height);
  }
});

ipcMain.handle('get-coach-work-area-bottom', () => {
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    const { workArea } = electronScreen.getDisplayMatching(global.coachWindow.getBounds());
    return workArea.y + workArea.height;
  }
  return null;
});

// Handler for manual window dragging
ipcMain.handle('get-window-position', () => {
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    return global.coachWindow.getPosition();
  }
  return [0, 0];
});

ipcMain.on('set-window-position', (event: Electron.IpcMainInvokeEvent, x: number, y: number) => {
  if (global.coachWindow && !global.coachWindow.isDestroyed()) {
    global.coachWindow.setPosition(Math.round(x), Math.round(y));
  }
});

// --- Playbook Window ---
const createPlaybookWindow = (source: 'coach' | 'independent' = 'independent') => {
  if (global.playbookWindow && !global.playbookWindow.isDestroyed()) {
    global.playbookWindowSource = source;
    return;
  }

  if (global.playbookWindow && global.playbookWindow.isDestroyed()) {
    global.playbookWindow = null;
  }

  global.playbookWindowSource = source;

  const preloadScriptPath = path.join(__dirname, 'preload.js');
  const coachBounds = isCoachWindowOpen() ? global.coachWindow!.getBounds() : undefined;
  const windowConfig = WindowManager.getPlaybookWindowConfig(coachBounds);

  const playbookWindow = new BrowserWindow({
    ...windowConfig,
    icon: getAssetPath('icon.icns'),
    webPreferences: {
      preload: preloadScriptPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false
    }
  });

  global.playbookWindow = playbookWindow;

  if (IS_MAC) {
    playbookWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  const playbookUrl = isDev
    ? `http://localhost:5173/playbook-window.html?fontSize=${cacheStore.getValue('fontSize')}`
    : `file://${path.join(__dirname, '../dist/playbook-window.html')}?fontSize=${cacheStore.getValue('fontSize')}`;

  playbookWindow.loadURL(playbookUrl);
  broadcastPlaybookWindowState(true);

  playbookWindow.on('closed', () => {
    global.playbookWindow = null;
    global.playbookWindowSource = null;
    broadcastPlaybookWindowState(false);
  });
};

ipcMain.on('open-playbook-window', (event: Electron.IpcMainEvent) => {
  if (global.networkState === 'reconnecting') return;
  createPlaybookWindow(windowSourceFromEvent(event));
});

ipcMain.on('close-playbook-window', () => {
  if (isPlaybookWindowOpen()) {
    global.playbookWindow!.close();
  }
});

ipcMain.on('get-playbook-window-state', (event: Electron.IpcMainInvokeEvent) => {
  event.sender.send('playbook-window-state', { isOpen: isPlaybookWindowOpen() });
});

ipcMain.handle('get-playbook-window-position', () => {
  if (isPlaybookWindowOpen()) {
    return global.playbookWindow!.getPosition();
  }
  return [0, 0];
});

ipcMain.on('set-playbook-window-position', (_event: Electron.IpcMainInvokeEvent, x: number, y: number) => {
  if (isPlaybookWindowOpen()) {
    global.playbookWindow!.setPosition(Math.round(x), Math.round(y));
  }
});

// Bottom-right resize handle (SAYSO-646). Native resize on this frameless,
// transparent window only catches the thin edge, and Electron can't start a
// native resize from a DOM region, so the renderer reports the drag and main
// sizes the window. The cursor is read here, in screen DIPs, rather than
// trusting renderer coordinates, so mixed-DPI setups on Windows stay right.
let playbookResizeDrag: { bounds: Electron.Rectangle; cursor: Electron.Point; workArea: Electron.Rectangle } | null = null;

ipcMain.on('playbook-resize-start', () => {
  if (!isPlaybookWindowOpen()) return;
  const bounds = global.playbookWindow!.getBounds();
  playbookResizeDrag = {
    bounds,
    cursor: electronScreen.getCursorScreenPoint(),
    workArea: electronScreen.getDisplayMatching(bounds).workArea,
  };
});

ipcMain.on('playbook-resize-move', () => {
  if (!playbookResizeDrag || !isPlaybookWindowOpen()) return;
  global.playbookWindow!.setBounds(cornerResizeBounds(
    playbookResizeDrag.bounds,
    playbookResizeDrag.cursor,
    electronScreen.getCursorScreenPoint(),
    { width: WINDOW_CONFIG.PLAYBOOK.MIN_WIDTH, height: WINDOW_CONFIG.PLAYBOOK.MIN_HEIGHT },
    playbookResizeDrag.workArea,
  ));
});

ipcMain.on('playbook-resize-end', () => {
  playbookResizeDrag = null;
});

// --- Playbooks + open_last_used, now held by the cache store ---
//
// Both used to be hand-rolled here: an in-memory global, a three-function
// disk trio, an applyX writer and a prefetch. They are declared in
// electron/store/cacheRegistry.ts now; what remains is the IPC surface, whose
// channel names are unchanged so no renderer had to move.
//
// The account tagging that guarded playbooks-cache.json (SAYSO-367) is now a
// property of the store: one account's cached scripts can never be read into
// another account's session, including after an unclean shutdown that never
// ran sign-out's cleanup.
ipcMain.on('set-playbooks-cache', (_event, payload: unknown) => {
  // Both senders (usePlaybookPrefetch and the Settings playbooks query) are
  // relaying a server fetch, not a user edit — the user's own playbook
  // changes go through the API and come back as a refetch.
  cacheStore.setValue('playbooks', payload, 'server');
});

ipcMain.handle('get-playbooks-cache', () => {
  return cacheStore.getValue('playbooks');
});

ipcMain.on('set-open-last-used-cache', (_event, openLastUsed: boolean) => {
  // 'server' rather than 'user' even though one of the two senders is a
  // confirmed user write: openLastUsed has no retry ladder, so the only thing
  // 'user' would add is a generation bump. Split the senders if it ever gets
  // one.
  cacheStore.setValue('openLastUsed', openLastUsed, 'server');
});

// "Meeting detection" from Settings (SAYSO-531), sent only after the POST
// succeeded, so a value the server has accepted. Recording it as a user write
// stands the retry ladder down and drops any fetch still in flight for this
// key. Turning it off also closes a prompt that's already up.
ipcMain.on('set-call-detection-prompt-enabled-cache', (_event, enabled: boolean) => {
  cacheStore.setValue('callDetectionPromptEnabled', enabled, 'user');
  if (enabled === false) hideCallDetectedPrompt('disabled');
});

// "Echo cancellation" from Settings > Audio (SAYSO-739), sent only after the
// POST succeeded. Applied right away: the native switch is live, so a call in
// progress changes from the next mic packet. With no Cue running it just takes
// effect at the next start.
ipcMain.on('set-echo-cancellation-enabled-cache', (_event, enabled: boolean) => {
  // Stored only: Cue start applies it, so a change mid-call waits for the next session.
  cacheStore.setValue('echoCancellationEnabled', enabled, 'user');
});

ipcMain.handle('get-open-last-used-cache', () => {
  // null means "not known yet" and still reads as true, as it always has.
  return cacheStore.getValue('openLastUsed') ?? true;
});
