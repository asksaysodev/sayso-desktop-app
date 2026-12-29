# Native Audio Module — Interface Contract

This is the **frozen interface** the native audio addon (`native_audio.node`)
must implement. macOS implements it today in Objective-C++
(`src/audio_device_manager.mm`, ScreenCaptureKit + AVAudioEngine). The Windows
port implements the same NAN surface in `src/audio_device_manager_win.cpp`
(WASAPI). Both compile to `build/Release/native_audio.node`, loaded by
`native-audio/index.js` on both platforms.

Read alongside [`AUDIO_MODULE_WINDOWS_ASSESSMENT.md`](./AUDIO_MODULE_WINDOWS_ASSESSMENT.md)
(architecture + WASAPI scoping) and [`IPC_CONTRACT.md`](./IPC_CONTRACT.md)
(how `start-cue`/`stop-cue` reach this module).

> **Contract stability:** the JS wrapper `native-audio/index.js` is the
> authority for how these methods are called (arguments, `await`, return
> handling). Implement to match what `index.js` expects — do not change
> `index.js` to fit a new native shape.

---

## The NAN surface (16 methods)

`Init` (`NAN_MODULE_INIT`) must export exactly these. Names are case-sensitive.

| # | Method | Returns | Async? |
|---|---|---|---|
| 1 | `initialize` | `Promise<void>` | yes |
| 2 | `checkScreenRecordingGranted` | `boolean` | no (sync) |
| 3 | `requestScreenRecordingPermission` | `Promise<void>` | yes |
| 4 | `startSystemAudioCapture` | `Promise<boolean>` | yes |
| 5 | `stopSystemAudioCapture` | `Promise<{success, filePath?, actualStartMs?, error?}>` | yes |
| 6 | `isSystemAudioCaptureActive` | `boolean` | no (sync) |
| 7 | `startMicrophoneCapture` | `Promise<boolean \| { ok: false, reason? }>` | native returns sync value; JS awaits |
| 8 | `stopMicrophoneCapture` | `boolean` | JS awaits |
| 9 | `isMicrophoneCaptureActive` | `boolean` | no (sync) |
| 10 | `isMicRouteRecovering` | `boolean` | no (sync) |
| 11 | `setStreamingCallback` | `void` | no (sync) |
| 12 | `setMicrophoneStreamingCallback` | `void` | no (sync) |
| 13 | `setLifecycleEventCallback` | `void` | no (sync) |
| 14 | `getMicInputDiagnostics` | `Promise<MicInputDiagnostics \| null>` | yes — **optional** (SAYSO-431; Windows SAYSO-459) |
| 15 | `getSystemAudioBackend` | `'core-audio-tap' \| 'screencapturekit'` | no (sync) — **optional, macOS** (SAYSO-513) |
| 16 | `setForceScreenCaptureKit` | `boolean` | no (sync) — **optional, macOS**. Global override (the `force_sck_audio` company feature) |
| 17 | `getSystemAudioPermissionStatus` | `'granted' \| 'denied' \| 'not-determined' \| 'unknown'` | no (sync) — **optional, macOS**. Never prompts |
| 18 | `requestSystemAudioPermission` | `Promise<same union>` | yes — **optional, macOS**. Prompts only when `not-determined` |
| 19 | `getEchoCancellationState` | `{ built, enabled, active, reason?, delayMs?, lastError? }` | no (sync) — **optional** (echo cancellation, both platforms; `reason` macOS only) |
| 20 | `setEchoCancellationEnabled` | `void` | no (sync) — **optional, Windows**. Echo cancellation on/off |
| 21 | `setEchoCancellation` | `{ requested, engaged, appliedLive, available }` | no (sync) — **optional, macOS**. `'off' \| 'auto' \| 'on'`; `auto` skips it on headphones |

Rows 20–21 are the same switch per platform. `audioManager.applyEchoCancellationSetting()` calls
whichever exists at each Cue start. One switch per environment: `echo_cancellation_on` in the
packaged package.json (`build.staging.js` extraMetadata: on; production `build.extraMetadata`:
on since 1.4.1), overridden by the `ECHO_CANCELLATION_ON=1|0` env var (dev runs).
On means macOS `auto` (skipped on headphones) and Windows on.

Rows 15–18 are feature-checked by `index.js` (it returns `null` / `false` when a
method is missing), so Windows doesn't export them. On macOS 14.4+ system audio
comes from a Core Audio process tap instead of ScreenCaptureKit. Things a
native implementer must keep:
- `startSystemAudioCapture` takes `forceScreenCaptureKit: true` to use
  ScreenCaptureKit **for that start only** (the S-3 permission fallback in
  `docs/MACOS_AUDIO_CAPTURE_PERMISSIONS.md`). It must not change
  `getSystemAudioBackend()`.
