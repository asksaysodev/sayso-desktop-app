export interface AudioCaptureResult {
  success: boolean;
  error?: string;
}

// SAYSO-347: distinct, greppable reasons for a mic start failure — previously collapsed into a
// bare `false`, indistinguishable in Sentry between a wiring bug, a teardown race, and the three
// genuinely different ways the audio engine itself can fail to come up (no input node at all, a
// format/route mismatch on tap install, or the engine's own start call erroring — vs. the engine
// starting cleanly but silently delivering nothing).
export type MicStartFailureReason =
  | 'callback_empty'
  | 'already_active'
  | 'no_input_node'
  | 'tap_install_failed'
  | 'engine_start_failed'
  | 'no_tap_buffers';

export interface MicStartFailure {
  ok: false;
  reason?: MicStartFailureReason;
}

export interface AudioFormat {
  sampleRate: number;
  channels: number;
  bitDepth: number;
  isFloat: boolean;
  /** SAYSO-428 (macOS mic only): dB of AGC gain the native side already applied to this block, 0 when
   *  untouched. Absent on providers/builds that predate it — treat as 0. Consumers judging the mic's
   *  real level must subtract it; the boost would otherwise mask a dead mic. */
  gainDb?: number;
}

export type StreamingCallback = (buffer: Buffer, format: AudioFormat) => void;

/** SAYSO-431: one HAL device as native sees it. `null` fields mean the device doesn't implement that
 *  property or the read failed — never a default value.
 *  SAYSO-459: Windows fills the same shape from MMDevice/WASAPI. It has no numeric device id (`id` is
 *  null, `uid` is the endpoint id string) and no cheap equivalent of `isRunningSomewhere` or
 *  `hogModePid` (both null). `formFactor` and `state` are Windows-only. */
export interface MicDeviceSnapshot {
  id: number | null;
  name: string | null;
  uid: string | null;
  /** built_in / bluetooth / bluetooth_le / usb / virtual / aggregate / continuity_wired / … / other / unknown */
  transport: string;
  nominalSampleRate: number | null;
  inputChannels: number | null;
  isAlive: boolean | null;
  /** Any process (ours included) is doing IO on the device. */
  isRunningSomewhere: boolean | null;
  /** Process holding exclusive access; -1 when nobody does. */
  hogModePid: number | null;
  inputMuted: boolean | null;
  inputVolume: number | null;
  /** Windows only: PKEY_AudioEndpoint_FormFactor (microphone / headset / headphones / …). */
  formFactor?: string | null;
  /** Windows only: IMMDevice::GetState (active / disabled / not_present / unplugged). */
  state?: string | null;
}

/** Returned by getEchoCancellationState (docs/NATIVE_AUDIO_CONTRACT.md). */
export interface EchoCancellationState {
  /** The WebRTC engine is compiled in. Absent in older native builds. */
  built?: boolean;
  /** Switched on (macOS: setEchoCancellation 'auto' / 'on'). */
  enabled: boolean;
  /** Delivering cleaned audio right now; false while the mic passes through (e.g. no call audio). */
  active: boolean;
  /** macOS: why it is or isn't cancelling. Only while the echo pipeline runs. */
  reason?: EchoReason;
  /** Engine's echo delay estimate, ms. */
  delayMs?: number;
  /** Most recent failure since the app started, e.g. "aec_failed reason=process_error code=-11". */
  lastError?: string;
}

/** SAYSO-431: snapshot returned by getMicInputDiagnostics. Tap counters cover the current (or last
 *  failed) engine build; `msSinceLast*` on the tap are process-wide. */
export interface MicInputDiagnostics {
  defaultInput: MicDeviceSnapshot | null;
  /** macOS: AudioDeviceID. Windows: endpoint id string. */
  openedInputId: number | string | null;
  /** Only set when the device our engine opened is no longer the OS default. */
  openedInput: MicDeviceSnapshot | null;
  capturing: boolean;
  routeRecovering: boolean;
  /** We started the engine and have seen neither a teardown nor a configuration-change stop since. */
  engineRunning: boolean;
  engineBuilds: number;
  msSinceEngineBuilt: number | null;
  msSinceDefaultInputChange: number | null;
  msSinceEngineConfigChange: number | null;
  engineConfigChanges: number;
  tap: {
    callbacks: number;
    delivered: number;
    droppedNoHandle: number;
    droppedNoCallback: number;
    droppedEmpty: number;
    droppedLayout: number;
    droppedUnsupported: number;
    msSinceLastCallback: number | null;
    msSinceLastDelivered: number | null;
    lastSampleRate: number | null;
    lastChannels: number | null;
    lastCommonFormat: number | null;
    /** Windows only: packets WASAPI flagged AUDCLNT_BUFFERFLAGS_SILENT (driver says it is zeroing). */
    silentFlagged?: number;
    /** Windows only: chunks dropped by the bounded native delivery queue. */
    droppedOverflow?: number;
  };
}

export type SystemAudioPermissionState = 'granted' | 'denied' | 'not-determined' | 'unknown';

export type SystemAudioBackend = 'core-audio-tap' | 'screencapturekit';

export type EchoCancellationMode = 'off' | 'auto' | 'on';

export interface EchoCancellationSetResult {
  requested: EchoCancellationMode;
  engaged: boolean;
  appliedLive: boolean;
  available: boolean;
}

export type EchoReason = 'active' | 'disabled' | 'headphones' | 'engine_unavailable' | 'no_reference';

