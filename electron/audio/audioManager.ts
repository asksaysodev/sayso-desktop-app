import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import * as os from 'os';

import { app, ipcMain, powerMonitor } from 'electron';
import * as Sentry from '@sentry/electron/main';

import { isTransientNetworkError } from '../utils/transientErrors';
import { IS_MAC } from '../utils/platform';
import type { IAudioProvider, AudioFormat, SystemAudioBackend, SystemAudioPermissionState, EchoCancellationMode } from './IAudioProvider';
import * as cacheStore from '../store/cacheManager';
import { aecCallSummaryTags, createAecCallTracker, formatAecCallSummary, type AecCallSummary } from './aecCallSummary';
import { shouldRaiseAudioPriority } from './audioPriority';
import { cpuBusyPercent, createCallAudioTracker, lostMicAudio, sumCpuTimes, type CallAudioStats, type CpuTimes } from './callAudioStats';
import { isBuildEchoCancellationOn, shouldRunEchoCancellation } from './echoCancellationSetting';
import { createCueStartTimer, cueStartErrorCode, cueStartNumbers, formatCueStart, isCueStartCancelled, type CueStartResult, type CueStartTimer } from './cueStartTimer';
import { collectMicDiagnostics, installMicDiagnosticsListeners, type MicStartOrigin } from './micDiagnostics';
import { createMicStarter, MIC_START_MAX_ATTEMPTS, type MicStartAttemptsResult } from './micStartRetry';
import { createNewInputDetector } from './micStallIdle';
import { VoiceLevelMeter } from './voiceLevels';
import type { CueConnectRequest, CueStartFailedReport, CueStartRequestTiming } from '../shared/cueStartTiming';

// recorder + audioStreamer are CommonJS modules. Require them LAZILY (not at
// module top): recorder.ts eagerly pulls in the native audio chain
// (require('./audio') → MacAudioProvider → native-audio, which throws if the
// native binary is missing / ABI-mismatched). This module is imported by main.ts
// BEFORE Sentry.init() + setupLogging() run, so a top-level require here would
// turn a bad native load into a silent, unreported pre-Sentry crash. Deferring to
// first cue-start keeps that load inside initAudioProvider()'s guarded path (and
// well after logging/Sentry are configured).
function getRecorder(): { startUserStreaming: Function; stopUserStreaming: Function } {
  return require('../recorder');
}
function getAudioStreamerCtor(): any {
  return require('../streaming/audioStreamer').AudioStreamer;
}

// Match main.ts: app.isPackaged is reliable at module-load time; NODE_ENV is not
// yet set when this module is imported, so keying off it would leak dev logging
// into packaged production builds.
const isDev = !app.isPackaged;

const CUE_MIC_JS_WARMUP_MS = 500;
const CUE_MIC_JS_RESTART_WAIT_MS = 700;

// Platform audio provider (ScreenCaptureKit on macOS; stubbed on Windows).
// Loaded via initAudioProvider() (called from main after logging/Sentry are set
// up) so the native module's first load happens inside a guarded, reported path
// — see the lazy getRecorder/getAudioStreamerCtor note above.
let provider: IAudioProvider | null = null;

// Active Cue streamer (2 audio websockets: user + prospect). Null when idle. Set from the press of
// Start, so it has no sessionId until the server creates the session (SAYSO-788).
let cueAudioStreamer: any = null;

/** Whether this is still the Cue the user wants: a Stop, a Reset or a new start replaces it. */
const isCurrentCue = (streamer: any): boolean => cueAudioStreamer === streamer;

/** A Cue between the press of Start and the moment it's fully up. */
interface CueStart {
  id: string;
  streamer: any;
  timer: CueStartTimer;
  /** Settles once the mic and the call's audio are being captured, or one of them couldn't be. */
  capture: Promise<void>;
  reported: boolean;
}
let cueStart: CueStart | null = null;

/** Serialize stop-cue: overlapping IPC invokes await the same teardown (no double native stop). */
let cueStopInFlight: Promise<{ success: boolean; error?: string; deduped?: boolean }> | null = null;

/** Per-session telemetry: chunks + bytes forwarded from native callbacks into AudioStreamer, plus
 *  signal levels (SAYSO-428) — byte counts alone read "healthy" for a mic that streams silence. */
function emptyCueCaptureStats() {
  return {
    userChunks: 0,
    prospectChunks: 0,
    userBytes: 0,
    prospectBytes: 0,
    userLastChunkAtMs: 0, // SAYSO-431: stall reports say how long the mic had been quiet
    userPeak: 0,
    userSumSq: 0,
    userSamples: 0,
    userSilentMs: 0,
    userAudioMs: 0,
    prospectPeak: 0,
    prospectSumSq: 0,
    prospectSamples: 0,
    sessionStartedAtMs: 0,
    firstUserBufferAtMs: 0,
  };
}
type CueCaptureStats = ReturnType<typeof emptyCueCaptureStats>;
let cueCaptureStats = emptyCueCaptureStats();
let cuePreviousTeardownAtMs = 0;

/** SAYSO-428: silent-mic watchdog. A user block below the floor counts as silent. −80 dBFS, not −70:
 *  a dead mic reads around −100 (zeroed buffers, muted input), while a quiet room on a low-noise
 *  AirPods mic reads −70 to −75 — an AirPods test session logged 8.4s of sub-−70 blocks from the
 *  agent merely listening. The floor has to sit below a real quiet room or this cries wolf on the
 *  agent listening through a long prospect monologue, which is routine on a sales call. It also
 *  only alerts when the call itself has audio, so a pause with nobody talking never fires it.
 *  Logs only: the coach-window banner was removed in SAYSO-468 and the mid-session Sentry events after
 *  that, because this floor is miscalibrated for Windows drivers that zero silence (−100 to −165 dBFS
 *  on a working mic), so it fires whenever the agent listens. The teardown no-speech event is the
 *  Sentry signal for a dead mic. Detection stays as data for the redesign (SAYSO-458). */
const CUE_MIC_SILENCE_FLOOR_DB = -80;
const CUE_PROSPECT_SPEECH_DB = -50;
// 20s, not 10s: an AirPods test session logged 8.4s of sub-floor blocks purely from the agent
// listening in a quiet room (their mic noise floor is far lower than the built-in mic's), so a 10s
// window would eventually cry wolf on a long listening stretch. A genuinely dead mic stays silent
// indefinitely, so the extra 10s costs nothing real. Raised to 30s in SAYSO-459: on Windows a
// working mic reads as zeros while the agent listens, and 20s fired on routine listening stretches.
const CUE_MIC_SILENT_ALERT_MS = 30000;
function emptyCueMicSilence() {
  return {
    silentSinceMs: null as number | null,
    lastProspectSpeechMs: 0,
    lastProspectRmsDb: -120,
    alerted: false,
    everAlerted: false,
    lastSilentTotalMs: null as number | null,
  };
}
let cueMicSilence = emptyCueMicSilence();
const CUE_SILENT_SESSION_MIN_AUDIO_MS = 60000;
/** Teardown event gate: the session's loudest mic sample never reached this. A silent *fraction*
 *  can't be the gate — Windows drivers zero a working mic between words, so every listen-heavy call
 *  would qualify. A peak this low means the mic never heard speech at all. */
const CUE_SILENT_SESSION_MAX_PEAK_DB = -60;

let cueLowAudioTimer: ReturnType<typeof setTimeout> | null = null;

// ─── Voice levels for the widget's voice bars (SAYSO-811) ─────────────────────
// About 15 updates a second: enough for the bars to follow speech, light on IPC.
const CUE_VOICE_LEVELS_INTERVAL_MS = 66;
const cueVoiceLevels = new VoiceLevelMeter();
let cueVoiceLevelsTimer: ReturnType<typeof setInterval> | null = null;

function startCueVoiceLevels() {
  stopCueVoiceLevels();
  cueVoiceLevelsTimer = setInterval(() => {
    // Nothing arrived this tick: send nothing, so the widget's dots stop beating
    const levels = cueVoiceLevels.take();
    if (!levels) return;
    try {
      if (global.coachWindow && !global.coachWindow.isDestroyed()) {
        global.coachWindow.webContents.send('cue-audio-levels', levels);
      }
    } catch {
      /* ignore */
    }
  }, CUE_VOICE_LEVELS_INTERVAL_MS);
}

function stopCueVoiceLevels() {
  if (cueVoiceLevelsTimer) {
    clearInterval(cueVoiceLevelsTimer);
    cueVoiceLevelsTimer = null;
  }
  cueVoiceLevels.reset();
}

/** SAYSO-353: throttles Sentry.captureException for mic_route_recovery_failed to once per session
 *  — a persistently flapping device can otherwise fire it every ~30s for the rest of the call. The
 *  coach-window banner still re-shows every time (harmless, idempotent UI state); only the Sentry
 *  report is throttled. Reset at session start alongside cueCaptureStats. */
let micRecoveryFailedReportedThisSession = false;

/** Echo cancellation over the current call: dedupes its Sentry warnings to one per
 *  failure type per call, and builds the one summary per call. Reset at session start. */