- A tap start rejects `tap_permission_denied` / `tap_permission_not_determined`
  when the status is known missing. It never starts "healthy but silent", and it
  never brings up the macOS prompt during a call.
- Tap audio goes through the same `g_sckAudioPipe` as ScreenCaptureKit, and
  only the **tap's** input buffers are posted. The aggregate device also
  exposes the output device's own mic (headsets, AirPods) ahead of the tap.
  The IO block takes the **last** N buffers of what it receives (N = 1 when
  interleaved, else one per channel) and checks each one's channel count.
  Never find the layout by reading the aggregate's
  `kAudioDevicePropertyStreamConfiguration` before `AudioDeviceStart`: that read
  left the IOProc never called, so audio stalled every few seconds
  (2026-11-17).
- A stalled tap is rebuilt, but with backoff. Each rebuild disturbs the output
  device, and a tight loop cut playback for every app on the Mac. There is no
  backend to fall back to, because 14.4+ users have no Screen Recording grant.

Tap lifecycle events (through `setLifecycleEventCallback`; any `_failed` event
escalates to Sentry in `audioManager.ts`):

| Event | Meaning |
|---|---|
| `tap_started` / `tap_teardown_complete` | pipeline up / down |
| `tap_io_stalled reason=no_first_io\|io_stalled\|layout_rejected … never_ran= streak= io_calls= handled=` | no IO callback 1.5 s after a build (first try of a streak only), or none for 4 s. `layout_rejected`: callbacks arrive but their buffer shape is refused |
| `tap_recovery_started` / `tap_recovery_succeeded reason=…` | rebuild (`output_device_changed`, `wake`, `no_first_io`, `io_stalled`, `auto_retry`) |
| `tap_stall_backoff streak= next_retry_ms= parked=` | streak past 2: the next rebuild waits 5, 10, 20, 40, then 60 s. 10 s of healthy IO resets the streak. `parked=1` (SAYSO-697): the stalled pipeline never ran, so it is torn down for the wait and the rebuild shows up as `auto_retry`; a started pipeline with no IO holds the output device and mutes other apps. A pipeline that never ran is also judged at 4 s regardless of the wait. `parked=0`: it ran, is rebuilt at once, and the wait spaces out the next rebuild |
| `tap_stall_recovery_failed streak= output_device=` | first time a session's streak passes 2. Sentry, once per session |
| `tap_skipping_device_input buffers=` | the output device's own mic buffers were skipped (once per pipeline) |
| `tap_input_layout_failed …` | buffer shape didn't match the tap format, so nothing is posted. Sentry, once per session. Those callbacks don't count as IO, so the stall watchdog rebuilds (with the usual backoff) |
| `tap_sleep_teardown` | system sleep. Rebuilt 1.5 s after wake |
| `audio_pipe_closed pipe= delivered= overflow_dropped= undelivered_at_close=` | per-session pipe counters (system and mic) |

> The macOS `.mm` also still exports the dead trio `listOutputDevices`,
> `createMultiOutputDevice`, `deleteMultiOutputDevice` — **do not implement
> these on Windows.** They have zero JS callers (removed in SAYSO-327) and are
> not part of this contract; the `.mm` copies are legacy and left untouched only
> to avoid a native rebuild.

`startSystemAudioCapture` is **internal** — the public system-audio entry point
is `startProspectStreaming` in the JS wrapper, which calls it with
`{ streamingOnly: true }`. Windows must still export the native method; JS drives
it.

---

## Method contracts

### `initialize()`
Idempotent one-time setup (allocate engines, register device listeners). JS
guards with its own `isInitialized` flag and `await`s this before every capture
call. **Throw** (reject) if the audio subsystem can't be brought up — the caller
treats a throw as fatal for that Cue session.

### `checkScreenRecordingGranted()` → `boolean`
Non-prompting status read. On macOS this is `CGPreflightScreenCaptureAccess`
(never shows a dialog). **Windows:** there is no OS screen-recording gate for
loopback capture — return `true`. Must not block, prompt, or require
`initialize()`.

### `requestScreenRecordingPermission()`
Triggers the OS permission prompt / opens the relevant settings pane. macOS uses
`CGRequestScreenCaptureAccess` (required for ScreenCaptureKit). **Windows:**
no-op (resolve). If a future WASAPI path needs a mic/loopback consent, surface it
here.

### `startSystemAudioCapture(options)` → `Promise<boolean>`
Starts loopback capture of **system output** ("what the prospect says", i.e. the
far-end call audio). `options.streamingOnly` is always `true` from JS.