export interface EchoCancellationStatus {
  requested: EchoCancellationMode;
  engaged: boolean;
  linked: boolean;
  running?: boolean;
  processing?: boolean;
  reason?: EchoReason;
  setting?: EchoCancellationMode;
  output?: 'unknown' | 'speakers' | 'headphones';
  referenceActive?: boolean;
  engineAvailable?: boolean;
  framesOut?: number;
  framesNoReference?: number;
  refWaitTimeouts?: number;
  resyncs?: number;
  engineResyncs?: number;
  deviceChanges?: number;
  gapsFilled?: number;
  transitions?: number;
  stepsSnapped?: number;
  slips?: number;
  netSlippedSamples?: number;
  driftPpm?: number;
  refErrorSamples?: number;
  offsetMs?: number;
  refBufferedMs?: number;
  erleDb?: number;
  apmDelayMs?: number;
  apmCpuPct?: number;
  micChunksDropped?: number;
  refChunksDropped?: number;
  concurrentPushDropped?: number;
  sinkDelivered: number;
  sinkDropped: number;
}

export interface EchoEngineInfo {
  available: boolean;
  linked: boolean;
  version: string | null;
}

export interface OutputDeviceInfo {
  id: number;
  name: string;
  uid: string;
  transport: string;
  transportRaw: string;
  dataSource: string;
  sampleRate: number;
  kind: 'speakers' | 'headphones' | 'unknown';
}

export interface StampStats {
  buffers: number;
  measured: number;
  estimated: number;
  nonMonotonic: number;
  gaps: number;
  rebases: number;
  sampleRate: number;
  lagMs: number;
  jitterUs: number;
  maxJitterUs: number;
  clockPpm: number | null;
}

export interface CaptureTimestampStats {
  clock: string;
  nowMs: number;
  mic: StampStats;
  system: StampStats;
}

export interface IAudioProvider {
  initialize(): Promise<void>;

  // Permissions — macOS requires explicit grants; other platforms return safe defaults
  checkScreenRecordingGranted(): boolean;
  requestScreenRecordingPermission(): Promise<void>;

  setForceScreenCaptureKit?(force: boolean): boolean;
  getSystemAudioBackend?(): SystemAudioBackend | null;
  // Echo cancellation of the rep's mic. Each platform exports one switch, and audioManager's
  // applyEchoCancellationSetting uses whichever exists. macOS: off / auto (skipped on headphones) / on.
  setEchoCancellation?(mode: EchoCancellationMode): EchoCancellationSetResult | null;
  // Windows (docs/ECHO_CANCELLATION_SWITCH.md): on or off. Returns whether the native module has it.
  setEchoCancellationEnabled?(on: boolean): boolean;
  /** Applies to audio threads started afterwards. Returns whether the native module has it. */
  setAudioPriority?(on: boolean): boolean;
  getEchoCancellationStatus?(): EchoCancellationStatus | null;
  /** Monitoring view of the above: cheap, sync, same shape on both platforms. */
  getEchoCancellationState?(): EchoCancellationState | null;
  getEchoEngineInfo?(): EchoEngineInfo | null;
  getOutputDeviceInfo?(): OutputDeviceInfo | null;
  startOutputDeviceWatcher?(): OutputDeviceInfo | null;
  stopOutputDeviceWatcher?(): boolean;
  getCaptureTimestampStats?(reset?: boolean): CaptureTimestampStats | null;
  getSystemAudioPermissionStatus?(): SystemAudioPermissionState | null;
  requestSystemAudioPermission?(): Promise<SystemAudioPermissionState | null>;

  // System audio capture (ScreenCaptureKit on Mac, WASAPI loopback on Windows).
  // The public entry point is startProspectStreaming (below); the provider owns
  // starting capture internally. These manage teardown and status only.
  stopSystemAudioCapture(): Promise<AudioCaptureResult>;
  isSystemAudioCaptureActive(): Promise<boolean>;

  // Microphone capture. Success resolves plain `true` (unchanged, for backward compatibility with
  // a stale native build); failure resolves { ok: false, reason } — see MicStartFailureReason.
  // Callers must still tolerate a bare `false` on failure (older native builds predate the reason).
  startMicrophoneCapture(options?: { streamingCallback?: StreamingCallback; [key: string]: unknown }): Promise<boolean | MicStartFailure>;
  stopMicrophoneCapture(): Promise<boolean>;
  isMicrophoneCaptureActive(): Promise<boolean>;

  // SAYSO-353: true while native's own backoff recovery loop is retrying a mic route restart.
  // Optional so a stale native build without the method stays contract-compatible — callers
  // should treat its absence as "not recovering" (fail open, don't block on it).
  isMicRouteRecovering?(): Promise<boolean>;

  // SAYSO-431: diagnostics attached to mic stall / start-failure reports. Optional, and resolves null
  // when the native build lacks it or a snapshot is already in flight — callers must never block a
  // restart or a report on it.
  getMicInputDiagnostics?(): Promise<MicInputDiagnostics | null>;

  // Streaming
  setStreamingCallback(callback: StreamingCallback | null): void;
  // forceScreenCaptureKit: macOS only, this start only — the S-3 permission fallback. Ignored on
  // Windows and on macOS < 14.4 (already ScreenCaptureKit).
  startProspectStreaming(options: { streamingCallback: StreamingCallback; forceScreenCaptureKit?: boolean }): Promise<AudioCaptureResult>;

  // Native lifecycle diagnostics (SAYSO-355): short snake_case event strings emitted for
  // capture-lifecycle anomalies (watchdog fired, orphaned stream, late callbacks). Optional so a
  // stale native build without the method stays contract-compatible; events ending in `_failed`
  // should be escalated by the consumer.
  setLifecycleEventCallback?(callback: ((event: string) => void) | null): void;
}