const aecCall = createAecCallTracker();
let aecCallOpen = false;
/** Set once the start has worked. A start that failed or was cancelled threw its audio away, so it
 *  has no numbers to save. */
let aecCallSessionId: string | null = null;
/** Pending end-of-call summary. Native emits the final `aec_stopped` from the mic stop, and its
 *  lifecycle events reach JS asynchronously, so the summary waits briefly after teardown. */
let aecCallSummaryTimer: ReturnType<typeof setTimeout> | null = null;
const AEC_CALL_SUMMARY_DELAY_MS = 500;

/** Keeps the call's echo-cancellation state on the Sentry scope, so any event during the call
 *  carries it. Local only: sends nothing. */
function updateAecSentryScope(): void {
  const summary = aecCall.summary();
  if (!summary) return;
  Sentry.setTags(aecCallSummaryTags(summary));
  Sentry.setContext('echo_cancellation', { ...summary });
}

function clearAecSentryScope(): void {
  Sentry.setTags({ aec_enabled: undefined, aec_active: undefined, aec_fallback: undefined });
  Sentry.setContext('echo_cancellation', null);
}

/** How much of the call's audio we captured (SAYSO-737), echo cancellation on or off. Opened and
 *  closed with aecCallOpen. */
const callAudio = createCallAudioTracker();
let callAudioPriority = false;
let callCpuAtStart: CpuTimes | null = null;
/** Below this the call never really started: nothing worth saving. */
const CALL_AUDIO_MIN_SECONDS = 5;
/** Saves the numbers on the session, injected via registerCueIpc. */
let saveCallAudioStats: CueIpcDeps['saveCallAudioStats'] = () => {};

function chunkDurationMs(buffer: Buffer, format: AudioFormat): number {
  const bytesPerSecond = format.sampleRate * format.channels * (format.bitDepth / 8);
  return bytesPerSecond > 0 ? (buffer.length / bytesPerSecond) * 1000 : 0;
}

/** End of call: log the audio numbers, save them on the session, and warn Sentry when too much of
 *  the mic was lost. Never throws. */
function reportCallAudio(sessionId: string, echo: AecCallSummary | null): void {
  if (!callAudio.hadMic()) return;
  try {
    const cpus = os.cpus();
    const stats = callAudio.build({
      platform: IS_MAC ? 'mac' : 'windows',
      appVersion: app.getVersion(),
      audioPriority: callAudioPriority,
      echo: echo?.enabled ? echo : null,
      device: {
        cpu: cpus[0]?.model.trim().slice(0, 128) || null,
        cores: cpus.length || null,
        ramMb: Math.round(os.totalmem() / 1024 ** 2),
        freeRamMb: Math.round(os.freemem() / 1024 ** 2),
        cpuBusyPct: cpuBusyPercent(callCpuAtStart, sumCpuTimes(cpus)),
      },
    });
    if (stats.duration_s < CALL_AUDIO_MIN_SECONDS) return;
    console.log(`[Cue] Call audio stats — session=${sessionId} ${JSON.stringify(stats)}`);
    if (lostMicAudio(stats)) {
      Sentry.captureMessage('[Cue] Mic audio was lost during the call', {
        level: 'warning',
        tags: { aec_enabled: String(echo?.enabled ?? false), audio_priority: String(stats.audio_priority) },
        // One level deep each: Sentry cuts off nested objects (normalizeDepth 3).
        contexts: { call_audio: { ...stats, mic: undefined, device: undefined }, call_audio_mic: stats.mic, call_audio_device: stats.device },
        extra: { sessionId },
      });
    }
    saveCallAudioStats(sessionId, stats);
  } catch (error) {
    console.error('[Cue] Failed to report the call audio stats:', error);
  }
}

/** End of call: the audio numbers, one echo cancellation log line, and one Sentry event only when
 *  echo cancellation was on and failed. Never throws. */
function finishAecCall(): void {
  if (aecCallSummaryTimer) {
    clearTimeout(aecCallSummaryTimer);
    aecCallSummaryTimer = null;
  }
  callAudio.stop(Date.now());  // app quit mid-call: nothing stopped it before
  try {
    const summary = aecCall.summary();
    if (aecCallSessionId) reportCallAudio(aecCallSessionId, summary);
    if (summary) {
      console.log(`[Cue] Echo cancellation summary — session=${aecCallSessionId ?? 'unknown'} ${formatAecCallSummary(summary)}`);
      if (summary.enabled && summary.hadProblem) {
        Sentry.captureMessage('[Cue] Echo cancellation fell back during the call', {
          level: 'warning',
          tags: aecCallSummaryTags(summary),
          contexts: { echo_cancellation: { ...summary } },
          extra: { sessionId: aecCallSessionId },
        });
      }
    }
  } catch (error) {
    console.error('[Cue] Failed to report the echo cancellation summary:', error);
  } finally {
    clearAecSentryScope();
    aecCall.reset(false);
    aecCallOpen = false;
    aecCallSessionId = null;
  }
}

/** App quit: report the open call's summary now. The usual 500 ms wait for the final
 *  `aec_stopped` can outlive the process, and Electron doesn't await an async before-quit, so the
 *  summary uses the totals so far. No-op when no call is open. */
export function finishEchoCancellationCallNow(): void {
  if (aecCallOpen) finishAecCall();
}

/** Every path that ends a call: stop, failed start, cleanup. No-op when no call is open. */
function scheduleAecCallSummary(): void {
  if (!aecCallOpen) return;
  callAudio.stop(Date.now());
  if (aecCallSummaryTimer) clearTimeout(aecCallSummaryTimer);
  aecCallSummaryTimer = setTimeout(finishAecCall, AEC_CALL_SUMMARY_DELAY_MS);
}

function startAecCall(): void {
  if (aecCallOpen) finishAecCall();  // previous call's summary still pending
  let enabledNow = false;
  try {
    enabledNow = provider?.getEchoCancellationState?.()?.enabled ?? false;
  } catch {
    /* treat as off */
  }
  aecCall.reset(enabledNow);
  aecCallOpen = true;
  callAudio.reset();
  callCpuAtStart = sumCpuTimes(os.cpus());
  // Before the mic starts: audio threads read it as they start. The session has no id yet, so the
  // split between the two groups uses one of its own.
  callAudioPriority = shouldRaiseAudioPriority(process.env.AUDIO_PRIORITY_ON, randomUUID());
  const prioritySupported = provider?.setAudioPriority?.(callAudioPriority) ?? false;
  callAudioPriority &&= prioritySupported;
  clearAecSentryScope();
  updateAecSentryScope();
}

/** SAYSO-353: mid-session mic-stall watchdog — see startCueMicStallWatchdog. */
const CUE_MIC_STALL_CHECK_MS = 8000;
/** SAYSO-383: native starts one stall episode may spend before the watchdog gives up and tells the
 *  user. An episode ends when user chunks advance again, or with a wake from sleep. */
const CUE_MIC_STALL_MAX_RESTARTS = 3;
let cueMicStallTimer: ReturnType<typeof setInterval> | null = null;
let cueMicStallLastUserChunks = 0;
let cueMicStallRecovering = false;
let cueMicStallRestarts = 0;
let cueMicStallEpisodeStartedAtMs = 0;
let cueMicStallGaveUp = false;
/** Outlives cueMicStallGaveUp across a wake, so returning audio still clears the Reset banner. */
let cueMicStallBannerShown = false;

/** SAYSO-383: the watchdog must not restart the mic while the Mac sleeps. Timers still fire in dark
 *  wakes with no `resume` (Bryson 09-02: 9 restart storms in one sleep; Sheldon 10-22: 4 engine
 *  rebuilds 53s into a sleep). */
let systemAsleep = false;
let screenLocked = false;
let cueMicStallGraceUntilMs = 0;
/** A missed `resume` must not disable the watchdog forever: input after the pause means awake. */
const cueMicStallInput = createNewInputDetector(() => powerMonitor.getSystemIdleTime());

/** Shared by every JS mic start so retries never multiply and never land <1s apart (SAYSO-383). */
const micStarter = createMicStarter();

/** Onboarding-window notifier, injected via registerCueIpc. Used by stopCue(). */
let notifyOnboarding: (channel: string) => void = () => {};

/** Dependencies injected by main so this module stays free of window/permission internals. */
export interface CueIpcDeps {
  checkOSPermissionsGranted: () => Promise<{
    granted: boolean;
    mic: boolean;
    screen: boolean;
    systemAudio?: SystemAudioPermissionState | null;
    systemAudioFallback?: boolean;
  }>;
  createSplashWindow: () => void;
  sendToOnboardingWindow: (channel: string) => void;
  /** The press of Start, before the mic opens (which blocks main). Must never throw. */
  onCueStartPressed: () => void;
  /** Fire and forget: must never throw or hold up the next call. */
  saveCallAudioStats: (sessionId: string, stats: CallAudioStats) => void;
}

// ─── Provider lifecycle ───────────────────────────────────────────────────────