- Resolves `true` once capture is genuinely running and audio output is attached.
- **Reject** if capture can't start. macOS additionally rejects if a start/stop
  is already in flight ("already active", "start already in progress", "stop
  still in progress") — mirror this guard so overlapping `start-cue` calls can't
  corrupt state.
- **Self-exclusion — NOT required on Windows.** Sayso emits no audio of its own
  (coaching is visual/text only), so there is nothing for a loopback capture to
  exclude. macOS sets `excludesCurrentProcessAudio = YES` as a defensive default
  — a no-op today given no Sayso audio. Windows should use **plain
  render-endpoint loopback** and does **not** need the per-process exclusion API
  (`ActivateAudioInterfaceAsync` + `PROCESS_LOOPBACK`). Revisit only if Sayso
  ever starts emitting audio.
- Delivers audio via the streaming callback (see **Buffer format** + **Callback
  threading** below).

### `stopSystemAudioCapture()` → `Promise<{ success, filePath?, actualStartMs?, error? }>`
Stops system capture and resolves **after** native teardown fully completes, so
the next `startSystemAudioCapture` is safe to call immediately.

- `success: true` on clean stop; `success: false` + `error` string otherwise.
- `filePath` / `actualStartMs`: **always `null`** — legacy disk-recording fields
  from the removed file-save path (SAYSO-327 made Cue streaming-only). Kept in
  the shape only for wire-compatibility; Windows should return
  `{ success: true }` (or `{ success: false, error }`) and may omit them.
- Calling stop while idle must resolve safely (`success: false`, not throw) —
  see the macOS idle-stop branch.

### `isSystemAudioCaptureActive()` → `boolean`
Sync liveness flag for the system-audio path. **Includes a start still settling**
(SAYSO-355): callers use this probe to decide whether teardown is needed before a
fresh start, and a pending start needs teardown. `stopSystemAudioCapture()` must
be able to cancel such a pending start (reject its promise with
`sck_start_canceled_by_stop…`), never report idle around it.

### `startMicrophoneCapture(options)` → `boolean | { ok: false, reason? }`
Starts capture of the **agent's microphone** ("what the user says"). macOS uses
`AVAudioEngine` with an input-node tap (4096-frame buffer, nil/auto format).
Returns `true` when the tap is delivering buffers.

**SAYSO-347:** on failure, returns `{ ok: false, reason }` instead of a bare
`false`. `reason` is one of:

| `reason` | Cause |
|---|---|
| `callback_empty` | mic streaming callback never set — a wiring bug |
| `already_active` | `g_isMicCapturing` already `true` — a teardown/lifecycle race |
| `no_input_node` | `AVAudioEngine.inputNode` came back nil — no audio hardware reachable |
| `tap_install_failed` | `installTapOnBus` threw (format/route mismatch, e.g. right after SCK) |
| `engine_start_failed` | `AVAudioEngine.startAndReturnError` failed — carries a real `NSError`, logged with its code |
| `no_tap_buffers` | engine started cleanly but delivered no buffers within the cold-start window — an audio-route problem, e.g. Bluetooth/AirPods |

Each of these needs a different fix — `engine_start_failed` in particular means
the OS refused to open the device, which is a materially different situation
from `no_tap_buffers` (device accepted, but silent). Collapsing them made the
mic-start path undiagnosable from Sentry; collapsing the last four into a
single `no_tap_buffers` (an earlier version of this fix did exactly that, one
level down) would have reproduced the same bug it was fixing. JS callers must
still tolerate a bare `false` (a native build predating this change) — check
`result !== true` rather than assuming the object shape.

Mic chunks are delivered through the **microphone** callback
(`setMicrophoneStreamingCallback`), a separate channel from the system-audio
callback — the two capture paths stream independently.

### `stopMicrophoneCapture()` → `boolean`
Stops the mic tap/engine. Must NOT tear down the system-audio path (they stop
independently; the user mic often stops before the prospect stream). Returns
`true` on clean stop.

### `isMicrophoneCaptureActive()` → `boolean`
Sync liveness flag for the mic path.

### `isMicRouteRecovering()` → `boolean` (SAYSO-353)
Sync flag: true while the native backoff recovery loop is actively retrying
after a failed mic route restart (device change mid-session). Distinct from
`isMicrophoneCaptureActive`, which stays `true` throughout a recovery episode
— capture is still logically intended, just not currently producing data.
Intended consumer: JS-side recovery watchdogs, so they can skip intervening
while native recovery is already in flight rather than racing it. JS callers
must tolerate the method being absent (older native builds).

### `getMicInputDiagnostics()` → `Promise<MicInputDiagnostics | null>` (SAYSO-431)
Point-in-time snapshot attached to mic stall and mic-start-failure reports: the
OS default input (name, UID, transport, sample rate, input channels, alive,
running-somewhere, hog-mode pid, mute, volume), the device the engine opened if
it is no longer the default, engine/route state, time since the last
default-input change and engine configuration change, and tap counters for the
current engine build (buffers received vs. delivered, drops by reason). Shape:
`MicInputDiagnostics` in `electron/audio/IAudioProvider.ts`.

- **Optional.** `index.js` resolves `null` when the method is absent (older
  native builds). Consumers treat `null` as "no diagnostics".
- **Async and non-blocking.** HAL reads are IPC to `coreaudiod`, the daemon most
  likely to be misbehaving when this is called, so they must not run on the JS
  thread. At most one snapshot may be in flight; a concurrent call resolves
  `null` immediately rather than queueing more blocked work.
- **Never rejects**, never touches engine state, and never reads the engine
  object off its owning queue — only atomics and HAL properties.
- Consumers must time-box it (`electron/audio/micDiagnostics.ts` uses 500ms) and
  must never delay a restart or a report on it indefinitely.
- **Callers:** mic start failures and the stall watchdog (SAYSO-431), and the
  silence alert, silence recovery and no-speech teardown events
  (SAYSO-459). Never per buffer.

**Windows (SAYSO-459).** Same shape, filled from MMDevice/WASAPI. The JS thread
only creates the promise. All COM reads run on a thread-pool timer thread that
joins the MTA for the call, and the result returns through `uv_async`. The
opened endpoint id is read from `PathState::diagOpenedEndpointId` under its own
`diagLock`, never `engineLock`, so a snapshot doesn't wait behind a route
restart.

| Field | Windows source |
|---|---|
| `name` | `PKEY_Device_FriendlyName` |
| `uid` | `IMMDevice::GetId` (endpoint id string) |
| `transport` | `PKEY_Device_EnumeratorName`, lower-cased; `bth*` → `bluetooth` |
| `inputMuted` / `inputVolume` | `IAudioEndpointVolume::GetMute` / `GetMasterVolumeLevelScalar` |
| `nominalSampleRate` / `inputChannels` | `IAudioClient::GetMixFormat` on a fresh, never-initialized client |
| `isAlive` | `IMMDevice::GetState == DEVICE_STATE_ACTIVE` |
| `formFactor` *(Windows only)* | `PKEY_AudioEndpoint_FormFactor` |
| `state` *(Windows only)* | `IMMDevice::GetState` as a name |
| `openedInputId` | the opened endpoint id **string** (a number on macOS) |
| `engineRunning` | same as `capturing` (no engine/capture split) |
| `tap.callbacks` / `tap.delivered` | packets pushed by the capture thread / chunks passed to the JS callback, since the last `startMicrophoneCapture` |
| `tap.silentFlagged` *(Windows only)* | packets WASAPI flagged `AUDCLNT_BUFFERFLAGS_SILENT` |
| `tap.droppedOverflow` *(Windows only)* | chunks dropped by the bounded delivery queue |

Always `null` or `0` on Windows: `id`, `isRunningSomewhere`, `hogModePid`,
`msSinceEngineConfigChange`, `engineConfigChanges`, `tap.lastCommonFormat`, and
the mac-only drop reasons (`droppedNoHandle`, `droppedEmpty`, `droppedLayout`,
`droppedUnsupported`).

**Personal data.** `name` is the OS endpoint name. For Bluetooth devices it can
contain the owner's name (for example "Lucas's AirPods"). macOS has sent it
since SAYSO-431, and it is accepted as device identity. No credential, token or
email appears in any field.

### `setStreamingCallback(fn | null)`
Registers the JS callback for **system-audio** chunks. `null` clears it. Called
with `(buffer, format)` — see below. Passing `null` must be safe at any time.

### `setMicrophoneStreamingCallback(fn | null)`
Same, for **microphone** chunks. Kept separate so stopping one path doesn't
silence the other. `null` clears only the mic callback.

### `setLifecycleEventCallback(fn | null)`
Diagnostics channel (SAYSO-355). Registers a JS callback invoked with a single
short snake_case string per capture-lifecycle anomaly — e.g.
`sck_start_watchdog_fired gen=3 stage=getting_shareable_content timeout_ms=10000`,
`sck_orphan_stream_stopped gen=3`, and on macOS the mic route changes
`mic_default_input_changed from="…" from_transport=… to="…" to_transport=… capturing=0|1`
and `mic_engine_config_change ignored=0|1 since_attach_ms=…` (SAYSO-431). Events
ending in `_failed` are escalated by the consumer (Sentry).
`null` clears the callback but must NOT free the underlying async plumbing —
freeing on callback-clear is the UAF class documented in SAYSO-349. JS callers
must tolerate the method being absent (older native builds): guard with a
feature check, never call unconditionally. Start/settle failures themselves are
NOT delivered here — they travel in the start promise rejection message
(`sck_start_timeout…`, `sck_start_canceled_by_stop…`); this channel is for
events that occur after a promise has already settled.

### `setEchoCancellationEnabled(on: boolean)` → `void`
Runtime on/off switch for removing the prospect's voice (played on the rep's
speakers) from the mic. Throws `TypeError` unless `on` is a boolean.