/** Load the platform audio provider. Call once, after logging is configured. */
export function initAudioProvider(): void {
  installMicDiagnosticsListeners();
  installCueMicStallPowerListeners();
  try {
    provider = require('./index').default;
    // Native lifecycle diagnostics (SAYSO-355): route to console so the prod file logger captures
    // them, and escalate `_failed` events (e.g. an orphaned SCK stream that would not stop — a
    // zombie capture holding the screen-recording indicator) to Sentry.
    if (provider && typeof provider.setLifecycleEventCallback === 'function') {
      provider.setLifecycleEventCallback((event: string) => {
        console.warn(`[NativeAudio] lifecycle: ${event}`);
        callAudio.onEvent(event);

        if (event.startsWith('aec_')) {
          aecCall.onEvent(event);
          // Only while a call is open: `aec_switched` fires at Cue start, before startAecCall, and a
          // start that fails there would otherwise leave the tags on every later, unrelated error.
          if (aecCallOpen) updateAecSentryScope();
          // Echo cancellation never costs mic audio (the mic passes through), so its failures stay
          // warnings, and each type reaches Sentry at most once per call.
          // Matched by name: `aec_stats mode=passthrough_failed` also contains `_failed`.
          if (event.startsWith('aec_failed')) {
            if (aecCall.shouldReport(event)) Sentry.captureMessage(`[native-audio] ${event}`, 'warning');
          }
          return;
        }

        if (event.startsWith('mic_route_recovery_failed')) {
          // SAYSO-353: terminal mid-session mic-recovery failure (native backoff exhausted its
          // ~30s ceiling). Escalates harder than the generic `_failed` path below — a real Error
          // for better Sentry grouping/stack, plus a user-visible notice, since this is silent
          // audio loss for the rest of the call otherwise. Sentry report throttled to once per
          // session (a flapping device could otherwise re-fire this every ~30s) — the banner still
          // shows every time regardless, since that's cheap, idempotent UI state, not an API call.
          if (!micRecoveryFailedReportedThisSession) {
            micRecoveryFailedReportedThisSession = true;
            Sentry.captureException(new Error(`[native-audio] ${event}`));
          }
          try {
            if (global.coachWindow && !global.coachWindow.isDestroyed()) {
              global.coachWindow.webContents.send('cue-mic-recovery-failed');
            }
          } catch {
            /* ignore */
          }
          return;
        }

        if (event.startsWith('mic_route_recovery_succeeded')) {
          // SAYSO-353: native can self-heal *after* the terminal-failure banner above was already
          // shown (a later device-change notification succeeds on its own). Without this, the
          // banner telling the user to Reset stays on screen over an already-working session.
          try {
            if (global.coachWindow && !global.coachWindow.isDestroyed()) {
              global.coachWindow.webContents.send('cue-mic-recovery-succeeded');
            }
          } catch {
            /* ignore */
          }
          return;
        }

        if (event.includes('_failed')) {
          Sentry.captureMessage(`[native-audio] ${event}`, 'warning');
        }
      });
    }
  } catch (error) {
    Sentry.captureException(error);
  }
}

/**
 * Non-prompting screen-recording status (macOS). False when the provider is unavailable.
 * Pass warnIfUnavailable for status-reporting callers that want a diagnostic when the
 * provider can't answer; the onboarding-gate caller leaves it off (silent).
 */
export function isScreenRecordingGranted(opts?: { warnIfUnavailable?: boolean }): boolean {
  if (!provider || typeof provider.checkScreenRecordingGranted !== 'function') {
    if (opts?.warnIfUnavailable) {
      console.warn('[Permissions] checkScreenRecordingGranted not available on nativeAudio');
    }
    return false;
  }
  return !!provider.checkScreenRecordingGranted();
}

/** Ask the OS to surface the Screen Recording prompt/settings (macOS). No-op otherwise. */
export function requestScreenRecordingPermission(): void {
  if (!provider || typeof provider.requestScreenRecordingPermission !== 'function') return;
  try { provider.requestScreenRecordingPermission(); } catch { /* ignore */ }
}

export const FORCE_SCK_AUDIO_FEATURE = 'force_sck_audio';

let lastAppliedForceSck: boolean | null = null;

export function applySystemAudioBackendOverride(): void {
  if (!provider || typeof provider.setForceScreenCaptureKit !== 'function') return;
  let force = false;
  try {
    force = cacheStore.getValue('enabledFeatures').includes(FORCE_SCK_AUDIO_FEATURE);
  } catch {
    force = false;
  }
  if (force === lastAppliedForceSck) return;
  lastAppliedForceSck = force;
  provider.setForceScreenCaptureKit(force);
  console.log(`[Audio] System-audio backend override: ${force ? 'forcing ScreenCaptureKit' : 'none'}`);
}

// One build switch per environment, so it can be proven on staging before production gets it:
// `echo_cancellation_on` in the packaged package.json, set by electron-builder's extraMetadata
// (build.staging.js for staging, package.json `build.extraMetadata` for production). The
// ECHO_CANCELLATION_ON env var (1 / 0) overrides it, which is how a dev run (`npm run dev`, no
// extraMetadata) turns it on. The user's Settings > Audio switch must be on too (SAYSO-739).
const appPkg = require('../../package.json') as { echo_cancellation_on?: boolean };

export function isEchoCancellationOn(): boolean {
  const buildOn = isBuildEchoCancellationOn(process.env.ECHO_CANCELLATION_ON, appPkg.echo_cancellation_on);
  return shouldRunEchoCancellation(buildOn, cacheStore.getValue('echoCancellationEnabled'));
}

// Both native modules start with echo cancellation off, so a build with the switch off never
// calls into them. On Windows that also keeps a dev's SAYSO_AEC_ENABLE in force.
let lastAppliedEcho: EchoCancellationMode = 'off';

// Read at each Cue start, and only there: the session keeps that value to its end, matching
// coach_sessions.echo_cancellation_enabled (server migration 075). A change made in Settings
// mid-call applies at the next Cue start. On means `auto`: macOS skips it on headphones (nothing
// to cancel); Windows has no such check and treats it as on.
export function applyEchoCancellationSetting(): void {
  if (!provider) return;
  const mode: EchoCancellationMode = isEchoCancellationOn() ? 'auto' : 'off';
  if (mode === lastAppliedEcho) {
    // Logged at every start, so a support log always says which way a session ran. Unchanged
    // means the native module already holds this mode: nothing to call.
    console.log(`[Audio] Echo cancellation: ${mode !== 'off' ? 'on' : 'off'} (unchanged)`);
    return;
  }
  lastAppliedEcho = mode;
  // The shared index.js wrapper defines both switches on every platform and returns null / false
  // when the native module lacks one, so which exists is decided by calling, not by typeof.
  // macOS exports setEchoCancellation (modes); Windows exports setEchoCancellationEnabled (on/off).
  const result = provider.setEchoCancellation?.(mode) ?? null;
  if (result) {
    console.log(`[Audio] Echo cancellation: ${mode} (engine ${result.available ? 'linked' : 'not linked'}, ${result.engaged ? (result.appliedLive ? 'applied live' : 'engaged') : 'applies at next mic start'})`);
    return;
  }
  const supported = provider.setEchoCancellationEnabled?.(mode !== 'off') ?? false;
  console.log(`[Audio] Echo cancellation: ${mode !== 'off' ? 'on' : 'off'}${supported ? '' : ' (not in this native build)'}`);
}

export function getSystemAudioBackend(): SystemAudioBackend | null {
  if (!provider || typeof provider.getSystemAudioBackend !== 'function') return null;
  applySystemAudioBackendOverride();
  return provider.getSystemAudioBackend() ?? null;
}

export function usesCoreAudioTap(): boolean {
  return getSystemAudioBackend() === 'core-audio-tap';
}

export function getSystemAudioPermission(): SystemAudioPermissionState | null {
  if (!provider || typeof provider.getSystemAudioPermissionStatus !== 'function') return null;
  return provider.getSystemAudioPermissionStatus() ?? null;
}

export async function requestSystemAudioPermission(): Promise<SystemAudioPermissionState | null> {
  if (!provider || typeof provider.requestSystemAudioPermission !== 'function') return null;
  try {
    return (await provider.requestSystemAudioPermission()) ?? null;
  } catch (e) {
    console.warn('[Permissions] requestSystemAudioPermission failed:', e);
    return getSystemAudioPermission();
  }
}

// ─── Cue lifecycle accessors (used by auth handlers in main) ──────────────────

/** True while a Cue session is active. */
export function isCueActive(): boolean {
  return cueAudioStreamer !== null;
}

/** Starts whose coach window still has work to do, such as closing the session of a start the user
 *  stopped. Emits a start's id once it's done. */
const unsettledStarts = new Map<string, Electron.WebContents>();
const startSettled = new EventEmitter();

/**
 * Resolves once the coach window's starts have all settled, or after `timeoutMs`. Null when there
 * are none. The window must stay alive until then: only it learns the id of a session the server
 * was still creating (SAYSO-788).
 */