- **Live.** Switching on mid-call routes the mic through the echo canceller
  from the next packet; switching off hands back everything in flight, in
  order, then returns delivery to the normal capture path. Either way no mic
  audio is lost, duplicated or reordered. Also applies to later sessions.
- **Off means today's behavior, exactly:** the mic reaches the callback with
  the same bytes, chunks and format as a build without echo cancellation.
- **On (Windows) means one format for the whole call: 48 kHz / 1 channel /
  32-bit float.** Cleaned when the canceller removed echo from a frame; the plain mic,
  in the same format, when it could not (no system audio yet, the prospect
  silent, engine unavailable or failed). The format no longer flips each time
  the reference goes idle.
- Emits `aec_switched on` / `aec_switched off` on the lifecycle channel.
- **Default: off.** Nothing changes for the app until JS calls
  `setEchoCancellationEnabled(true)` (for example once, before the first
  `startMicrophoneCapture`), or the module is built with
  `SAYSO_AEC_DEFAULT_ON=1` in `binding.gyp`. See
  [ECHO_CANCELLATION_SWITCH.md](ECHO_CANCELLATION_SWITCH.md).
- **Optional.** `index.js` returns `false` when the native method is absent
  (macOS today, older builds) and `true` otherwise; callers must not depend on
  it existing.