export function whenCueStartsSettle(sender: Electron.WebContents, timeoutMs: number): Promise<void> | null {
  const isPending = () => [...unsettledStarts.values()].includes(sender);
  if (!isPending()) return null;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timeout);
      startSettled.off('settled', check);
      for (const [startId, owner] of unsettledStarts) if (owner === sender) unsettledStarts.delete(startId);
      resolve();
    };
    const check = () => { if (!isPending()) done(); };
    const timeout = setTimeout(done, timeoutMs);
    startSettled.on('settled', check);
  });
}

/** Session id of the active Cue session, or null when idle or still being created. */
export function getActiveCueSessionId(): string | null {
  return cueAudioStreamer?.sessionId ?? null;
}

/** Keep the active Cue websocket token current across auth refreshes. */
export function updateCueToken(token: string): void {
  if (cueAudioStreamer) cueAudioStreamer.updateToken(token);
}

/** Stop Cue reconnect loops on session expiry (no valid token to reconnect with). */
export function stopCueForSessionExpired(): void {
  // SAYSO-353 review finding: this path never cleared either per-session watchdog, so both kept
  // running against a session whose auth just died. The mic-stall watchdog is the more consequential
  // gap — its self-clear guard (a different streamer) never fires because cueAudioStreamer stays
  // the same one here, so it would otherwise call stopUserStreaming/
  // startUserStreaming on a killed session on its next tick.
  clearCueLowAudioTimer();
  clearCueMicStallWatchdog();
  if (cueAudioStreamer) {
    cueAudioStreamer.shouldReconnect = false;
    cueAudioStreamer.stop(false).catch(() => {});
  }
}

// ─── Low-audio watchdog ───────────────────────────────────────────────────────

function clearCueLowAudioTimer() {
  if (cueLowAudioTimer) {
    clearTimeout(cueLowAudioTimer);
    cueLowAudioTimer = null;
  }
}

function scheduleCueLowAudioCheck(streamer: any) {
  clearCueLowAudioTimer();
  cueLowAudioTimer = setTimeout(() => {
    cueLowAudioTimer = null;
    if (!isCurrentCue(streamer)) return;
    if (cueCaptureStats.userChunks > 0) return;
    try {
      if (global.coachWindow && !global.coachWindow.isDestroyed()) {
        global.coachWindow.webContents.send('cue-low-user-audio', { sessionId: streamer.sessionId });
      }
    } catch {
      /* ignore */
    }
  }, 4000);
}

// ─── Signal levels + silent-mic watchdog (SAYSO-428) ──────────────────────────

function toDb(linear: number): number {
  return linear > 0 ? 20 * Math.log10(linear) : -120;
}

/** Peak / sum-of-squares of one PCM block, in the native format the provider reports. Channel
 *  layout doesn't matter for level, so interleaved samples are read straight through. */
function measurePcmBlock(buffer: Buffer, format: AudioFormat): { peak: number; sumSq: number; samples: number; durationMs: number } | null {
  if (!buffer || buffer.length === 0 || !format?.sampleRate || !format?.channels) return null;
  const bytesPerSample = format.bitDepth / 8;
  if (bytesPerSample !== 2 && bytesPerSample !== 4) return null;
  const samples = Math.floor(buffer.length / bytesPerSample);
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const offset = i * bytesPerSample;
    const s = bytesPerSample === 2
      ? buffer.readInt16LE(offset) / 32768
      : format.isFloat ? buffer.readFloatLE(offset) : buffer.readInt32LE(offset) / 2147483648;
    const a = Math.abs(s);
    if (a > peak) peak = a;
    sumSq += s * s;
  }
  return { peak, sumSq, samples, durationMs: (samples / format.channels / format.sampleRate) * 1000 };
}

function trackCueUserLevel(sessionId: string | null, buffer: Buffer, format: AudioFormat) {
  const level = measurePcmBlock(buffer, format);
  if (!level || level.samples === 0) return;
  // Stats describe what we actually send (post-gain). The watchdog subtracts the AGC gain the native
  // side reports, so a dead mic on a multi-channel route can't be masked by up to +36 dB of boost.
  cueCaptureStats.userPeak = Math.max(cueCaptureStats.userPeak, level.peak);
  cueCaptureStats.userSumSq += level.sumSq;
  cueCaptureStats.userSamples += level.samples;
  cueCaptureStats.userAudioMs += level.durationMs;

  const gainDb = typeof format.gainDb === 'number' && isFinite(format.gainDb) ? format.gainDb : 0;
  const sentRmsDb = toDb(Math.sqrt(level.sumSq / level.samples));
  // The bars show what is sent, gain included, like the stats above
  cueVoiceLevels.note('user', sentRmsDb);
  const rmsDb = sentRmsDb - gainDb;
  const now = Date.now();
  if (rmsDb >= CUE_MIC_SILENCE_FLOOR_DB) {
    const silentTotalMs = cueMicSilence.silentSinceMs !== null ? now - cueMicSilence.silentSinceMs : null;
    cueMicSilence.silentSinceMs = null;
    if (cueMicSilence.alerted) {
      cueMicSilence.alerted = false;
      cueMicSilence.lastSilentTotalMs = silentTotalMs;
      console.log('[Cue] Microphone signal restored', { sessionId, silentTotalMs, rmsDb: Number(rmsDb.toFixed(1)) });
    }
    return;
  }

  cueCaptureStats.userSilentMs += level.durationMs;
  if (cueMicSilence.silentSinceMs === null) cueMicSilence.silentSinceMs = now;
  const silentForMs = now - cueMicSilence.silentSinceMs;
  const callHasAudio = cueMicSilence.lastProspectSpeechMs >= cueMicSilence.silentSinceMs;
  if (silentForMs < CUE_MIC_SILENT_ALERT_MS || !callHasAudio || cueMicSilence.alerted) return;

  cueMicSilence.alerted = true; // once per silent stretch; cleared when the signal comes back
  cueMicSilence.everAlerted = true; // sticky for the session: the teardown event's mic_silence_alerted tag
  console.warn('[Cue] Microphone is delivering buffers but no signal while the call has audio', {
    sessionId,
    silentForMs,
    rmsDb: Number(rmsDb.toFixed(1)),
    gainDb: Number(gainDb.toFixed(1)),
    peakDb: Number((toDb(level.peak) - gainDb).toFixed(1)),
    prospectRmsDb: Number(cueMicSilence.lastProspectRmsDb.toFixed(1)),
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitDepth: format.bitDepth,
  });
}

// ─── Mic silence reporting (SAYSO-459) ────────────────────────────────────────
// Native device reads happen only here, at a qualifying teardown, never per buffer. Callers pass
// plain copies of session state: start-cue reassigns cueCaptureStats and cueMicSilence, so nothing
// below may read module state after an await. Never throws.

type CueSessionSummary = ReturnType<typeof summarizeCueLevelStats>;

function bucketSilentFraction(fraction: number): string {
  if (fraction >= 0.95) return '95_100';
  if (fraction >= 0.9) return '90_94';
  if (fraction >= 0.8) return '80_89';
  return '0_79';
}

/** Separates "digital zeros" from "faint signal, never speech". Only sessions at or below
 *  CUE_SILENT_SESSION_MAX_PEAK_DB are reported, so there is no "normal" bucket. */
function bucketUserPeak(peakDb: number): string {
  return peakDb < -90 ? 'dead' : 'quiet';
}

function isNoSpeechSession(stats: CueCaptureStats, silence: ReturnType<typeof emptyCueMicSilence>): boolean {
  return (
    stats.userChunks > 0 &&
    stats.userAudioMs >= CUE_SILENT_SESSION_MIN_AUDIO_MS &&
    silence.lastProspectSpeechMs > 0 &&
    toDb(stats.userPeak) <= CUE_SILENT_SESSION_MAX_PEAK_DB
  );
}

async function reportCueSilentSession(
  diagnosticsPending: ReturnType<typeof collectMicDiagnostics>,
  sessionId: string | null,
  session: CueSessionSummary,
  silence: ReturnType<typeof emptyCueMicSilence>,
) {
  try {
    const diagnostics = await diagnosticsPending;
    const fraction = session.userSilentFraction ?? 1;
    Sentry.captureMessage('[Cue] Session ended without hearing speech from the mic', {
      level: 'warning',
      tags: {
        ...diagnostics.tags,
        mic_silent_bucket: bucketSilentFraction(fraction),
        mic_user_peak_bucket: bucketUserPeak(session.userPeakDb),
        mic_ended_silent: String(silence.silentSinceMs !== null),
        mic_silence_alerted: String(silence.everAlerted),
      },
      extra: { sessionId, lastSilentTotalMs: silence.lastSilentTotalMs, cue_session: session, ...diagnostics.extra },
    });
  } catch (error) {
    console.error('[Cue] Failed to report silent session:', error);
  }
}