### `getEchoCancellationState()` → `{ built, enabled, active, delayMs?, lastError? }`
Sync diagnostics, never throws, safe at any time.

- `built`: the WebRTC engine is compiled in (`false` in a build without the
  library, which passes the mic through).
- `enabled`: the switch.
- `active`: cleaned audio is being delivered right now. `false` while passing
  the mic through (no reference yet, engine unavailable or failed, mic idle).
- `delayMs`: the echo delay the engine measured (speaker → mic), when known.
- `lastError`: the most recent `aec_failed` / `aec_engine_unavailable` event
  since the app started, as emitted; absent when there has been none.

`index.js` returns `null` when the native method is absent. Typed as
`EchoCancellationState` in `electron/audio/IAudioProvider.ts`.

### `setAudioPriority(on: boolean)` → `void`
Runs audio threads started from now on at a higher priority (SAYSO-737); running
ones keep theirs. Windows: the capture threads (MMCSS "Pro Audio"), and the echo
cancellation worker on PCs with more than 2 logical cores. macOS: the echo
cancellation worker. Default off. Throws `TypeError` unless `on` is a
boolean. Optional: `index.js` returns `false` when it is absent. See
[CALL_AUDIO_STATS.md](CALL_AUDIO_STATS.md).

---

## Buffer format contract

Every callback invocation delivers **two arguments**:

```js
callback(buffer, format)
```

- `buffer`: a Node.js `Buffer` of **raw interleaved PCM** (no WAV/container
  header).
- `format`: `{ sampleRate: number, channels: number, bitDepth: number, isFloat: boolean }`

macOS today delivers:

| Path | sampleRate | channels | bitDepth | isFloat |
|---|---|---|---|---|
| System audio (SCK) | 48000 | 2 (stereo) | 32 | true |
| Microphone (AVAudioEngine) | 48000 (auto) | 1 (mono) | 32 | true |

The macOS mic path **always** delivers mono (SAYSO-428). The hardware can be
multi-channel — joining a WebRTC call in Safari flips the built-in MacBook mic
to its raw 48 kHz / 3-channel, non-interleaved array, ~30 dB quieter — so the
tap averages channels to mono natively (reading each channel buffer, never
past channel 0) and applies an AGC in float before JS quantizes to PCM16. The
route is announced on the lifecycle channel instead of via a format change:
`mic_input_format sample_rate=48000 channels=3 interleaved=0 common_format=1 downmix=1 agc=1`
on the first buffer of every engine build, then
`mic_agc_status gain_db=… speech_db=… source_channels=3` ~5s in and every ~30s
while downmixing.

**Windows with echo cancellation on:** every chunk is **48 kHz / 1 channel / 32-bit
float**, whether the canceller cleaned it or passed the mic through (no system
audio yet, the prospect silent, engine unavailable or failed), including across
mic device changes. The format changes only when the switch changes: switching
off hands back what was in flight in the device's original bytes and format,
and the capture path continues from there. One exception: if the canceller's
worker stalls for seconds and its queues fill (`aec_queue_full`), the capture
thread delivers those packets itself, in the device's format. Each callback's
`format` always describes its own `buffer`.

**Windows is not required to match 48 kHz / float exactly.** Downstream
`streaming/audioConverter.js` resamples/downmixes to the wire format
(16 kHz mono S16) using the `format` you report — so report the format
**accurately** and the converter handles the rest. The one hard requirement:
`format` must truthfully describe `buffer`.

---

## Callback threading (critical)

**Never call into V8/JS from the audio thread.** Audio arrives on an OS
realtime/dispatch thread; invoking the JS callback there will crash or corrupt
the isolate.

macOS pattern (replicate the equivalent on Windows with libuv):

1. Audio thread copies the PCM into a queued payload.
2. Signals the Node loop via `uv_async_send` on a pre-initialized `uv_async_t`.
3. The async callback (`StreamingAsyncCallback` / `MicStreamingAsyncCallback`)
   runs **on the JS thread**, constructs the `Buffer` + `format`, and invokes the
   stored `Nan::Callback`.

Separate `uv_async_t` handles back the system-audio vs mic paths
(`g_streamingAsyncHandle`, `g_micStreamingAsyncHandle`). Tear these down on stop.

---

## Device-change resilience (the reliability bar)

Not required for the first compiling stub, but this is the bar the Windows
module must eventually meet — capture must survive the user switching
input/output devices mid-call (AirPods connect, headset unplug, default device
change) **without dropping the Cue session**.

macOS mic-route handling, as the reference behavior to match:

- A CoreAudio HAL listener on the default-input device fires on route changes.
- Restart is **debounced + coalesced**, not immediate:
  - **Fast path** (HAL default ≠ the device we opened): 80 ms debounce + 60 ms
    stability recheck.
  - **Slow path** (same id — stuck engine / spurious notify): 600 ms debounce +
    150 ms stability recheck.
- A **generation token** (`g_micRouteRestartGeneration`, bumped on each notify
  and on Stop) invalidates in-flight debounce/stability closures, so a burst of
  notifications collapses to a single restart.
- **Two-sample stability check:** read the default input, wait the stability
  delay, read again; only restart if it settled (else coalesce again).
- Mic tap start has a **retry**: wait up to 1500 ms for tap buffers; if none
  arrive, tear down and retry once before reporting failure.

Windows/WASAPI equivalent: subscribe to `IMMNotificationClient`
(`OnDefaultDeviceChanged` / `OnDeviceStateChanged`), debounce/coalesce the same
way, and re-initialize the affected capture client without interrupting the other
path. Aim to match the "user swaps devices mid-call and Cue keeps running" bar.

**Echo cancellation across device changes (Windows).** Every capture client
(re)initialization is a new stream to the echo canceller: an input or output
device switch, a Bluetooth profile change (e.g. 48 kHz → 16 kHz when a headset
joins a call), a sample-rate change, sleep/wake or an audio-service restart.
On a new stream it hands over the old stream's remaining mic audio, starts the
canceller over (adapted state never carries across a route change) and
re-aligns mic and system audio from their timestamps, typically within a
second (`aec_stream_started`, `aec_engine_ready reason=…`). While system audio
is absent the mic passes through untouched; cancellation resumes when it
returns (`aec_reference_missing` / `aec_reference_present`).

---

## Error & observability

Failures must be **legible across the boundary** so the JS layer can escalate
them. The native module does not call Sentry itself — it makes each failure
*identifiable*; `audio/audioManager.ts` and `src/config/sentry.ts` own the actual
reporting, severity, and transient-vs-fatal filtering.

There are **two error channels, split by timing:**

1. **Start / settle failures travel in the start-promise rejection.**
   `initialize` and `startSystemAudioCapture` reject with a specific snake_case
   reason in the message (`sck_start_timeout…`, `sck_start_canceled_by_stop…`) so
   the caller's `catch` can report it. One failure mode → one reason string.
2. **Post-settle anomalies travel on `setLifecycleEventCallback`.** Once a start
   promise has resolved, later trouble (watchdog fired, orphaned stream stopped,
   an unrecoverable restart) is emitted as a short snake_case event. Events ending
   in `_failed` are escalated to Sentry by the consumer; the rest are
   breadcrumb-level diagnostics.

The bar, learned from real macOS incidents:

- **One failure mode, one identity (SAYSO-347).** Never flatten distinct failures
  into a bare `false`. `startMicrophoneCapture` alone fails six *distinguishable*
  ways (see its method contract above) — surfaced via a `_failed` lifecycle event
  or a rejection message — not one opaque boolean. Watch for this bug
  reappearing one level down: an earlier revision of the 347 fix still
  collapsed four of those six into a single `no_tap_buffers`, reproducing the
  exact problem it was meant to fix.
- **No silent latch-off (SAYSO-353).** If a running path dies and cannot recover
  (a device change kills the mic and it never comes back), emit a `_failed`
  lifecycle event — do not merely stop delivering buffers. A path that goes quiet
  with no signal is the worst case: the session ends looking clean while half the
  audio is missing.
- **Never free async plumbing on callback-clear (SAYSO-349).** Passing `null` to
  a callback setter clears the callback only; the `uv_async_t` handles are torn
  down on Stop, not on clear. Freeing them on clear is a use-after-free.