function trackCueProspectLevel(buffer: Buffer, format: AudioFormat) {
  const level = measurePcmBlock(buffer, format);
  if (!level || level.samples === 0) return;
  cueCaptureStats.prospectPeak = Math.max(cueCaptureStats.prospectPeak, level.peak);
  cueCaptureStats.prospectSumSq += level.sumSq;
  cueCaptureStats.prospectSamples += level.samples;
  const rmsDb = toDb(Math.sqrt(level.sumSq / level.samples));
  cueVoiceLevels.note('prospect', rmsDb);
  if (rmsDb > cueMicSilence.lastProspectRmsDb) cueMicSilence.lastProspectRmsDb = rmsDb;
  if (rmsDb >= CUE_PROSPECT_SPEECH_DB) {
    cueMicSilence.lastProspectSpeechMs = Date.now();
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const rmsDbOf = (sumSq: number, samples: number) => (samples > 0 ? toDb(Math.sqrt(sumSq / samples)) : -120);

/** SAYSO-459: session context for Sentry — one flat object (Sentry's normalizeDepth is 3). Unknowns
 *  are null, never undefined and never a 0 that reads like a measurement. */
function summarizeCueLevelStats(stats: CueCaptureStats, nowMs: number) {
  return {
    userPeakDb: round1(toDb(stats.userPeak)),
    userRmsDb: round1(rmsDbOf(stats.userSumSq, stats.userSamples)),
    userSilentMs: Math.round(stats.userSilentMs),
    userAudioMs: Math.round(stats.userAudioMs),
    userSilentFraction: stats.userAudioMs > 0 ? Math.round((stats.userSilentMs / stats.userAudioMs) * 1000) / 1000 : null,
    userChunks: stats.userChunks,
    userBytes: stats.userBytes,
    prospectPeakDb: round1(toDb(stats.prospectPeak)),
    prospectRmsDb: round1(rmsDbOf(stats.prospectSumSq, stats.prospectSamples)),
    prospectChunks: stats.prospectChunks,
    prospectBytes: stats.prospectBytes,
    sessionDurationMs: stats.sessionStartedAtMs > 0 ? nowMs - stats.sessionStartedAtMs : null,
    msSinceFirstUserBuffer: stats.firstUserBufferAtMs > 0 ? nowMs - stats.firstUserBufferAtMs : null,
    msSincePreviousTeardown: cuePreviousTeardownAtMs > 0 ? nowMs - cuePreviousTeardownAtMs : null,
  };
}

function formatCueLevelStats(s: CueSessionSummary): string {
  return (
    `userPeakDb=${s.userPeakDb.toFixed(1)} userRmsDb=${s.userRmsDb.toFixed(1)} ` +
    `userSilentSeconds=${(s.userSilentMs / 1000).toFixed(1)} userAudioSeconds=${(s.userAudioMs / 1000).toFixed(1)} ` +
    `prospectPeakDb=${s.prospectPeakDb.toFixed(1)} prospectRmsDb=${s.prospectRmsDb.toFixed(1)}`
  );
}

// ─── Mic start with retry (SAYSO-383) ─────────────────────────────────────────

/**
 * Start the user mic for this Cue through the shared backoff. Per-attempt failures only log; the
 * final failure is reported once here, tagged with the attempt count, and comes back marked
 * `__cueStreamingReported` so start-cue's catch doesn't report it again.
 */
async function startCueUserMic(
  streamer: any,
  streamingCallback: (buffer: Buffer, format: unknown) => void,
  origin: MicStartOrigin,
  maxAttempts: number,
): Promise<MicStartAttemptsResult> {
  const result = await micStarter.startWithBackoff({
    start: () => getRecorder().startUserStreaming({ streamingCallback, origin, sessionId: streamer.sessionId, report: false }),
    isCurrent: () => isCurrentCue(streamer),
    maxAttempts,
    onAttemptFailed: (attempt, error: any, retryInMs) => {
      console.warn(`[Cue] Mic start attempt ${attempt}/${maxAttempts} failed (${error?.micStartReason ?? error?.message})` +
        (retryInMs !== null ? ` — retrying in ${retryInMs}ms` : ''), { sessionId: streamer.sessionId, origin });
    },
  });
  const { sessionId } = streamer;

  if (result.ok) {
    if (result.attempts > 1) console.warn(`[Cue] Mic started on attempt ${result.attempts}`, { sessionId, origin });
    return result;
  }
  if (result.abandoned) {
    console.warn('[Cue] Mic start abandoned — session changed between attempts', { sessionId, origin, attempts: result.attempts });
    return result;
  }

  const error: any = result.error ?? new Error('Failed to start microphone capture');
  const diagnostics = await collectMicDiagnostics(provider, { origin, sessionId });
  console.warn(`[Cue] Mic start failed after ${result.attempts} attempt(s): ${diagnostics.summary}`);
  Sentry.captureException(error, {
    tags: {
      ...(error.micStartReason ? { mic_start_reason: error.micStartReason } : {}),
      mic_start_attempts: String(result.attempts),
      ...diagnostics.tags,
    },
    extra: diagnostics.extra,
  });
  error.__cueStreamingReported = true;
  return { ...result, error };
}

/** An expected end to a start, not a failure worth a Sentry event. The message is the code the
 *  renderer sees (src/utils/errorReporting.ts). */
function expectedCueStartError(code: 'cue_start_cancelled' | 'permissions_denied'): Error {
  const error: any = new Error(code);
  error.__cueStreamingReported = true;
  return error;
}

/** The error a start ends with when the mic never came up. Abandoned: the user stopped mid-retry. */
function cueMicStartError(result: MicStartAttemptsResult): Error {
  return result.abandoned ? expectedCueStartError('cue_start_cancelled') : result.error as Error;
}

// ─── Mid-session mic-stall watchdog (SAYSO-353, SAYSO-383) ────────────────────

function clearCueMicStallWatchdog() {
  if (cueMicStallTimer) {
    clearInterval(cueMicStallTimer);
    cueMicStallTimer = null;
  }
  cueMicStallLastUserChunks = 0;
  cueMicStallRecovering = false;
  resetCueMicStallEpisode();
  cueMicStallBannerShown = false;
  cueMicStallGraceUntilMs = 0;
}

/** A fresh stall episode: full restart budget, not given up. The banner flag is each caller's call. */
function resetCueMicStallEpisode(): void {
  cueMicStallRestarts = 0;
  cueMicStallEpisodeStartedAtMs = 0;
  cueMicStallGaveUp = false;
}

function installCueMicStallPowerListeners(): void {
  const pause = (why: string) => () => {
    if (why === 'suspend') {
      systemAsleep = true;
      callAudio.sleep(Date.now());
    } else screenLocked = true;
    cueMicStallInput.baseline();
    if (cueMicStallTimer) console.warn(`[Cue] Mic stall watchdog paused (${why})`);
  };
  const unpause = (why: string) => () => {
    if (why === 'resume') {
      systemAsleep = false;
      callAudio.wake(Date.now());
    } else screenLocked = false;
    rebaselineCueMicStall(why, why === 'resume');
  };
  powerMonitor.on('suspend', pause('suspend'));
  powerMonitor.on('lock-screen', pause('lock-screen'));
  powerMonitor.on('resume', unpause('resume'));
  powerMonitor.on('unlock-screen', unpause('unlock-screen'));
}

/**
 * After a wake or unlock, chunks may have stopped while paused — judge a stall only from here, one
 * full check later. After a sleep, restarts spent before it say nothing about the mic now, so it is a
 * fresh episode. A lock doesn't stop the mic, so it keeps the budget: otherwise every lock/unlock on
 * a dead mic would buy 3 more restarts and another pair of Sentry events. A restart already in
 * flight owns its episode, so a wake during it leaves the budget alone.
 */
function rebaselineCueMicStall(why: string, afterSleep: boolean): void {
  if (!cueMicStallTimer) return;
  cueMicStallLastUserChunks = cueCaptureStats.userChunks;
  cueMicStallGraceUntilMs = Date.now() + CUE_MIC_STALL_CHECK_MS;
  if (afterSleep && !cueMicStallRecovering) resetCueMicStallEpisode();
  console.warn(`[Cue] Mic stall watchdog resumed (${why}); next stall check after grace`);
}

function isCueMicStallPaused(): boolean {
  if (!systemAsleep && !screenLocked) return false;
  // Nobody types in a dark wake. New input means we're awake and missed the resume/unlock event.
  if (cueMicStallInput.sawNewInput()) {
    const wasAsleep = systemAsleep;
    systemAsleep = false;
    screenLocked = false;
    callAudio.wake(Date.now());
    rebaselineCueMicStall('user_active', wasAsleep);
    return true; // the grace period starts now
  }
  return true;
}

/** Restart budget spent and the mic is still silent: stop trying, report, tell the user. Once per episode. */
async function giveUpCueMicStall(sessionId: string): Promise<void> {
  cueMicStallGaveUp = true;
  cueMicStallBannerShown = true;
  const lastChunkAtMs = cueCaptureStats.userLastChunkAtMs;
  const diagnostics = await collectMicDiagnostics(provider, {
    origin: 'watchdog',
    sessionId,
    msSinceLastUserChunk: lastChunkAtMs > 0 ? Date.now() - lastChunkAtMs : null,
  });
  const timing = diagnostics.extra.mic_timing as { secondsSinceResume: number | null } | undefined;
  console.error(`[Cue] Mic stall watchdog gave up after ${cueMicStallRestarts} restart(s): ${diagnostics.summary}`, { sessionId });
  Sentry.captureMessage('[Cue] Mic stall watchdog gave up — user audio lost', {
    level: 'error',
    tags: {
      mic_stall_restarts: String(cueMicStallRestarts),
      mic_seconds_since_resume: String(timing?.secondsSinceResume ?? 'never'),
      ...diagnostics.tags,
    },
    extra: {
      ...diagnostics.extra,
      mic_stall_episode_ms: cueMicStallEpisodeStartedAtMs > 0 ? Date.now() - cueMicStallEpisodeStartedAtMs : null,
    },
  });
  try {
    if (global.coachWindow && !global.coachWindow.isDestroyed()) {
      global.coachWindow.webContents.send('cue-mic-recovery-failed');
    }
  } catch {
    /* ignore */
  }
}

/**
 * Continuous check, distinct from the one-shot low-audio/warmup checks above: if userChunks
 * stops advancing for ~CUE_MIC_STALL_CHECK_MS while a session is active, restart the mic. A stall
 * episode gets CUE_MIC_STALL_MAX_RESTARTS native starts in total, on the shared backoff; then the
 * watchdog reports once, shows the Reset banner and goes quiet until audio returns or the Mac wakes
 * from a sleep, which starts a fresh episode. Paused while the Mac sleeps or the screen is locked. This is a JS-side safety net on top of the native backoff
 * recovery (SaysoScheduleMicRouteRecoveryRetry in audio_device_manager.mm), not the primary path.
 */
function startCueMicStallWatchdog(streamer: any, streamingCallback: (buffer: Buffer, format: unknown) => void) {
  clearCueMicStallWatchdog();
  // Starting a session proves the machine is awake and unlocked. A pause left over from a missed
  // resume/unlock event must not carry into it: the strict input check might never lift it.
  systemAsleep = false;
  screenLocked = false;
  cueMicStallLastUserChunks = cueCaptureStats.userChunks;

  cueMicStallTimer = setInterval(async () => {
    if (!isCurrentCue(streamer)) {
      clearCueMicStallWatchdog();
      return;
    }
    const { sessionId } = streamer;
    if (cueMicStallRecovering) return;

    const current = cueCaptureStats.userChunks;
    if (current > cueMicStallLastUserChunks) {
      cueMicStallLastUserChunks = current;
      if (cueMicStallRestarts > 0 || cueMicStallBannerShown) {
        console.warn(`[Cue] User audio flowing again after ${cueMicStallRestarts} watchdog restart(s)`, { sessionId });
        // Clears the banner only when it's still the mic-recovery one (see CoachWindowMain).
        if (cueMicStallBannerShown && global.coachWindow && !global.coachWindow.isDestroyed()) {
          global.coachWindow.webContents.send('cue-mic-recovery-succeeded');
        }
      }
      resetCueMicStallEpisode();
      cueMicStallBannerShown = false;
      return;
    }

    if (isCueMicStallPaused() || Date.now() < cueMicStallGraceUntilMs) {
      cueMicStallLastUserChunks = current;
      return;
    }
    if (cueMicStallGaveUp) return;

    // SAYSO-353: native's own backoff recovery may already be mid-retry for this exact stall —
    // its cumulative backoff can reach several seconds by the time this 8s check fires. Stepping
    // in here would interrupt an in-flight native attempt (which knows about Bluetooth-aware
    // widened timing this JS-triggered restart doesn't) with a generic cold restart. Skip this
    // tick and let native keep trying; we'll check again next interval.
    if (provider && typeof provider.isMicRouteRecovering === 'function') {
      try {
        if (await provider.isMicRouteRecovering()) {
          console.warn('[Cue] User audio stalled but native recovery already in flight — deferring', { sessionId });
          return;
        }
      } catch {
        /* treat as not-recovering and fall through to the JS-side restart below */
      }
    }

    cueMicStallRecovering = true;
    try {
      // A restart that "succeeded" but still delivers nothing has spent its budget too (Nate 09-16).
      if (cueMicStallRestarts >= CUE_MIC_STALL_MAX_RESTARTS) {
        await giveUpCueMicStall(sessionId);
        return;
      }

      if (cueMicStallRestarts === 0) {
        // One AE event per episode, not one per tick. SAYSO-431: snapshot BEFORE the stop/start
        // below — afterwards it would describe our own restart.
        cueMicStallEpisodeStartedAtMs = Date.now();
        const lastChunkAtMs = cueCaptureStats.userLastChunkAtMs;
        const diagnostics = await collectMicDiagnostics(provider, {
          origin: 'watchdog',
          sessionId,
          msSinceLastUserChunk: lastChunkAtMs > 0 ? Date.now() - lastChunkAtMs : null,
        });
        // The snapshot can take up to its timeout; a Stop (or a new session) in that window owns the mic now.
        if (!isCurrentCue(streamer)) return;
        console.warn('[Cue] User audio stalled — no new chunks in', CUE_MIC_STALL_CHECK_MS, 'ms, restarting mic', {
          sessionId,
          diagnostics: diagnostics.summary,
        });
        Sentry.captureMessage('[Cue] User audio stall detected mid-session', {
          level: 'warning',
          tags: diagnostics.tags,
          extra: diagnostics.extra,
        });
      } else {
        console.warn(`[Cue] User audio still stalled after ${cueMicStallRestarts} restart(s) — restarting again`, { sessionId });
      }

      await getRecorder().stopUserStreaming();
      if (!isCurrentCue(streamer)) return;
      const result = await startCueUserMic(
        streamer,
        streamingCallback,
        'watchdog',
        CUE_MIC_STALL_MAX_RESTARTS - cueMicStallRestarts,
      );
      if (result.abandoned) return;
      cueMicStallRestarts += result.attempts;
      if (!result.ok && cueMicStallRestarts >= CUE_MIC_STALL_MAX_RESTARTS) {
        await giveUpCueMicStall(sessionId);
      }
    } catch (error) {
      console.error('[Cue] Error restarting user streaming after stall:', error);
      Sentry.captureException(error);
    } finally {
      // Only touch the module-level guard if we're still looking at the same session — a stale
      // tick from a session that ended (and was replaced by a fresh watchdog for a new session)
      // must not clobber that new watchdog's state (SAYSO-353 review finding).
      if (isCurrentCue(streamer)) {
        cueMicStallLastUserChunks = cueCaptureStats.userChunks;
        cueMicStallRecovering = false;
      }
    }
  }, CUE_MIC_STALL_CHECK_MS);
}

// ─── Mic-delivery watchdog ────────────────────────────────────────────────────

async function waitForCueUserChunks(streamer: any, maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (cueCaptureStats.userChunks > 0) return true;
    if (!isCurrentCue(streamer)) return false;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return cueCaptureStats.userChunks > 0;
}

/** If Node never receives mic buffers after native start, stop/start mic once (belt-and-suspenders). */
async function ensureCueUserMicDeliversJsChunks(
  streamer: any,
  streamingCallback: (buffer: Buffer, format: unknown) => void,
  startTimer: CueStartTimer,
): Promise<void> {
  if (await waitForCueUserChunks(streamer, CUE_MIC_JS_WARMUP_MS)) return;
  if (!isCurrentCue(streamer)) return;
  console.warn('[Cue] No user chunks on JS side after native mic start — restarting user streaming once', {
    sessionId: streamer.sessionId,
  });
  await getRecorder().stopUserStreaming();
  if (!isCurrentCue(streamer)) return;
  // One attempt, but through the shared starter so it keeps the 1s gap after the start just made.
  const result = await startCueUserMic(streamer, streamingCallback, 'delivery_check', 1);
  startTimer.micAttempted(result.attempts);
  if (!result.ok) throw cueMicStartError(result);
  await waitForCueUserChunks(streamer, CUE_MIC_JS_RESTART_WAIT_MS);
}

// ─── Teardown / cleanup ───────────────────────────────────────────────────────

/** Takes the Cue off the module state in one step, so nothing still running for it can go on and a
 *  new start can't be torn down by mistake. Pass the result to teardownCueStreamsAndNative. */
function releaseCue(): { streamer: any; start: CueStart | null } {
  const released = { streamer: cueAudioStreamer, start: cueStart };
  cueAudioStreamer = null;
  cueStart = null;
  return released;
}

async function stopNativeCapture(): Promise<void> {
  await getRecorder().stopUserStreaming();
  if (provider) {
    await provider.stopSystemAudioCapture();
    provider.setStreamingCallback(null);
  }
}

/** The last teardown asked for. They run one at a time, and a new start waits for it: there is one
 *  mic and one system capture, so a late native stop would cut the new Cue's. */
let cueTeardown: Promise<void> = Promise.resolve();

/**
 * Stop Cue mic + SCK + websocket streamer (shared by stop-cue, a failed start and the guard before
 * a new one). Does not touch cueStopInFlight mutex.
 */
function teardownCueStreamsAndNative({ streamer, start }: ReturnType<typeof releaseCue>): Promise<void> {
  if (start) reportCueStart(start, 'cancelled');
  stopCueVoiceLevels();
  const teardown = cueTeardown.then(async () => {
    clearCueLowAudioTimer();
    clearCueMicStallWatchdog();
    // Reports its own errors; the native stops below must run either way.
    await streamer?.stop(false).catch(() => {});
    await stopNativeCapture();
    if (start) {
      // A mic or tap that was still starting can come up after those stops, and would stay on.
      await start.capture.catch(() => {});
      await stopNativeCapture();
    }
  });
  cueTeardown = teardown.catch(() => {});
  return teardown;
}

/** Ends a start that didn't work: stops the capture and throws away the audio. */
async function endCueStart(start: CueStart, result: 'failed' | 'cancelled', errorCode: string | null): Promise<void> {
  reportCueStart(start, result, errorCode);
  try {
    await teardownCueStreamsAndNative(releaseCue());
  } catch (error) {
    console.error('[Cue] Error tearing down after failed start:', error);
  }
  scheduleAecCallSummary();
}

/**
 * Cleanup all audio capture resources (screen capture, microphone, streams).
 * Called when the coach window closes or the app quits to release permissions.
 */
export async function cleanupAllAudioCapture(): Promise<void> {
  if (isDev) {
    console.log('[Cleanup] Starting audio capture cleanup...');
  }

  try {
    // Queued before waiting for a stop in flight, so a new start can't slip in between.
    await teardownCueStreamsAndNative(releaseCue());
    if (cueStopInFlight) {
      await cueStopInFlight;
    }

    if (isDev) {
      console.log('[Cleanup] All audio capture cleaned up');
    }
  } catch (error) {
    console.error('[Cleanup] Error during audio cleanup:', error);
    Sentry.captureException(error);
  } finally {
    scheduleAecCallSummary();
  }
}

// ─── IPC registration ─────────────────────────────────────────────────────────

// IPC classification: record-cue / start-cue / stop-cue are PLATFORM-DISPATCHED. All native
// audio capture goes through the active IAudioProvider (mac = ScreenCaptureKit +
// AVAudioEngine; win32 = the WASAPI native module). See docs/IPC_CONTRACT.md.

/**
 * Stop the Cue capture stack behind the cueStopInFlight mutex, so overlapping
 * callers — the stop-cue IPC and the pre-logout persist in main — await the same
 * teardown instead of racing two native stops. Idempotent: dedupes via
 * cueStopInFlight and clears the streamer, so a second call returns immediately.
 */
export async function stopCue(): Promise<{ success: boolean; error?: string; deduped?: boolean }> {
  if (cueStopInFlight) {
    const result = await cueStopInFlight;
    // Unless a new start came in behind that stop: then this one is for it.
    if (!cueAudioStreamer) return { ...result, deduped: true };
  }

  const released = releaseCue();
  const stopWork = (async (): Promise<{ success: boolean; error?: string }> => {
    const stopAtMs = Date.now();
    callAudio.stop(stopAtMs);
    const statsAtStop = { ...cueCaptureStats };
    const silenceAtStop = { ...cueMicSilence };
    const sessionIdAtStop: string | null = released.streamer?.sessionId ?? null;
    const sessionAtStop = summarizeCueLevelStats(statsAtStop, stopAtMs);
    if (isNoSpeechSession(statsAtStop, silenceAtStop)) {
      // Awaited so the snapshot lands before teardown: native stop clears the opened endpoint id
      // first, which a parallel snapshot reported as mic_route=not_open. Qualifying sessions are
      // rare and the snapshot is time-boxed to 500ms; reportCueSilentSession never throws.
      const diagnostics = collectMicDiagnostics(provider, { origin: 'session_teardown', sessionId: sessionIdAtStop });
      await reportCueSilentSession(diagnostics, sessionIdAtStop, sessionAtStop, silenceAtStop);
    }
    try {
      await teardownCueStreamsAndNative(released);
      notifyOnboarding('onboarding:session-stopped');
      console.log(
        `[Cue] Session teardown complete — capture stats: userChunks=${statsAtStop.userChunks} prospectChunks=${statsAtStop.prospectChunks} userBytes=${statsAtStop.userBytes} prospectBytes=${statsAtStop.prospectBytes} ${formatCueLevelStats(sessionAtStop)}`
      );
      cueCaptureStats = emptyCueCaptureStats();
      return { success: true };
    } catch (error: any) {
      console.error('[MAIN] Error stopping Cue:', error);
      Sentry.captureException(error);
      cueCaptureStats = emptyCueCaptureStats();
      return { success: false, error: error.message };
    } finally {
      if (statsAtStop.sessionStartedAtMs > 0) cuePreviousTeardownAtMs = Date.now();
      // After teardown, failed or not: the call is over for echo cancellation either way.
      scheduleAecCallSummary();
      cueStopInFlight = null;
    }
  })();

  cueStopInFlight = stopWork;
  return stopWork;
}

/**
 * One line per start, whatever its result (SAYSO-789). Sentry gets an event only for a start that
 * worked but was slow: a failed one is already reported as an error, and the breadcrumb puts these
 * numbers on that event.
 */
function reportCueStart(start: CueStart, result: CueStartResult, errorCode: string | null = null): void {
  if (start.reported) return;
  start.reported = true;
  try {
    const { sessionId, heldAtStartMs } = start.streamer;
    const summary = start.timer.finish(result, errorCode, heldAtStartMs);
    console.log(`[Cue] Start timing — session=${sessionId ?? 'none'} ${formatCueStart(summary)}`);
    const numbers = cueStartNumbers(summary);
    Sentry.addBreadcrumb({
      category: 'cue',
      message: `start ${summary.result}${summary.stoppedAt ? ` at ${summary.stoppedAt}` : ''}`,
      data: { ...numbers, kind: summary.kind, error: summary.error },
    });
    if (summary.slow.length === 0) return;
    Sentry.captureMessage('[Cue] Slow start', {
      level: 'warning',
      tags: {
        cue_start_kind: summary.kind,
        cue_start_limit: summary.slow.join('+'),
        cue_start_slowest_step: summary.slowestStep,
        mic_start_attempts: String(summary.micAttempts),
      },
      contexts: { cue_start: numbers },
      extra: { sessionId },
    });
  } catch (error) {
    console.error('[Cue] Failed to report the start timing:', error);
  }
}

/** Register the record-cue / start-cue / stop-cue IPC handlers. Call once during app init. */
export function registerCueIpc(deps: CueIpcDeps): void {
  const { checkOSPermissionsGranted, createSplashWindow, sendToOnboardingWindow } = deps;
  notifyOnboarding = sendToOnboardingWindow;
  saveCallAudioStats = deps.saveCallAudioStats;

  /** Starts the mic and the call's audio into this start's streamer, which holds it until connected. */
  async function captureCueAudio({ streamer, timer }: CueStart): Promise<void> {
    const throwIfCancelled = () => {
      if (!isCurrentCue(streamer)) throw expectedCueStartError('cue_start_cancelled');
    };

    if (!provider) {
      throw new Error('Native audio module not loaded. Please wait for app initialization.');
    }
    if (typeof provider.startProspectStreaming !== 'function') {
      throw new Error('startProspectStreaming method not available. Native module may need to be rebuilt.');
    }

    applySystemAudioBackendOverride();
    applyEchoCancellationSetting();

    const permsCheck = await checkOSPermissionsGranted();
    throwIfCancelled();
    if (!permsCheck.granted) {
      console.warn('[Cue] OS permissions not granted — mic:', permsCheck.mic, 'screen:', permsCheck.screen);
      // Surface the splash window; PostAuthRedirect sees permissions are incomplete and routes to /permissions.
      createSplashWindow();
      throw expectedCueStartError('permissions_denied');
    }
    // S-3: Read once here and carried to the prospect start below, so a grant mid-start can't
    // flip it halfway.
    const forceScreenCaptureKitThisSession = !!permsCheck.systemAudioFallback;
    if (forceScreenCaptureKitThisSession) {
      console.log(`[Cue] backend_fallback reason=audio_${permsCheck.systemAudio} — ScreenCaptureKit for this session`);
      Sentry.addBreadcrumb({
        category: 'cue',
        message: 'system audio backend fallback to ScreenCaptureKit',
        data: { systemAudio: permsCheck.systemAudio },
      });
    }

    // Both are the previous Cue's: this one's own teardown waits for this function, so it must never
    // wait for that one. Being current when it reads them is what guarantees it.
    if (cueStopInFlight) {
      await cueStopInFlight;
      throwIfCancelled();
    }
    await cueTeardown;
    throwIfCancelled();

    let systemCaptureActive = false;
    let micCaptureActive = false;
    try {
      if (typeof provider.isSystemAudioCaptureActive === 'function') {
        systemCaptureActive = !!(await provider.isSystemAudioCaptureActive());
      }
      if (typeof provider.isMicrophoneCaptureActive === 'function') {
        micCaptureActive = !!(await provider.isMicrophoneCaptureActive());
      }
    } catch (probeErr) {
      console.warn('[Cue] Could not probe native capture state:', probeErr);
    }

    if (systemCaptureActive || micCaptureActive) {
      console.warn('[Cue] Guard: leftover native capture — stopping it before start', { systemCaptureActive, micCaptureActive });
      await stopNativeCapture();
    }
    throwIfCancelled();

    cueCaptureStats = emptyCueCaptureStats();
    cueCaptureStats.sessionStartedAtMs = Date.now();
    cueMicSilence = emptyCueMicSilence();
    micRecoveryFailedReportedThisSession = false;
    startCueVoiceLevels();
    startAecCall();

    // Set up audio capture callbacks (streaming only - no file saving)
    const cueUserStreamingCallback = (buffer: Buffer, format: unknown) => {
      if (!isCurrentCue(streamer)) return;
      if (cueCaptureStats.userChunks === 0) {
        timer.recording('user');
        cueCaptureStats.firstUserBufferAtMs = Date.now();
        const f = format as AudioFormat;
        console.log(`[Cue] First mic buffer: ${f?.sampleRate}Hz/${f?.channels}ch/${f?.bitDepth}bit${f?.isFloat ? ' float' : ''}`);
      }
      cueCaptureStats.userChunks += 1;
      cueCaptureStats.userBytes += buffer?.length ?? 0;
      cueCaptureStats.userLastChunkAtMs = Date.now();
      trackCueUserLevel(streamer.sessionId, buffer, format as AudioFormat);
      callAudio.onMicChunk(chunkDurationMs(buffer, format as AudioFormat), Date.now());
      streamer.addUserAudio(buffer, format);
    };
    // SAYSO-383: retry a cold-start failure instead of surfacing it on the first native refusal.
    // Happy path (first attempt works) adds no delay.
    const micStart = await startCueUserMic(streamer, cueUserStreamingCallback, 'user', MIC_START_MAX_ATTEMPTS);
    timer.micAttempted(micStart.attempts);
    if (!micStart.ok) throw cueMicStartError(micStart);
    throwIfCancelled();
    callAudio.micOpened(Date.now());
    await ensureCueUserMicDeliversJsChunks(streamer, cueUserStreamingCallback, timer);
    throwIfCancelled();

    await provider.startProspectStreaming({
      forceScreenCaptureKit: forceScreenCaptureKitThisSession,
      streamingCallback: (buffer: Buffer, format: AudioFormat) => {
        if (!isCurrentCue(streamer)) return;
        cueCaptureStats.prospectChunks += 1;
        cueCaptureStats.prospectBytes += buffer?.length ?? 0;
        if (cueCaptureStats.prospectChunks === 1) {
          console.log(`[Cue] First prospect buffer: ${format?.sampleRate}Hz/${format?.channels}ch/${format?.bitDepth}bit`);
        }
        trackCueProspectLevel(buffer, format);
        callAudio.onSystemChunk(chunkDurationMs(buffer, format));
        streamer.addProspectAudio(buffer, format);
      }
    });
    throwIfCancelled();
    timer.recording('prospect');

    scheduleCueLowAudioCheck(streamer);
    startCueMicStallWatchdog(streamer, cueUserStreamingCallback);
  }

  // The press of Start: records right away, while the server creates the session (SAYSO-788).
  // Nothing is sent until start-cue brings that session; a failure here is start-cue's to return.
  ipcMain.handle('record-cue', (event: Electron.IpcMainInvokeEvent, request: CueStartRequestTiming) => {
    unsettledStarts.set(request.startId, event.sender);
    deps.onCueStartPressed();
    const previous = releaseCue();
    if (previous.streamer) {
      console.warn('[Cue] Guard: leftover streamer — running teardown before start');
      teardownCueStreamsAndNative(previous).catch((error) => {
        console.error('[Cue] Error tearing down the leftover Cue:', error);
        Sentry.captureException(error);
      });
    }
    const timer = createCueStartTimer(request);
    const streamer = createCueStreamer(event, timer);
    const start: CueStart = { id: request.startId, streamer, timer, capture: Promise.resolve(), reported: false };
    cueAudioStreamer = streamer;
    cueStart = start;
    start.capture = captureCueAudio(start);
    start.capture.catch(() => timer.captureFailed());
  });

  function createCueStreamer(event: Electron.IpcMainInvokeEvent, startTimer: CueStartTimer): any {
    // Create AudioStreamer for 2 audio websockets (user + prospect)
    const AudioStreamer = getAudioStreamerCtor();
    return new AudioStreamer({
      onUserConnected: (attempts: number) => {
        startTimer.connected('user', attempts);
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('cue-status', { user: 'connected' });
          }
        } catch (error) {
          console.error('[Cue] Error sending user connected status:', error);
        }
      },
      onProspectConnected: (attempts: number) => {
        startTimer.connected('prospect', attempts);
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('cue-status', { prospect: 'connected' });
          }
        } catch (error) {
          console.error('[Cue] Error sending prospect connected status:', error);
        }
      },
      onError: (stream: string, error: Error) => {
        console.error(`[Cue] ${stream} stream error:`, error);
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('cue-error', { stream, error: error.message });
          }
        } catch (err) {
          console.error('[Cue] Error sending error status:', err);
        }
      },
      onMessage: (message: any) => {
        try {
          // Forward insight messages to renderer process
          if (message && message.type === 'insight' && message.data) {
            // Forward to coach window if it exists
            if (global.coachWindow && !global.coachWindow.isDestroyed()) {
              global.coachWindow.webContents.send('cue-insight', message.data);
            }
          }

          if (message && message.type === 'smart_capture' && message.data) {
            if (global.coachWindow && !global.coachWindow.isDestroyed()) {
              global.coachWindow.webContents.send('cue-smart-capture', message.data);
            }
          }

          if (message && (message.type === 'auto_stop' || message.type === 'session_expired')) {
            if (global.coachWindow && !global.coachWindow.isDestroyed()) {
              global.coachWindow.webContents.send(
                message.type === 'auto_stop' ? 'cue-auto-stop' : 'cue-session-expired'
              );

              if (process.platform === 'darwin') {
                app.setBadgeCount(app.getBadgeCount() + 1);
                if (app.dock) {
                  app.dock.bounce('critical');
                }
              }
            }
          }
        } catch (error) {
          console.error('[Cue] Error handling message:', error);
        }
      }
    });
  }

  // The session exists: opens both websockets, which then take the audio recorded so far.
  ipcMain.handle('start-cue', async (_event: Electron.IpcMainInvokeEvent, { startId, sessionId, token, sessionCreatedAtMs }: CueConnectRequest): Promise<{ success: boolean; error?: string; sessionId?: string }> => {
    const start = cueStart;
    // Stopped, or replaced by a newer start, while the server created the session.
    if (start?.id !== startId) return { success: false, error: 'cue_start_cancelled' };
    const { streamer, timer, capture } = start;

    try {
      streamer.sessionId = sessionId;
      timer.sessionCreated(sessionCreatedAtMs);
      if (!token) {
        throw new Error('Token is required');
      }
      // Throws only if recording has already failed: then there is nothing to connect for.
      await Promise.race([capture, Promise.resolve()]);

      timer.connecting();
      await Promise.all([streamer.start(token, sessionId), capture]);
      if (!isCurrentCue(streamer)) throw expectedCueStartError('cue_start_cancelled');

      cueStart = null;
      aecCallSessionId = sessionId;
      reportCueStart(start, 'ok');
      sendToOnboardingWindow('onboarding:session-started');
      return { success: true, sessionId };
    } catch (error: any) {
      // Whoever stopped or replaced it is already tearing it down.
      if (!isCurrentCue(streamer)) return { success: false, error: 'cue_start_cancelled' };
      // Signed out mid-start: the streamer was stopped but is still the current one.
      if (isCueStartCancelled(error)) {
        await endCueStart(start, 'cancelled', null);
        return { success: false, error: 'cue_start_cancelled' };
      }

      console.error('[MAIN] Error starting Cue:', error);
      // Reports the timing before the capture below, so its event carries the breadcrumb.
      const teardown = endCueStart(start, 'failed', cueStartErrorCode(error));
      if (!error?.__cueStreamingReported && !isTransientNetworkError(error)) {
        Sentry.captureException(error);
      }
      await teardown;
      return { success: false, error: error.message };
    }
  });

  // A start that failed in the coach window, before start-cue: no session, or no token. Nothing
  // recorded for it is ever sent.
  ipcMain.handle('cue-start-failed', async (_event, { startId, error }: CueStartFailedReport) => {
    if (cueStart?.id === startId) await endCueStart(cueStart, 'failed', error);
  });

  ipcMain.on('cue-start-settled', (_event, startId: string) => {
    unsettledStarts.delete(startId);
    startSettled.emit('settled');
  });

  // Stop Cue (closes all websockets)
  ipcMain.handle('stop-cue', async (_event: Electron.IpcMainInvokeEvent) => stopCue());
}