- **Echo cancellation never costs mic audio.** If it cannot work (no system
  audio, engine failure, worker stalled) the mic is delivered as captured, and
  the reason is on the lifecycle channel (below).
- **Distinguish transient from fatal.** A single dropped buffer or a mid-swap gap
  is transient (the resilience layer recovers — no Sentry); an unrecoverable
  teardown is fatal (`_failed` → Sentry). Labeling them keeps the signal clean.

### Echo-cancellation events (Windows)

On the lifecycle channel, prefixed `aec_`, `key=value` details after the name.
Only `aec_failed` is a failure (escalated); the rest are breadcrumbs.

| Event | Meaning |
|---|---|
| `aec_switched on\|off` | `setEchoCancellationEnabled` was called |
| `aec_started rate=48000 frame_ms=10` | echo canceller started with the mic session |
| `aec_stream_started path=mic\|system stream= rate=` / `aec_stream_ended … reason=` | a capture stream (re)started or ended: device change, format change, stop |
| `aec_engine_ready engine= reason=` | canceller (re)started; `reason` says why (`mic_stream_changed`, `system_stream_changed`, `reference_lost`, `mic_timing_jump`, `echo_realigned`, `echo_degraded`, …) |
| `aec_worker_priority mmcss=pro_audio` / `mmcss=unavailable error= fallback=highest` / `normal reason=switched_off\|few_cores` | the canceller's worker thread runs at Windows' audio priority (MMCSS "Pro Audio"), so a busy system (an app cold start) does not stall it; at normal priority when `setAudioPriority` is off or the PC has 2 logical cores or fewer |
| `aec_engine_unavailable reason=not_built` | build without the WebRTC library (development only; release builds refuse to build without it): mic passes through |
| `aec_reference_present` / `aec_reference_missing reason=system_audio_not_started\|system_audio_stopped` | system audio appeared or went away; without it the mic passes through |
| `aec_resynced path= reason=jump\|slip` | a stream's timing broke or drifted too far and was re-aligned |
| `aec_resynced path=mic reason=mic_gap shift_ms= gaps=` | the mic lost that much audio (a device overrun, typically while the system is busy); the reference was moved with it at once, so the echo stays aligned. The first gap is logged at once, then at most one line every 10 s with the total of the `gaps` since the last line |
| `aec_degraded reduction_db= normal_db= limit_db= echo_corr= residual_corr= echo_lag_ms= expected_lag_ms= action=realign shift_ms=\|restart` | **the watchdog**: echo removal stayed under `limit_db` for 2 s while the far end talked. The limit follows the device: `normal_db` is its usual removal in this call (the median of its recent normal seconds, `unknown` for the first 10), and the limit is 6 dB under it, between 6 and 8 dB (6 until the normal is known). Also, the mic clearly carried the far end's echo (`echo_corr`) and the cleaned mic still did (`residual_corr`). `echo_lag_ms` is where the echo was measured, `expected_lag_ms` where it sat while cancellation worked (`unknown` if never measured). `action=realign` moved the reference by `shift_ms` and restarted the canceller; `action=restart` only restarted it. Not raised for the rep talking over the far end, or on a headset. Repeated checks back off (5 s, doubling to 60 s) until a second of normal removal or a device change |
| `aec_recovered reduction_db= after_s=` | after an `aec_degraded` action, echo removal is back to normal: over 10 dB, or close to the device's own normal where that is lower (at least 2 dB over the limit); `after_s` from the action |
| `aec_realign_limited bias_ms=` | the watchdog's realignments would have moved the reference more than 100 ms in total: they were undone and the canceller restarted from the timestamps instead (each ms the reference moves earlier is a ms of mic latency) |
| `aec_timestamps_untrusted path= offset_s=` | a device stamps buffers on a foreign clock (seen with Remote Desktop); placed by arrival time instead |
| `aec_clock_jumped path= shift_s=` | a device's clock stopped and resumed (seen after laptop sleep); its timestamps are shifted back by that amount |
| `aec_backlog_dropped frames= total=` | the canceller fell over 2 s behind; those frames skipped cancellation and went out unprocessed (still 48 kHz mono float) |
| `aec_queue_full packets= total=` | its queues filled (worker stalled for seconds); the capture thread delivered those packets directly |
| `aec_delivery_returned_to_capture` | switched off: delivery handed back to the capture path |
| `aec_stats …` (every 60 s) / `aec_stopped …` (session end) | mode, frames cancelled vs passed through, echo delay, echo reduction (dB), added latency (from when the packet arrived, so lost mic audio doesn't count as delay), CPU per frame, drops, `worker_stall_ms_max`; and the watchdog's counts for the session: `echo_degraded=` `echo_realigned=` `echo_restarts=` `echo_recovered=` |
| `aec_failed reason=engine_create_failed` | the WebRTC engine would not start: mic passes through |
| `aec_failed reason=process_error code=` | 100 frames in a row failed: engine dropped, mic passes through, retried on the next stream change |
| `aec_failed reason=worker_start_failed code=` | the processing thread could not start: mic keeps its normal path |

### Capture events (Windows)

Sent with echo cancellation on or off. Breadcrumbs, never failures.

| Event | Meaning |
|---|---|
| `capture_stats path=mic\|sys_audio open_ms= captured_ms= gaps= gap_ms= discontinuities= poll_gap_ms_max=` | one per capture stream, when it closes: what the thread received, and the longest it went without running ([CALL_AUDIO_STATS.md](CALL_AUDIO_STATS.md)) |
| `audio_priority_unavailable path= code=` | Windows refused the raised priority; capture continues at normal priority |

> Observability is a prerequisite for the device-change resilience bar above:
> "survives a mid-call swap" is only *testable* if a failed recovery emits a
> visible `_failed` event. Build the two together.

---

### Echo-cancellation monitoring (macOS)

macOS emits the same `aec_*` lifecycle vocabulary as Windows, so both platforms
share `electron/audio/aecCallSummary.ts`, the Sentry handling in
`audioManager.ts` and the `aec` fields in `micDiagnostics.ts`.

- **Sentry warnings:** only `aec_failed`, at most once per type (event + reason)
  per call. Nothing per chunk; `aec_stats` stays in the log.
- **Per-call summary:** one `[Cue] Echo cancellation summary` log line when a call
  ends, and the Sentry scope for the whole call (context `echo_cancellation`, tags
  `aec_enabled` / `aec_active` / `aec_fallback` = `none`, `headphones`,
  `no_reference`, `fell_behind` or `problem`). One Sentry event at the end only when
  echo cancellation was on and failed.
- **Mic diagnostics:** tags `aec` and `aec_built`, extra `mic_aec`.

| Event | Meaning on macOS |
|---|---|
| `aec_switched on\|off` | `setEchoCancellation` moved between `off` and `auto` / `on` |
| `aec_started rate=16000 frame_ms=10 setting= output=` | pipeline started with the mic session |
| `aec_engine_ready engine=webrtc_aec3 reason=` | canceller started, or reset after a device / format change |
| `aec_engine_unavailable reason=not_built` | built without the WebRTC library: mic keeps its normal path |
| `aec_reference_missing reason=system_audio_not_started\|system_audio_stopped` / `aec_reference_present` | no system audio to cancel against: mic passes through. `not_started` is normal at call start |
| `aec_bypassed reason=headphones` | `auto` mode on headphones: deliberate, not a problem |
| `aec_queue_full path=mic\|system packets= total=` | worker stalled. `mic`: **those mic packets were lost** (Windows delivers them directly); `system`: no reference for them |
| `aec_stats …` (every 60 s) / `aec_stopped …` (mic stop) | session totals: frames cancelled, delay, `reduction_db`, added latency, CPU, drops (packets and `*_dropped_ms`), `mic_filled_ms` (silence put in place of missing mic audio), `worker_stall_ms_max` |
| `aec_failed reason=engine_create_failed` | the WebRTC engine would not start: mic passes through |
| `aec_failed reason=process_error code=` | 100 frames in a row failed; mic passes through. Re-armed by the next good frame |

`echo_state` and `echo_resync` remain as log-only detail.

## Build

`binding.gyp` selects sources per platform (see the `conditions` block):

- **mac** (`OS=="mac"`): `src/audio_device_manager.mm` + CoreAudio,
  CoreFoundation, Foundation, ScreenCaptureKit, AVFoundation, CoreMedia; C++20 /
  libc++, deployment target 11.0 (must stay below 13.0, SAYSO-A3).
- **win** (`OS=="win"`): `src/audio_device_manager_win.cpp` + `ole32`,
  `mmdevapi`, `ksuser`; the platform-free echo-cancellation core
  `src/aec/*.cc`, linked statically with the WebRTC audio-processing library
  `deps/webrtc_apm/win-x64/sayso_webrtc_apm.lib` (built once with
  `scripts/build-webrtc-apm.ps1`, VS 2022; committed with Git LFS, see
  [WEBRTC_LIBRARY_BUILD.md](WEBRTC_LIBRARY_BUILD.md)) + `winmm`, `user32`.
  Still one `native_audio.node`, no DLL. Packaging builds
  (`scripts/rebuild-native-*.js`) fail when the library is missing, so a
  release never ships without echo cancellation by accident. Licences:
  `THIRD_PARTY_NOTICES.txt` (all permissive).

Verify: `npm run rebuild-native` (macOS) or `npm run rebuild-native-win`
(Windows) produces `build/Release/native_audio.node`.
