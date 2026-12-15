#include <nan.h>
#include <node.h>
#include <v8.h>
#include <uv.h>
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Foundation/Foundation.h>
#include <ScreenCaptureKit/ScreenCaptureKit.h>
#include <AVFoundation/AVFoundation.h>
#include <CoreMedia/CoreMedia.h>
#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CATapDescription.h>
#include <CoreAudio/AudioHardwareTapping.h>
#include <AppKit/AppKit.h>
#include <dlfcn.h>
#include <deque>
#include <dispatch/dispatch.h>
#include <algorithm>
#include <deque>
#include <atomic>
#include <mutex>
#include <cstdlib>
#include <cstdio>
#include <list>
#include <vector>
#include <string>
#include <unistd.h>
#include <time.h>
#include "echo/echo_engine.h"
#include "echo/echo_pipeline.h"
#include "echo/stamp_tracker.h"
#include "echo/stream_resampler.h"
#include "echo/output_classifier.h"

using namespace v8;

// Global variables for ScreenCaptureKit
static SCStream* g_stream = nullptr;
static SCStreamConfiguration* g_config = nullptr;
static SCContentFilter* g_filter = nullptr;
static dispatch_queue_t g_audioQueue = nullptr;
static std::atomic<bool> g_isCapturing{false};
static std::string g_audioFilePath = "";

// Global variables for audio file writing
static AudioFileID g_audioFile = nullptr;
static AudioStreamBasicDescription g_audioFormat = {0};
static bool g_audioFileInitialized = false;
static std::string g_outputDirectory = "";
static bool g_formatDetected = false;
static AudioStreamBasicDescription g_sourceFormat = {0};
static AudioStreamBasicDescription g_fileFormat = {0};
// Track the precise moment when the first audio buffer is received (ms since epoch)
static double g_actualStartMs = 0.0;

// Global flag to skip file creation when streaming-only
static bool g_streamingOnly = false;

// Global streaming callback for real-time audio chunks
// (chunks reach it through g_sckAudioPipe, below)
static Nan::Persistent<v8::Function> g_streamingCallback;

// Separate callback for microphone audio (chunks reach it through g_micAudioPipe)
static Nan::Persistent<v8::Function> g_micStreamingCallback;

// Native→JS lifecycle diagnostics channel (SAYSO-355; also the transport for SAYSO-353's mic
// route events). Deliberately NOT the handle->data pattern: producers append strings to a
// mutex-guarded queue from any thread and the JS-thread drain swaps it out, so there is no
// ownership race. The uv_async_t is allocated once and never freed (uv handles are cheap;
// freeing on callback-clear is the exact UAF class SAYSO-349 documents).
static std::mutex g_lifecycleMutex;
static std::vector<std::string> g_lifecycleQueue;    // guarded by g_lifecycleMutex
static uv_async_t* g_lifecycleAsyncHandle = nullptr; // allocated once, never freed
static Nan::Persistent<v8::Function> g_lifecycleCallback;

// Global variables for microphone capture
static AVAudioEngine* g_micEngine = nullptr;
static AVAudioInputNode* g_micInputNode = nullptr;
// SAYSO-353: NSObjectProtocol observer token from addObserverForName, scoped to whichever engine is
// currently g_micEngine. Only ever set/cleared on SaysoMicRouteRestartQueue (created in
// TryStartMicrophoneCaptureOnce, torn down in MicEngineTeardownOnly), so no separate lock needed —
// same reasoning as g_micEngine itself.
static id<NSObject> g_micEngineConfigChangeObserver = nil;
// SAYSO-353 review finding: wall-clock ms (SaysoNowMs) of the moment we last attached this observer
// to a freshly built engine. Used to ignore a config-change notification that fires implausibly
// soon after our own rebuild — a defensive guard against AVAudioEngine's own startup/format
// renegotiation posting this notification as a side effect of a rebuild WE just did, which would
// otherwise re-trigger another rebuild (and another observer registration) in a tight loop.
// Written on SaysoMicRouteRestartQueue but read from whatever thread AVFoundation posts the
// notification on (addObserverForName's `queue:nil` delivers synchronously on the posting thread,
// not necessarily ours) — atomic for the same cross-thread-read reason g_isMicCapturing is (SAYSO-361).
static std::atomic<int64_t> g_micEngineObserverAttachedAtMs{0};
static const int64_t kMicEngineConfigChangeCooldownMs = 300;
// SAYSO-361: atomic because it's read from dispatch_get_main_queue() (the default-input listener,
// :1069) and from the V8 thread (IsMicrophoneCaptureActive) without going through
// SaysoMicRouteRestartQueue, while every writer runs on that queue. A plain bool made those reads
// a real (if narrow) race; atomic<bool> costs nothing here and removes it outright.
static std::atomic<bool> g_isMicCapturing{false};

// Core Audio: default input changes — log + debounced mic engine restart while capture is active.
static bool g_defaultInputListenerRegistered = false;
static AudioDeviceID g_lastKnownDefaultInputDevice = kAudioObjectUnknown;

// Last HAL default input device id the running AVAudioEngine was started against (follow-OS-default mode).
// SAYSO-431: atomic so GetMicInputDiagnostics can read it off the restart queue; every writer is still on it.
static std::atomic<AudioDeviceID> g_micOpenedInputDeviceId{kAudioObjectUnknown};
// SAYSO-361: no mutex here — StartMicrophoneCapture, StopMicrophoneCapture, and
// SaysoPerformMicRestartIfCapturing all execute exclusively on SaysoMicRouteRestartQueue (a
// single serial queue), which alone already guarantees mutual exclusion for g_micEngine and the
// other globals in this section. Do not touch g_micEngine/g_micInputNode from any call path that
// isn't dispatched onto that queue.
// Bumped on each new default-input notification or Stop — invalidates in-flight debounce/stability delays.
static std::atomic<uint64_t> g_micRouteRestartGeneration{0};

// Set from the realtime mic tap when the first buffer is enqueued (Bluetooth / cold-start can delay taps).
static std::atomic<bool> g_micFirstTapSeen{false};

// SAYSO-353: true while a backoff recovery sequence is in flight after the immediate restart
// attempts in SaysoPerformMicRestartIfCapturing both failed. Distinct from g_isMicCapturing, which
// stays true throughout — capture is still conceptually active/intended, just not currently
// producing tap data. Only touched on SaysoMicRouteRestartQueue.
static std::atomic<bool> g_micRouteRecovering{false};
// Wall-clock ms (via SaysoNowMs) when the current recovery sequence began — used to enforce the
// ~30s ceiling regardless of how many backoff steps that spans. Only touched on the queue.
static int64_t g_micRouteRecoveryStartMs = 0;

// SAYSO-431: diagnostics read by GetMicInputDiagnostics from a background queue, written from the
// HAL listener thread, AVFoundation's notification thread, SaysoMicRouteRestartQueue and the
// realtime tap — all atomics, none of them ever read g_micEngine itself (it can be released under
// a reader that isn't on the restart queue). Timestamps are SaysoRealtimeNowMs (0 = never).
static std::atomic<int64_t> g_micLastDefaultInputChangeMs{0};
static std::atomic<int64_t> g_micLastEngineConfigChangeMs{0};
static std::atomic<uint64_t> g_micEngineConfigChanges{0};
static std::atomic<uint64_t> g_micEngineBuilds{0};
static std::atomic<int64_t> g_micEngineBuiltAtMs{0};
static std::atomic<bool> g_micEngineRunning{false}; // started by us, not yet torn down or stopped by a config change
// Tap counters, reset on every engine build: callbacks = buffers AVAudioEngine handed us, delivered =
// buffers forwarded to JS. callbacks=0 after a no_tap_buffers failure means the engine never pulled
// audio; callbacks>0 with delivered=0 means we dropped every buffer ourselves.
static std::atomic<uint64_t> g_micTapCallbacks{0};
static std::atomic<uint64_t> g_micTapDelivered{0};
static std::atomic<uint64_t> g_micTapDroppedNoHandle{0};
static std::atomic<uint64_t> g_micTapDroppedNoCallback{0};   // retired (SAYSO-430): folded into NoHandle, always 0
static std::atomic<uint64_t> g_micTapDroppedEmpty{0};
static std::atomic<uint64_t> g_micTapDroppedLayout{0};
static std::atomic<uint64_t> g_micTapDroppedUnsupported{0};
// Process-wide (not reset per build), so a stall shows how long ago audio last arrived at all.
static std::atomic<int64_t> g_micTapLastCallbackMs{0};
static std::atomic<int64_t> g_micTapLastDeliveredMs{0};
// Format of the last buffer the tap saw, delivered or not. Separate from SAYSO-428's non-atomic
// g_micTapLastChannels/SampleRate, which only the tap thread may read.
static std::atomic<int> g_micDiagTapSampleRate{0};
static std::atomic<int> g_micDiagTapChannels{0};
static std::atomic<unsigned long> g_micDiagTapCommonFormat{0};

static void SaysoScheduleMicRouteDebouncedRestart();
static int64_t SaysoNowMs();

// SAYSO-431: wall-clock ms without allocating — SaysoNowMs builds an NSDate, which the realtime tap
// must not do. Same epoch as SaysoNowMs.
static int64_t SaysoRealtimeNowMs() {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static uint64_t SaysoHostNowNs() {
    return AudioConvertHostTimeToNanos(AudioGetCurrentHostTime());
}

static bool SaysoHostNsFromAudioTimeStamp(const AudioTimeStamp* ts, uint64_t& ns) {
    if (!ts || !(ts->mFlags & kAudioTimeStampHostTimeValid) || ts->mHostTime == 0) return false;
    ns = AudioConvertHostTimeToNanos(ts->mHostTime);
    return true;
}

static bool SaysoHostNsFromAVAudioTime(AVAudioTime* t, uint64_t& ns) {
    if (!t || !t.isHostTimeValid || t.hostTime == 0) return false;
    ns = AudioConvertHostTimeToNanos(t.hostTime);
    return true;
}

static bool SaysoHostNsFromCMTime(CMTime t, uint64_t nowNs, uint64_t& ns) {
    const CMTimeFlags nonNumeric = kCMTimeFlags_PositiveInfinity | kCMTimeFlags_NegativeInfinity | kCMTimeFlags_Indefinite;
    if (!(t.flags & kCMTimeFlags_Valid) || (t.flags & nonNumeric)) return false;
    const CMTime n = CMTimeConvertScale(t, 1000000000, kCMTimeRoundingMethod_Default);
    if (n.value <= 0) return false;
    const uint64_t v = (uint64_t)n.value;
    const uint64_t diff = v > nowNs ? v - nowNs : nowNs - v;
    if (diff > 10ULL * 1000000000ULL) return false;
    ns = v;
    return true;
}

static uint64_t SaysoEstimateStampNs(uint64_t nowNs, size_t frames, double sampleRate) {
    const uint64_t dur = sampleRate > 0 ? (uint64_t)((double)frames / sampleRate * 1e9) : 0;
    return nowNs > dur ? nowNs - dur : 0;
}

static sayso::echo::StampTracker g_micStamps;
static sayso::echo::StampTracker g_sysStamps;

// Structure to pass audio data to async callback
struct StreamingData {
    std::vector<char> audioData;
    double sampleRate;
    int channels;
    int bitDepth;
    bool isFloat;
    // SAYSO-428: dB of AGC gain already applied to this block (0 when untouched). The JS silence
    // watchdog subtracts it so it judges the mic's real level, not the boosted one — otherwise the
    // gain would hide the very failure that watchdog exists to catch.
    float gainDb = 0;
    uint64_t hostTimeNs = 0;
};

static sayso::echo::EchoPipeline* g_echoPipe = nullptr;
static std::atomic<bool> g_echoEngaged{false};
static std::atomic<int> g_echoRequested{(int)sayso::echo::Setting::kOff};
static std::atomic<bool> g_echoMicMultiChannel{false};
static std::atomic<bool> g_echoAgcResetRequested{false};

static void SaysoEchoPushReference(const std::vector<char>& bytes, double sampleRate, int channels, int bitDepth, bool isFloat, uint64_t hostNs) {
    if (!g_echoEngaged.load(std::memory_order_acquire) || !g_echoPipe || channels <= 0 || bitDepth < 8 || bytes.empty()) return;
    const size_t frames = bytes.size() / ((size_t)channels * (size_t)(bitDepth / 8));
    if (frames == 0) return;
    if (bitDepth == 32 && isFloat) {
        g_echoPipe->PushReference(reinterpret_cast<const float*>(bytes.data()), frames, channels, (int)sampleRate, hostNs);
    } else if (bitDepth == 16 && !isFloat) {
        g_echoPipe->PushReference(reinterpret_cast<const int16_t*>(bytes.data()), frames, channels, (int)sampleRate, hostNs);
    }
}

// Native→JS audio chunk channel, one per stream (SCK prospect audio, mic tap). Audio threads post
// chunks; the JS thread drains them and owns the handle's lifetime. Before SAYSO-430 each stream had
// a bare uv_async_t* plus a single ->data slot, unguarded: JS cleared the callback (nulling and
// uv_close'ing the handle) while an audio thread sat between its null check and its write, and the
// write went through a null or freed handle (SAYSO-APP-82's SCStream shape, reproduced 10-27 with a
// few Cue resets; the mic copy was SAYSO-362). A second unconsumed chunk also overwrote the first.
// Now: the handle is only touched under the pipe's mutex, chunks queue instead of overwriting, and
// audio threads never read V8 state — a non-null handle is the "callback is set" signal.
struct SaysoAudioPipe {
    explicit SaysoAudioPipe(const char* pipeName) : name(pipeName) {}
    const char* const name;               // lifecycle-event label ("system" / "mic")
    std::mutex mutex;                     // never held across a JS call
    uv_async_t* handle = nullptr;         // non-null ⟺ a JS callback is set
    std::deque<StreamingData*> pending;
    bool overflowLogged = false;          // one log per stall, re-armed by the next drain
    // Per-open-period counters, reported and reset on close. `dropped` is written under `mutex` by
    // audio threads; `delivered` only by the drain, on the JS thread — the same thread that reads it.
    uint64_t dropped = 0;
    uint64_t delivered = 0;
};
// Heap-allocated and never freed: the tap / SCK threads can still be posting while exit() runs
// static destructors, and a destroyed mutex there is a crash on quit.
static SaysoAudioPipe& g_sckAudioPipe = *new SaysoAudioPipe("system");
static SaysoAudioPipe& g_micAudioPipe = *new SaysoAudioPipe("mic");

static void EmitLifecycleEvent(const std::string& message);
// ~5s of mic or SCK audio; only reached if the JS thread stalls. Oldest chunks go first.
static const size_t kSaysoAudioPipeMaxPending = 256;

// Any thread. Takes ownership of `data`. Returns false (data freed) when no callback is set.
static bool SaysoAudioPipePost(SaysoAudioPipe& pipe, StreamingData* data,
                               size_t maxPending = kSaysoAudioPipeMaxPending) {
    std::lock_guard<std::mutex> lk(pipe.mutex);
    if (!pipe.handle) {
        delete data;
        return false;
    }
    if (pipe.pending.size() >= maxPending) {
        if (!pipe.overflowLogged) {
            pipe.overflowLogged = true;
            NSLog(@"⚠️ [NATIVE] audio pipe full (%zu chunks) — JS thread stalled, dropping oldest audio",
                  maxPending);
        }
        delete pipe.pending.front();
        pipe.pending.pop_front();
        pipe.dropped++;
    }
    pipe.pending.push_back(data);
    uv_async_send(pipe.handle);
    return true;
}

// Any thread.
static bool SaysoAudioPipeIsOpen(SaysoAudioPipe& pipe) {
    std::lock_guard<std::mutex> lk(pipe.mutex);
    return pipe.handle != nullptr;
}

// Any thread. Drops queued chunks, leaves the pipe open.
static void SaysoAudioPipeDiscardPending(SaysoAudioPipe& pipe) {
    std::deque<StreamingData*> discarded;
    {
        std::lock_guard<std::mutex> lk(pipe.mutex);
        discarded.swap(pipe.pending);
    }
    for (StreamingData* d : discarded) {
        delete d;
    }
}

// The echo canceller needs system audio as its reference even while no JS callback is set.
static bool SaysoSystemAudioWanted() {
    return g_echoEngaged.load(std::memory_order_acquire) || SaysoAudioPipeIsOpen(g_sckAudioPipe);
}

// Both system-audio backends. Takes ownership of `data`, whose hostTimeNs must be set.
static void SaysoPostSystemAudio(StreamingData* data, bool stampMeasured) {
    SaysoEchoPushReference(data->audioData, data->sampleRate, data->channels, data->bitDepth, data->isFloat, data->hostTimeNs);
    if (data->audioData.empty() || !SaysoAudioPipeIsOpen(g_sckAudioPipe)) {
        delete data;
        return;
    }
    if (data->channels > 0 && data->bitDepth >= 8) {
        g_sysStamps.Observe(data->hostTimeNs, data->audioData.size() / ((size_t)data->channels * (size_t)(data->bitDepth / 8)),
                            data->sampleRate, stampMeasured, SaysoHostNowNs());
    }
    SaysoAudioPipePost(g_sckAudioPipe, data);
}

// JS thread only. The handle is published only once initialized.
static void SaysoAudioPipeOpen(SaysoAudioPipe& pipe, uv_async_cb cb) {
    std::lock_guard<std::mutex> lk(pipe.mutex);
    if (pipe.handle) {
        // A new callback replaces the old one: chunks queued for the old one are not its audio.
        for (StreamingData* d : pipe.pending) {
            delete d;
        }
        pipe.pending.clear();
        return;
    }
    uv_async_t* h = new uv_async_t();
    if (uv_async_init(uv_default_loop(), h, cb) != 0) {
        delete h;
        EmitLifecycleEvent(std::string("audio_pipe_open_failed pipe=") + pipe.name);
        return;
    }
    // An open pipe must never be what keeps the event loop alive at quit.
    uv_unref(reinterpret_cast<uv_handle_t*>(h));
    pipe.handle = h;
    pipe.dropped = 0;
    pipe.delivered = 0;
}

// JS thread only. Once the handle is detached under the lock no audio thread can reach it, so it
// can be closed outside the lock. Undelivered chunks are dropped.
static void SaysoAudioPipeClose(SaysoAudioPipe& pipe) {
    uv_async_t* h;
    std::deque<StreamingData*> dropped;
    uint64_t overflowDropped = 0;
    {
        std::lock_guard<std::mutex> lk(pipe.mutex);
        h = pipe.handle;
        pipe.handle = nullptr;
        dropped.swap(pipe.pending);
        overflowDropped = pipe.dropped;
        pipe.dropped = 0;
    }
    for (StreamingData* d : dropped) {
        delete d;
    }
    if (h) {
        EmitLifecycleEvent(std::string("audio_pipe_closed pipe=") + pipe.name +
                           " delivered=" + std::to_string(pipe.delivered) +
                           " overflow_dropped=" + std::to_string(overflowDropped) +
                           " undelivered_at_close=" + std::to_string(dropped.size()));
        pipe.delivered = 0;
        uv_close((uv_handle_t*)h, [](uv_handle_t* handle) {
            delete reinterpret_cast<uv_async_t*>(handle);
        });
    }
}

// JS thread. Swap-then-invoke, like the lifecycle queue: usually one chunk, more after a stall. The
// callback may clear or replace itself mid-drain, so it is re-checked per chunk.
static void SaysoAudioPipeDrain(SaysoAudioPipe& pipe, Nan::Persistent<v8::Function>& callback, bool withGainDb) {
    std::deque<StreamingData*> chunks;
    {
        std::lock_guard<std::mutex> lk(pipe.mutex);
        chunks.swap(pipe.pending);
        pipe.overflowLogged = false;
    }
    Nan::HandleScope scope;
    for (StreamingData* data : chunks) {
        if (!callback.IsEmpty()) {
            Local<Object> buffer = Nan::CopyBuffer(data->audioData.data(), data->audioData.size()).ToLocalChecked();
            Local<Object> format = Nan::New<Object>();
            Nan::Set(format, Nan::New("sampleRate").ToLocalChecked(), Nan::New<Number>(data->sampleRate));
            Nan::Set(format, Nan::New("channels").ToLocalChecked(), Nan::New<Integer>(data->channels));
            Nan::Set(format, Nan::New("bitDepth").ToLocalChecked(), Nan::New<Integer>(data->bitDepth));
            Nan::Set(format, Nan::New("isFloat").ToLocalChecked(), Nan::New<v8::Boolean>(data->isFloat));
            Nan::Set(format, Nan::New("hostTimeMs").ToLocalChecked(), Nan::New<Number>((double)data->hostTimeNs / 1e6));
            if (withGainDb) {
                Nan::Set(format, Nan::New("gainDb").ToLocalChecked(), Nan::New<Number>(data->gainDb));
            }
            Local<Function> fn = Nan::New(callback);
            Local<Value> argv[2] = {buffer, format};
            // A throw must not stay pending across the next chunk's call: report it like any
            // uncaught exception and carry on with the batch.
            Nan::TryCatch tc;
            Nan::Call(fn, Nan::GetCurrentContext()->Global(), 2, argv);
            if (tc.HasCaught()) {
                Nan::FatalException(tc);
            }
            pipe.delivered++;
        }
        delete data;
    }
}

static void StreamingAsyncCallback(uv_async_t* /*handle*/) {
    SaysoAudioPipeDrain(g_sckAudioPipe, g_streamingCallback, false);
}

static void MicStreamingAsyncCallback(uv_async_t* /*handle*/) {
    SaysoAudioPipeDrain(g_micAudioPipe, g_micStreamingCallback, true);
}

// JS-thread drain for the lifecycle queue. Swap-then-invoke so producers never block on V8.
static void LifecycleAsyncCallback(uv_async_t* /*handle*/) {
    std::vector<std::string> events;
    {
        std::lock_guard<std::mutex> lk(g_lifecycleMutex);
        events.swap(g_lifecycleQueue);
    }
    if (g_lifecycleCallback.IsEmpty()) {
        return;
    }
    Nan::HandleScope scope;
    Local<Function> callback = Nan::New(g_lifecycleCallback);
    for (const auto& event : events) {
        Local<Value> argv[1] = { Nan::New<v8::String>(event.c_str()).ToLocalChecked() };
        Nan::Call(callback, Nan::GetCurrentContext()->Global(), 1, argv);
    }
}

// Emit a lifecycle diagnostic. Safe from any thread. Always NSLogs (dev terminal); additionally
// forwards to JS when the channel is wired, so packaged builds get it in the file log / Sentry.
// Message vocabulary: snake_case event token first, then `key=value` pairs; events ending in
// `_failed` are escalated by the JS side.
static void EmitLifecycleEvent(const std::string& message) {
    NSLog(@"🔎 [NATIVE] %s", message.c_str());
    std::lock_guard<std::mutex> lk(g_lifecycleMutex);
    if (!g_lifecycleAsyncHandle) {
        return; // channel not wired (older JS) — NSLog above is the only sink
    }
    g_lifecycleQueue.push_back(message);
    uv_async_send(g_lifecycleAsyncHandle);
}

// Audio conversion function for 32-bit integer to float
static bool convertInt32ToFloat(const char* sourceData, size_t sourceSize, char* destData, size_t& destSize) {
    if (!sourceData || !destData) return false;
    
    // Ensure we have enough space for conversion (same size for 32-bit to 32-bit)
    if (destSize < sourceSize) return false;
    
    const int32_t* intSamples = reinterpret_cast<const int32_t*>(sourceData);
    float* floatSamples = reinterpret_cast<float*>(destData);
    size_t sampleCount = sourceSize / sizeof(int32_t);
    
    // Convert from 32-bit signed integer to 32-bit float
    // Scale by 1.0f / INT32_MAX to normalize to [-1.0, 1.0]
    const float scale = 1.0f / (float)INT32_MAX;

    for (size_t i = 0; i < sampleCount; i++) {
        floatSamples[i] = (float)intSamples[i] * scale;
    }

    destSize = sampleCount * sizeof(float);
    return true;
}

// Audio conversion function for 32-bit integer to 16-bit integer
static bool interleaveAudio(const char* sourceData, size_t sourceSize, char* destData, size_t& destSize, int channels, int bytesPerSample) {
    if (!sourceData || !destData || channels <= 0) return false;
    
    size_t totalSamples = sourceSize / bytesPerSample;
    size_t samplesPerChannel = totalSamples / channels;
    
    if (destSize < sourceSize) return false;
    
    if (bytesPerSample == 4) { // 32-bit
        const int32_t* source = reinterpret_cast<const int32_t*>(sourceData);
        int32_t* dest = reinterpret_cast<int32_t*>(destData);
        
        // Non-interleaved input: [L0 L1 L2... R0 R1 R2...]
        // Interleaved output: [L0 R0 L1 R1 L2 R2...]
        for (size_t i = 0; i < samplesPerChannel; i++) {
            for (int ch = 0; ch < channels; ch++) {
                dest[i * channels + ch] = source[ch * samplesPerChannel + i];
            }
        }
    } else if (bytesPerSample == 2) { // 16-bit
        const int16_t* source = reinterpret_cast<const int16_t*>(sourceData);
        int16_t* dest = reinterpret_cast<int16_t*>(destData);
        
        for (size_t i = 0; i < samplesPerChannel; i++) {
            for (int ch = 0; ch < channels; ch++) {
                dest[i * channels + ch] = source[ch * samplesPerChannel + i];
            }
        }
    }
    
    destSize = sourceSize;
    return true;
}

static bool convertInt32ToInt16(const char* sourceData, size_t sourceSize, char* destData, size_t& destSize) {
    if (!sourceData || !destData) return false;
    
    const int32_t* int32Samples = reinterpret_cast<const int32_t*>(sourceData);
    int16_t* int16Samples = reinterpret_cast<int16_t*>(destData);
    size_t sampleCount = sourceSize / sizeof(int32_t);
    
    // Calculate required destination size
    size_t requiredDestSize = sampleCount * sizeof(int16_t);
    if (destSize < requiredDestSize) return false;
    
    // Convert from 32-bit signed integer to 16-bit signed integer
    // Use proper scaling to maintain audio quality and reduce noise
    for (size_t i = 0; i < sampleCount; i++) {
        int32_t sample = int32Samples[i];
        
        // Convert to float for proper scaling, then back to int16
        // This provides better quality than simple bit-shifting
        float normalizedSample = (float)sample / (float)INT32_MAX;
        
        // Clamp to [-1.0, 1.0] range
        if (normalizedSample > 1.0f) normalizedSample = 1.0f;
        else if (normalizedSample < -1.0f) normalizedSample = -1.0f;
        
        // Scale to 16-bit range with proper rounding
        int32_t scaledSample = (int32_t)(normalizedSample * (float)INT16_MAX);
        
        // Final clamp to int16 range
        if (scaledSample > INT16_MAX) {
            int16Samples[i] = INT16_MAX;
        } else if (scaledSample < INT16_MIN) {
            int16Samples[i] = INT16_MIN;
        } else {
            int16Samples[i] = (int16_t)scaledSample;
        }
    }
    
    destSize = requiredDestSize;
    return true;
}

// Helper function to initialize audio file - using CAF for playable files with original format!
static bool initializeAudioFile() {
    if (g_audioFileInitialized) {
        return true;
    }
    
    // Create output directory if it doesn't exist
    NSString* outputDir = [NSString stringWithUTF8String:g_outputDirectory.c_str()];
    NSFileManager* fileManager = [NSFileManager defaultManager];
    
    if (![fileManager fileExistsAtPath:outputDir]) {
        NSError* error;
        [fileManager createDirectoryAtPath:outputDir withIntermediateDirectories:YES attributes:nil error:&error];
        if (error) {
            NSLog(@"❌ [NATIVE] Failed to create output directory: %@", error.localizedDescription);
            return false;
        }
    }
    
    // Create unique filename with timestamp - will try .caf first, fallback to .wav
    NSDateFormatter* formatter = [[NSDateFormatter alloc] init];
    [formatter setDateFormat:@"yyyy-MM-dd_HH-mm-ss"];
    NSString* timestamp = [formatter stringFromDate:[NSDate date]];
    NSString* filename = [NSString stringWithFormat:@"system_audio_%@.caf", timestamp];
    NSString* filePath = [outputDir stringByAppendingPathComponent:filename];
    
    // Ensure we have valid format data before creating the file
    if (g_audioFormat.mSampleRate == 0) {
        NSLog(@"❌ [NATIVE] No valid audio format detected yet");
        return false;
    }
    
    NSLog(@"🎵 [NATIVE] Creating CAF file with original format: %.0f Hz, %d channels, %d bits, flags: 0x%x", 
          g_audioFormat.mSampleRate, g_audioFormat.mChannelsPerFrame, g_audioFormat.mBitsPerChannel, g_audioFormat.mFormatFlags);
    
    // Normalize the format for proper file creation
    AudioStreamBasicDescription cafFormat = g_audioFormat;
    
    // CRITICAL: Use exact original format with minimal changes
    NSLog(@"🎵 [NATIVE] Source format: %.0f Hz, %d channels, %d bits, flags: 0x%x", 
          g_audioFormat.mSampleRate, g_audioFormat.mChannelsPerFrame, g_audioFormat.mBitsPerChannel, g_audioFormat.mFormatFlags);
    
    // CRITICAL: Preserve the original sample rate exactly
    double originalSampleRate = g_audioFormat.mSampleRate;
    NSLog(@"🎵 [NATIVE] PRESERVING original sample rate: %.0f Hz", originalSampleRate);
    
    // Set proper format ID and normalize flags for file compatibility
    cafFormat.mFormatID = kAudioFormatLinearPCM;
    
    // For 32-bit audio, convert to 32-bit float format for file compatibility
    // The original format flags 0x29 indicate 32-bit signed integer, which many file formats reject
    if (cafFormat.mBitsPerChannel == 32) {
        // Convert to 32-bit float format for file compatibility
        cafFormat.mBitsPerChannel = 32;
        cafFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
        
        // CRITICAL: Ensure proper byte calculations for 32-bit float
        cafFormat.mBytesPerFrame = cafFormat.mChannelsPerFrame * (cafFormat.mBitsPerChannel / 8); // 2 * 4 = 8
        cafFormat.mFramesPerPacket = 1;
        cafFormat.mBytesPerPacket = cafFormat.mBytesPerFrame * cafFormat.mFramesPerPacket; // 8 * 1 = 8
        
        NSLog(@"🎵 [NATIVE] Fixed byte calculations: BytesPerFrame=%d, FramesPerPacket=%d, BytesPerPacket=%d", 
              cafFormat.mBytesPerFrame, cafFormat.mFramesPerPacket, cafFormat.mBytesPerPacket);
        
        // Ensure no conflicting flags are set
        cafFormat.mFormatFlags &= ~(kAudioFormatFlagIsNonInterleaved);
        
        NSLog(@"🎵 [NATIVE] Converting 32-bit int to 32-bit float for compatibility (flags: 0x%x -> 0x%x)", 
              g_audioFormat.mFormatFlags, cafFormat.mFormatFlags);
        NSLog(@"🎵 [NATIVE] 32-bit float format details: BytesPerFrame=%d, FramesPerPacket=%d, BytesPerPacket=%d, FormatFlags=0x%x", 
              cafFormat.mBytesPerFrame, cafFormat.mFramesPerPacket, cafFormat.mBytesPerPacket, cafFormat.mFormatFlags);
    } else {
        // For non-32-bit audio, normalize the flags first
        if (cafFormat.mFormatFlags & kAudioFormatFlagIsFloat) {
            // Already float, just ensure packed
            cafFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
        } else if (cafFormat.mBitsPerChannel == 24) {
            // 24-bit: use signed integer
            cafFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
        } else if (cafFormat.mBitsPerChannel == 16) {
            // 16-bit: use signed integer
            cafFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
        } else {
            // Fallback: use signed integer for other bit depths
            cafFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
        }
        
        // Remove any non-interleaved flag which can cause issues for non-32-bit formats
        cafFormat.mFormatFlags &= ~kAudioFormatFlagIsNonInterleaved;
        
        // Ensure proper byte calculations for non-32-bit formats
        if (cafFormat.mBytesPerFrame == 0) {
            cafFormat.mBytesPerFrame = cafFormat.mChannelsPerFrame * (cafFormat.mBitsPerChannel / 8);
        }
        if (cafFormat.mFramesPerPacket == 0) {
            cafFormat.mFramesPerPacket = 1;
        }
        if (cafFormat.mBytesPerPacket == 0) {
            cafFormat.mBytesPerPacket = cafFormat.mBytesPerFrame * cafFormat.mFramesPerPacket;
        }
    }
    
    NSLog(@"🎵 [NATIVE] CAF format (minimal changes): %.0f Hz, %d channels, %d bits, flags: 0x%x, BytesPerFrame: %d", 
          cafFormat.mSampleRate, cafFormat.mChannelsPerFrame, cafFormat.mBitsPerChannel, cafFormat.mFormatFlags, cafFormat.mBytesPerFrame);
    
    // DO NOT override sample rate - use the corrected one from g_audioFormat (which may have been updated based on actual data)
    // cafFormat.mSampleRate is already set to g_audioFormat.mSampleRate from line 147
    
    NSLog(@"🎵 [NATIVE] Creating CAF with normalized format: %.0f Hz, %d channels, %d bits, flags: 0x%x", 
          cafFormat.mSampleRate, cafFormat.mChannelsPerFrame, cafFormat.mBitsPerChannel, cafFormat.mFormatFlags);
    
    // Create CAF file with normalized format
    OSStatus status = AudioFileCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:filePath],
                                           kAudioFileCAFType,
                                           &cafFormat,
                                           kAudioFileFlags_EraseFile,
                                           &g_audioFile);
    
    if (status != noErr) {
        // If CAF fails, try WAV as fallback
        NSLog(@"❌ [NATIVE] CAF failed (%d), trying WAV format", (int)status);
        
        // WAV format - normalize format flags for proper file creation
        AudioStreamBasicDescription wavFormat = g_audioFormat;
        wavFormat.mFormatID = kAudioFormatLinearPCM;
        
        // For 32-bit audio in WAV fallback, convert to 32-bit float for compatibility
        if (wavFormat.mBitsPerChannel == 32) {
            // Convert to 32-bit float format for WAV compatibility
            wavFormat.mBitsPerChannel = 32;
            wavFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
            
            // CRITICAL: Ensure proper byte calculations for 32-bit float in WAV
            wavFormat.mBytesPerFrame = wavFormat.mChannelsPerFrame * (wavFormat.mBitsPerChannel / 8); // 2 * 4 = 8
            wavFormat.mFramesPerPacket = 1;
            wavFormat.mBytesPerPacket = wavFormat.mBytesPerFrame * wavFormat.mFramesPerPacket; // 8 * 1 = 8
            
            // Ensure no conflicting flags are set
            wavFormat.mFormatFlags &= ~(kAudioFormatFlagIsNonInterleaved);
            
            NSLog(@"🎵 [NATIVE] Converting 32-bit int to 32-bit float for WAV compatibility (flags: 0x%x -> 0x%x)", 
                  g_audioFormat.mFormatFlags, wavFormat.mFormatFlags);
            NSLog(@"🎵 [NATIVE] WAV 32-bit float format details: BytesPerFrame=%d, FramesPerPacket=%d, BytesPerPacket=%d, FormatFlags=0x%x", 
                  wavFormat.mBytesPerFrame, wavFormat.mFramesPerPacket, wavFormat.mBytesPerPacket, wavFormat.mFormatFlags);
        } else {
            // For non-32-bit audio, normalize the flags first
            if (wavFormat.mFormatFlags & kAudioFormatFlagIsFloat) {
                // Already float, just ensure packed
                wavFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
            } else if (wavFormat.mBitsPerChannel == 24) {
                // 24-bit: use signed integer
                wavFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
            } else if (wavFormat.mBitsPerChannel == 16) {
                // 16-bit: use signed integer
                wavFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
            } else {
                // Fallback: use signed integer for other bit depths
                wavFormat.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
            }
            
            // Remove any non-interleaved flag which can cause issues with WAV for non-32-bit formats
            wavFormat.mFormatFlags &= ~kAudioFormatFlagIsNonInterleaved;
            
            // Ensure proper byte calculations for non-32-bit formats in WAV
            if (wavFormat.mBytesPerFrame == 0) {
                wavFormat.mBytesPerFrame = wavFormat.mChannelsPerFrame * (wavFormat.mBitsPerChannel / 8);
            }
            if (wavFormat.mFramesPerPacket == 0) {
                wavFormat.mFramesPerPacket = 1;
            }
            if (wavFormat.mBytesPerPacket == 0) {
                wavFormat.mBytesPerPacket = wavFormat.mBytesPerFrame * wavFormat.mFramesPerPacket;
            }
        }
        
        // DO NOT override sample rate - use the corrected one from g_audioFormat (which may have been updated based on actual data)
        // wavFormat.mSampleRate is already set to g_audioFormat.mSampleRate from line 245
        
        NSLog(@"🎵 [NATIVE] WAV fallback normalized format: %.0f Hz, %d channels, %d bits, flags: 0x%x", 
              wavFormat.mSampleRate, wavFormat.mChannelsPerFrame, wavFormat.mBitsPerChannel, wavFormat.mFormatFlags);
        
        // Update filename to .wav
        NSString* wavFilePath = [filePath stringByReplacingOccurrencesOfString:@".caf" withString:@".wav"];
        
        status = AudioFileCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:wavFilePath],
                                      kAudioFileWAVEType,
                                      &wavFormat,
                                      kAudioFileFlags_EraseFile,
                                      &g_audioFile);
        
        if (status == noErr) {
            // Update the file path to the new WAV file
            g_audioFilePath = [wavFilePath UTF8String];
            NSLog(@"✅ [NATIVE] Created WAV fallback file: %@", wavFilePath);
        } else {
            NSLog(@"❌ [NATIVE] Both CAF and WAV failed: %d", (int)status);
            return false;
        }
    } else {
        // CAF succeeded, update file path
        g_audioFilePath = [filePath UTF8String];
        NSLog(@"✅ [NATIVE] CAF audio file created: %@", filePath);
    }
    
    g_audioFileInitialized = true;
    
    return true;
}

// Helper function to close audio file
static void closeAudioFile() {
    if (g_audioFile) {
        AudioFileClose(g_audioFile);
        g_audioFile = nullptr;
    }
    
    g_audioFileInitialized = false;
    g_formatDetected = false;  // Reset format detection for next recording
    
    // Reset format structures
    memset(&g_sourceFormat, 0, sizeof(AudioStreamBasicDescription));
    memset(&g_fileFormat, 0, sizeof(AudioStreamBasicDescription));
    memset(&g_audioFormat, 0, sizeof(AudioStreamBasicDescription));
    
    NSLog(@"✅ [NATIVE] Audio file closed: %s", g_audioFilePath.c_str());
}

// Audio callback function
static void audioCallback(CMSampleBufferRef sampleBuffer) {
    static int callbackCount = 0;
    callbackCount++;
    
    
    // Initialize audio file only once on first callback, but after format detection
    // Skip file initialization if streaming-only mode
    if (!g_audioFileInitialized) {
        
        // First, detect the format from this sample (needed for both file recording and streaming)
        CMFormatDescriptionRef formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer);
        if (formatDesc) {
            const AudioStreamBasicDescription* sourceFormat = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc);
            if (sourceFormat) {
                // Store the source format and use it directly - no conversion!
                g_sourceFormat = *sourceFormat;
                g_fileFormat = *sourceFormat;  // Same as source - no conversion
                g_audioFormat = *sourceFormat; // Use original format directly
                
                NSLog(@"🎵 [NATIVE] ✅ DETECTED FORMAT: %.0f Hz, %d channels, %d bits, flags: 0x%x", 
                      g_audioFormat.mSampleRate, g_audioFormat.mChannelsPerFrame, g_audioFormat.mBitsPerChannel, g_audioFormat.mFormatFlags);
                NSLog(@"🎵 [NATIVE] Original byte calculations: BytesPerFrame=%d, FramesPerPacket=%d, BytesPerPacket=%d", 
                      g_audioFormat.mBytesPerFrame, g_audioFormat.mFramesPerPacket, g_audioFormat.mBytesPerPacket);
                
                // CRITICAL FIX: ScreenCaptureKit sometimes reports wrong byte calculations for 32-bit audio
                // Override with correct calculations for 32-bit stereo
                if (g_audioFormat.mBitsPerChannel == 32 && g_audioFormat.mChannelsPerFrame == 2) {
                    g_audioFormat.mBytesPerFrame = 8;  // 2 channels * 4 bytes = 8 bytes per frame
                    g_audioFormat.mFramesPerPacket = 1;
                    g_audioFormat.mBytesPerPacket = 8; // 8 bytes per frame * 1 frame per packet = 8 bytes per packet
                    NSLog(@"🎵 [NATIVE] FIXED byte calculations for 32-bit stereo: BytesPerFrame=%d, FramesPerPacket=%d, BytesPerPacket=%d", 
                          g_audioFormat.mBytesPerFrame, g_audioFormat.mFramesPerPacket, g_audioFormat.mBytesPerPacket);
                }
                
                NSLog(@"🎵 [NATIVE] CRITICAL: Sample rate being preserved as %.0f Hz", g_audioFormat.mSampleRate);
                
                // Also log timing information
                CMTime presentationTime = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
                CMTime duration = CMSampleBufferGetDuration(sampleBuffer);
                NSLog(@"🎵 [NATIVE] First sample timing: Presentation=%.3f, Duration=%.6f", 
                      CMTimeGetSeconds(presentationTime), CMTimeGetSeconds(duration));
                
                // === TIMING ANALYSIS DIAGNOSTIC TEST ===
                // This is the key diagnostic from the other Claude's analysis!
                CMBlockBufferRef blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer);
                if (blockBuffer) {
                    size_t dataLength = CMBlockBufferGetDataLength(blockBuffer);
                    double durationSeconds = CMTimeGetSeconds(duration);
                    
                    // Calculate actual sample rate from the actual data
                    // For stereo audio: 7680 bytes / 4 bytes per sample = 1920 samples
                    // 1920 samples / 0.020 seconds = 96000 Hz
                    size_t bytesPerSample = 4; // 32-bit
                    size_t numSamples = dataLength / bytesPerSample;
                    double calculatedRate = numSamples / durationSeconds;
                    
                    NSLog(@"=== TIMING ANALYSIS ===");
                    NSLog(@"Data length: %zu bytes", dataLength);
                    NSLog(@"Duration: %.6f seconds", durationSeconds);
                    NSLog(@"Samples: %zu (not frames!)", numSamples);
                    NSLog(@"Calculated sample rate: %.2f Hz", calculatedRate);
                    NSLog(@"Format says: %.0f Hz", g_audioFormat.mSampleRate);
                    NSLog(@"Ratio: %.4f", calculatedRate / g_audioFormat.mSampleRate);
                    NSLog(@"======================");
                    
                    // DO NOT update the sample rate - the reported rate is correct!
                    // The calculated rate is per-sample (not per-channel), so it's double the actual rate
                    NSLog(@"ℹ️ [NATIVE] Sample rate is correct: %.0f Hz (calculated %.2f Hz includes all channels)", 
                          g_audioFormat.mSampleRate, calculatedRate);
                }
                
                g_formatDetected = true;
            } else {
                NSLog(@"❌ [NATIVE] Failed to get stream description from format descriptor");
            }
        } else {
            NSLog(@"❌ [NATIVE] Failed to get format description from sample buffer");
        }
        
        // Only initialize audio file if NOT in streaming-only mode
        if (!g_streamingOnly) {
            if (!initializeAudioFile()) {
                NSLog(@"❌ [NATIVE] Failed to initialize audio file");
                return;
            }
            NSLog(@"🎤 [NATIVE] Audio file initialized, starting continuous recording");
        } else {
            NSLog(@"🎤 [NATIVE] Format detected, streaming-only mode - skipping file initialization");
        }
        
        // Mark as initialized to skip this block next time (for both modes)
        g_audioFileInitialized = true;
    }
    
    // Get audio buffer list from sample buffer
    CMBlockBufferRef blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer);
    if (!blockBuffer) {
        if (callbackCount <= 5) {
            NSLog(@"❌ [NATIVE] No data buffer in sample buffer");
        }
        return;
    }
    
    size_t dataLength = CMBlockBufferGetDataLength(blockBuffer);
    if (dataLength == 0) {
        if (callbackCount <= 5) {
            NSLog(@"🔇 [NATIVE] Empty audio sample buffer");
        }
        return; // No audio data
    }
    
    
    // Log audio format info for debugging (only first few callbacks)
    if (callbackCount <= 5) {
        NSLog(@"🎵 [NATIVE] Audio data length: %zu bytes", dataLength);
    }
    
    // Get audio data
    char* sourceAudioData = nullptr;
    OSStatus status = CMBlockBufferGetDataPointer(blockBuffer, 0, nullptr, nullptr, &sourceAudioData);
    if (status != noErr || !sourceAudioData) {
        if (callbackCount <= 5) {
            NSLog(@"❌ [NATIVE] Failed to get audio data pointer: %d", (int)status);
        }
        return;
    }
    
    // Check if source format is non-interleaved
    bool isNonInterleaved = (g_sourceFormat.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    bool is32BitInt = (g_sourceFormat.mBitsPerChannel == 32) && 
                      (g_sourceFormat.mFormatFlags & kAudioFormatFlagIsSignedInteger);
    
    const char* audioDataToWrite = sourceAudioData;
    UInt32 bytesToWrite = (UInt32)dataLength;
    static char conversionBuffer[1024 * 1024]; // 1MB buffer
    
    if (callbackCount <= 5) {
        NSLog(@"🔍 [PROCESS] NonInterleaved=%d, 32BitInt=%d", isNonInterleaved, is32BitInt);
    }
    
    // STEP 1: Interleave if needed
    if (isNonInterleaved) {
        size_t bufferSize = sizeof(conversionBuffer);
        if (interleaveAudio(sourceAudioData, dataLength, conversionBuffer, bufferSize, 
                           g_sourceFormat.mChannelsPerFrame, 4)) {
            audioDataToWrite = conversionBuffer;
            bytesToWrite = (UInt32)bufferSize;
            if (callbackCount <= 5) {
                NSLog(@"✅ [INTERLEAVE] Converted non-interleaved to interleaved");
            }
        } else {
            NSLog(@"❌ [INTERLEAVE] Failed to interleave audio");
            return;
        }
    }
    
    // STEP 2: Convert 32-bit int to 32-bit float if needed
    if (is32BitInt) {
        static char floatBuffer[1024 * 1024];
        size_t floatBufferSize = sizeof(floatBuffer);
        if (convertInt32ToFloat(audioDataToWrite, bytesToWrite, floatBuffer, floatBufferSize)) {
            audioDataToWrite = floatBuffer;
            bytesToWrite = (UInt32)floatBufferSize;
            if (callbackCount <= 5) {
                NSLog(@"✅ [CONVERT] Converted 32-bit int to 32-bit float");
            }
        } else {
            NSLog(@"❌ [CONVERT] Failed to convert to float");
            return;
        }
    }
    
    // Write audio data to file (skip if streaming-only mode)
    if (!g_streamingOnly) {
        if (callbackCount <= 5) {
            NSLog(@"📝 [WRITE] Writing %u bytes to file", bytesToWrite);
        }
        
        if (g_audioFile) {
            // Get current file position for proper sequential writing
            SInt64 filePosition = 0;
            UInt32 size = sizeof(filePosition);
            OSStatus status = AudioFileGetProperty(g_audioFile, kAudioFilePropertyAudioDataByteCount, &size, &filePosition);
            if (status != noErr) {
                NSLog(@"❌ [NATIVE] Failed to get audio file position: %d", (int)status);
                return;
            }
            
            // Write the audio data (converted if necessary)
            status = AudioFileWriteBytes(g_audioFile, false, filePosition, &bytesToWrite, audioDataToWrite);
            
            if (status != noErr) {
                // Get file format for debugging
                AudioStreamBasicDescription fileFormat;
                UInt32 formatSize = sizeof(fileFormat);
                AudioFileGetProperty(g_audioFile, kAudioFilePropertyDataFormat, &formatSize, &fileFormat);
                NSLog(@"❌ [NATIVE] Failed to write audio bytes: %d (bytes: %u, format: %.0fHz, %dch, %d bits)", (int)status, bytesToWrite, fileFormat.mSampleRate, fileFormat.mChannelsPerFrame, fileFormat.mBitsPerChannel);
                return;
            }
            
        } else {
            NSLog(@"❌ [NATIVE] Audio file not initialized");
            return;
        }
        
    } else {
        // Streaming-only mode: skip file writing but continue to streaming callback
    }
    
    uint64_t sckNowNs = SaysoHostNowNs();
    uint64_t sckStampNs = 0;
    const bool sckStampMeasured = SaysoHostNsFromCMTime(CMSampleBufferGetPresentationTimeStamp(sampleBuffer), sckNowNs, sckStampNs);
    if (!sckStampMeasured) {
        const uint32_t bytesPerFrame = g_audioFormat.mBytesPerFrame ? g_audioFormat.mBytesPerFrame : 1;
        sckStampNs = SaysoEstimateStampNs(sckNowNs, bytesToWrite / bytesPerFrame, g_audioFormat.mSampleRate);
    }

    // Hand the chunk to the JS thread (dropped inside the post if no callback is set).
    if (SaysoSystemAudioWanted()) {
        StreamingData* data = new StreamingData();
        data->audioData.assign(audioDataToWrite, audioDataToWrite + bytesToWrite);
        data->sampleRate = g_audioFormat.mSampleRate;
        data->channels = g_audioFormat.mChannelsPerFrame;
        data->bitDepth = g_audioFormat.mBitsPerChannel;
        data->isFloat = (g_audioFormat.mFormatFlags & kAudioFormatFlagIsFloat) != 0;
        data->hostTimeNs = sckStampNs;
        SaysoPostSystemAudio(data, sckStampMeasured);
    }
}

// ScreenCaptureKit delegate
@interface AudioCaptureDelegate : NSObject <SCStreamDelegate, SCStreamOutput>
@property (nonatomic, copy) void (^audioCallback)(CMSampleBufferRef);
@end

@implementation AudioCaptureDelegate

- (void)stream:(SCStream *)stream 
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer 
    ofType:(SCStreamOutputType)type {
    if (type == SCStreamOutputTypeAudio) {
        if (stream != g_stream) {
            // Buffer from a stream that isn't the published pipeline (orphaned late start, or a
            // stream mid-teardown) — drop rather than contaminate the active session (SAYSO-355).
            return;
        }
        // Record actual start time at the first audio buffer
        if (g_actualStartMs == 0.0) {
            g_actualStartMs = (double)SaysoNowMs();
        }
        if (self.audioCallback) {
            self.audioCallback(sampleBuffer);
        }
    } else {
        // Non-audio buffers are less common, so log them all
        NSLog(@"🎤 [NATIVE] Received non-audio sample buffer (type: %ld)", (long)type);
    }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    if (error) {
        NSLog(@"❌ [NATIVE] Stream stopped with error: %@", error.localizedDescription);
    } else {
        NSLog(@"✅ [NATIVE] Stream stopped successfully");
    }
    g_isCapturing = false;
}

@end

static AudioCaptureDelegate* g_delegate = nil;

// SAYSO-359: what's currently OUTSTANDING in the SCK start sequence. A blanket 10s timeout only ever
// told us THAT the start hung, never WHERE — this distinguishes "getShareableContent never called
// back" (matches the documented external ScreenCaptureKit/replayd daemon hang) from a hang in
// startCapture, or from a stall in our own synchronous pipeline setup between the two.
//
// Every value names the operation IN FLIGHT when a timeout/cancel catches it, set immediately before
// that operation begins — never a "this step just finished" marker. That uniform convention matters:
// a mid-sequence value that means "completed" rather than "outstanding" (an earlier revision had
// several) is easy to misread under time pressure. It also means only points with real,
// watchdog-observable duration get their own value — filter/config allocation between receiving
// content and building the stream is synchronous, in-process, sub-microsecond, and genuinely cannot
// be caught mid-flight, so it doesn't get one; `addStreamOutput` does, since unlike the allocations
// around it, it plausibly performs real work.
enum class SckStartStage {
    not_started,
    getting_shareable_content,  // outstanding: async getShareableContentWithCompletionHandler
    adding_stream_output,       // outstanding: filter/config/SCStream build through addStreamOutput
    starting_capture,           // outstanding: async startCaptureWithCompletionHandler
    building_tap,
};

// snake_case to match the lifecycle-event convention (docs/NATIVE_AUDIO_CONTRACT.md) and the existing
// `stage=shareable_content` at the late-callback-ignored site below, which now reuses this directly
// instead of a second, independently-spelled literal.
static const char* SckStartStageName(SckStartStage stage) {
    switch (stage) {
        case SckStartStage::not_started: return "not_started";
        case SckStartStage::getting_shareable_content: return "getting_shareable_content";
        case SckStartStage::adding_stream_output: return "adding_stream_output";
        case SckStartStage::starting_capture: return "starting_capture";
        case SckStartStage::building_tap: return "building_tap";
    }
    return "unknown";
}

// ScreenCaptureKit async start: Promise settled on libuv thread when addStreamOutput / startCapture completes.
// Settlement is generation-guarded and settle-once: the SCK completion blocks, the watchdog timeout and
// stop-cancel all race to settle the same start, and every loser must become a harmless no-op — never a
// double-settle and never a write into a freed PendingSckStart (SAYSO-355; UAF discipline per SAYSO-349).
// Blocks capture the generation VALUE, never the pending pointer, so a late callback can outlive the
// struct safely.
struct PendingSckStart {
    uv_async_t async;
    Nan::Persistent<v8::Promise::Resolver> resolver;
    uint64_t generation;
    bool settled;   // guarded by g_sckStartMutex
    bool reject;
    std::string message;
    SckStartStage stage;   // guarded by g_sckStartMutex; SAYSO-359
};

static PendingSckStart* g_sckStartPending = nullptr;
static std::mutex g_sckStartMutex;             // guards g_sckStartPending + settled transitions
static uint64_t g_sckStartNextGeneration = 0;  // bumped per start (JS thread only)

// Async system-audio stop: JS Promise resolves on libuv thread after SCK stopCapture completes.
struct PendingSckStop {
    uv_async_t async;
    std::list<Nan::Persistent<v8::Promise::Resolver>> resolvers;
    std::string savedFilePath;
    bool hasFilePath;
    double actualStartMsCopy;
    bool hasActualStartMs;
    bool stopFailed;
    std::string stopErrorDescription;
    uint64_t callbackEpoch;   // g_sckCallbackEpoch when the stop began
};

static PendingSckStop* g_sckStopPending = nullptr;
// Bumped by every SetStreamingCallback (JS thread only), so a stop's settle can tell whether JS has
// installed a callback for a new session since the stop began.
static uint64_t g_sckCallbackEpoch = 0;

static Local<Promise> MakeRejectedPromise(Isolate* isolate, const char* msg) {
    Local<Context> context = isolate->GetCurrentContext();
    MaybeLocal<Promise::Resolver> maybe = Promise::Resolver::New(context);
    if (maybe.IsEmpty()) {
        return Local<Promise>();
    }
    Local<Promise::Resolver> resolver = maybe.ToLocalChecked();
    resolver->Reject(context, Nan::Error(msg)).Check();
    return resolver->GetPromise();
}

static void SckStartSettledCb(uv_async_t* handle) {
    PendingSckStart* p = static_cast<PendingSckStart*>(handle->data);
    if (!p) {
        return;
    }
    {
        std::lock_guard<std::mutex> lk(g_sckStartMutex);
        if (g_sckStartPending == p) {
            g_sckStartPending = nullptr;
        }
    }

    Nan::HandleScope scope;
    Isolate* isolate = Isolate::GetCurrent();
    Local<Context> context = isolate->GetCurrentContext();
    Local<Promise::Resolver> res = Nan::New(p->resolver);
    p->resolver.Reset();

    if (p->reject) {
        const char* m = p->message.empty() ? "System audio capture failed" : p->message.c_str();
        res->Reject(context, Nan::Error(m)).Check();
    } else {
        res->Resolve(context, Nan::True()).Check();
    }

    uv_close(reinterpret_cast<uv_handle_t*>(handle), [](uv_handle_t* h) {
        PendingSckStart* self = static_cast<PendingSckStart*>(h->data);
        delete self;
    });
}

// Settle the pending SCK start for `generation` exactly once. Returns false when that start is no
// longer current (already settled by a competing path, superseded, or gone) — callers must treat
// false as "you were abandoned": clean up anything created locally and touch no globals.
static bool SettleSckStartForGeneration(uint64_t generation, bool reject, const std::string& message) {
    PendingSckStart* winner = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_sckStartMutex);
        if (!g_sckStartPending || g_sckStartPending->generation != generation || g_sckStartPending->settled) {
            return false;
        }
        g_sckStartPending->settled = true;
        winner = g_sckStartPending;
        winner->reject = reject;
        winner->message = message;
    }
    // Safe outside the lock: only the single winner ever sends on this handle, and deletion happens
    // strictly after SckStartSettledCb consumes this send on the JS thread.
    uv_async_send(&winner->async);
    return true;
}

// True when the start identified by `generation` has been abandoned (timed out, canceled, superseded).
static bool SckStartAbandoned(uint64_t generation) {
    std::lock_guard<std::mutex> lk(g_sckStartMutex);
    return !g_sckStartPending || g_sckStartPending->generation != generation || g_sckStartPending->settled;
}

// SAYSO-359: advance the stage marker for `generation`. A no-op for an abandoned/superseded/already-
// settled generation — never touches a newer start's stage, mirroring SckStartAbandoned's guard.
static void SckStartAdvanceStage(uint64_t generation, SckStartStage stage) {
    std::lock_guard<std::mutex> lk(g_sckStartMutex);
    if (g_sckStartPending && g_sckStartPending->generation == generation && !g_sckStartPending->settled) {
        g_sckStartPending->stage = stage;
    }
}

// Peek the current stage for `generation` (NotStarted if it's no longer the pending start). Used to
// enrich a message that must be built *before* calling SettleSckStartForGeneration — the watchdog and
// stop-cancel paths, which fire asynchronously and otherwise have no idea which stage was in flight.
static SckStartStage SckStartPeekStage(uint64_t generation) {
    std::lock_guard<std::mutex> lk(g_sckStartMutex);
    if (g_sckStartPending && g_sckStartPending->generation == generation) {
        return g_sckStartPending->stage;
    }
    return SckStartStage::not_started;
}

static void SckStopSettledCb(uv_async_t* handle) {
    PendingSckStop* p = static_cast<PendingSckStop*>(handle->data);
    if (!p) {
        return;
    }
    g_sckStopPending = nullptr;
    // Before the promise resolves, so JS sees the same order as when this ran in the SCK completion.
    // Skipped if JS set a callback after the stop began: that one belongs to the next session.
    if (g_sckCallbackEpoch == p->callbackEpoch) {
        g_streamingCallback.Reset();
        SaysoAudioPipeClose(g_sckAudioPipe);
    }

    Nan::HandleScope scope;
    Isolate* isolate = Isolate::GetCurrent();
    Local<Context> context = isolate->GetCurrentContext();

    Local<Object> result = Nan::New<Object>();
    Nan::Set(result, Nan::New("success").ToLocalChecked(), Nan::New<v8::Boolean>(!p->stopFailed));
    if (p->hasFilePath) {
        Nan::Set(result, Nan::New("filePath").ToLocalChecked(),
                 Nan::New<String>(p->savedFilePath.c_str()).ToLocalChecked());
    } else {
        Nan::Set(result, Nan::New("filePath").ToLocalChecked(), Nan::Null());
    }
    if (p->hasActualStartMs) {
        Nan::Set(result, Nan::New("actualStartMs").ToLocalChecked(), Nan::New<Number>(p->actualStartMsCopy));
    } else {
        Nan::Set(result, Nan::New("actualStartMs").ToLocalChecked(), Nan::Null());
    }
    if (p->stopFailed && !p->stopErrorDescription.empty()) {
        Nan::Set(result, Nan::New("error").ToLocalChecked(),
                 Nan::New<String>(p->stopErrorDescription.c_str()).ToLocalChecked());
    }

    for (auto& pers : p->resolvers) {
        Local<Promise::Resolver> res = Nan::New(pers);
        if (!res.IsEmpty()) {
            res->Resolve(context, result).Check();
        }
        pers.Reset();
    }
    p->resolvers.clear();

    uv_close(reinterpret_cast<uv_handle_t*>(handle), [](uv_handle_t* h) {
        PendingSckStop* self = static_cast<PendingSckStop*>(h->data);
        delete self;
    });
}

static NSString* SaysoCopyAudioDeviceName(AudioDeviceID deviceID) {
    if (deviceID == kAudioObjectUnknown) {
        return @"(unknown)";
    }
    CFStringRef nameRef = nullptr;
    UInt32 dataSize = sizeof(nameRef);
    AudioObjectPropertyAddress pa = {
        kAudioObjectPropertyName,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(deviceID, &pa, 0, nullptr, &dataSize, &nameRef);
    if (st != noErr || nameRef == nullptr) {
        return [NSString stringWithFormat:@"device %u", (unsigned)deviceID];
    }
    NSString* s = [NSString stringWithString:(__bridge NSString*)nameRef];
    CFRelease(nameRef);
    return s;
}

static NSString* SaysoCopyAudioDeviceUID(AudioDeviceID deviceID) {
    if (deviceID == kAudioObjectUnknown) {
        return nil;
    }
    CFStringRef uidRef = nullptr;
    UInt32 dataSize = sizeof(uidRef);
    AudioObjectPropertyAddress pa = {
        kAudioDevicePropertyDeviceUID,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(deviceID, &pa, 0, nullptr, &dataSize, &uidRef);
    if (st != noErr || uidRef == nullptr) {
        return nil;
    }
    NSString* s = [NSString stringWithString:(__bridge NSString*)uidRef];
    CFRelease(uidRef);
    return s;
}

static AudioDeviceID SaysoGetCurrentDefaultInputDeviceID() {
    AudioDeviceID dev = kAudioObjectUnknown;
    UInt32 sz = sizeof(dev);
    AudioObjectPropertyAddress pa = {
        kAudioHardwarePropertyDefaultInputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &pa, 0, nullptr, &sz, &dev) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev;
}

// SAYSO-353: wall-clock milliseconds, used to enforce the mic-route-recovery backoff ceiling
// (dispatch_time deltas alone can't express "give up 30s after the ORIGINAL failure" across a
// chain of independently-scheduled dispatch_after calls).
static int64_t SaysoNowMs() {
    return (int64_t)([[NSDate date] timeIntervalSince1970] * 1000.0);
}

// SAYSO-353: true if `deviceID` is a Bluetooth device (HFP mic/headset). The removal-path settle
// delay only applies when leaving Bluetooth — the HFP teardown continues in the background for a
// few hundred ms after the HAL default has already flipped to the fallback device, and a fresh
// engine can transiently fail to get tap buffers during that window even though it's not bound to
// the Bluetooth device at all. Wired/built-in transitions don't have this failure mode.
static bool SaysoIsBluetoothInputDevice(AudioDeviceID deviceID) {
    if (deviceID == kAudioObjectUnknown) {
        return false;
    }
    UInt32 transportType = 0;
    UInt32 sz = sizeof(transportType);
    AudioObjectPropertyAddress pa = {
        kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(deviceID, &pa, 0, nullptr, &sz, &transportType) != noErr) {
        // SAYSO-353 review finding: fail toward the safer assumption. A query failure here usually
        // means the device has already vanished from the HAL's object registry — exactly what
        // happens when a Bluetooth device is mid-disconnect, i.e. precisely the case this widened
        // timing exists for. Treating "can't tell" as "not Bluetooth" would silently fall back to
        // the un-widened path in the scenario most likely to need the wider one. Worst case for a
        // wired device that happens to vanish (e.g. USB unplug) is a slightly longer, still-correct
        // wait, not an incorrect one.
        return true;
    }
    return transportType == kAudioDeviceTransportTypeBluetooth ||
           transportType == kAudioDeviceTransportTypeBluetoothLE;
}

// ─── SAYSO-431: HAL property readers for mic diagnostics ─────────────────────
// All of these are safe off the main thread and allocate no autoreleased objects (CF only), so they
// can run on a plain GCD queue. Every read checks AudioObjectHasProperty first: a device that doesn't
// implement a property (most have no input-scope volume on element 0, Bluetooth HFP has no mute)
// reports "unknown", never a stale or zeroed value.

// Transport as a short token. Raw FourCCs rather than the SDK constants so this compiles against
// SDKs predating Continuity Capture (iPhone as a mic — a real route for a sales agent).
static const char* SaysoTransportTypeName(UInt32 transport) {
    switch (transport) {
        case 'bltn': return "built_in";
        case 'blue': return "bluetooth";
        case 'blea': return "bluetooth_le";
        case 'usb ': return "usb";
        case 'virt': return "virtual";
        case 'grup': return "aggregate";
        case 'fgrp': return "auto_aggregate";
        case 'hdmi': return "hdmi";
        case 'dprt': return "displayport";
        case 'airp': return "airplay";
        case 'thun': return "thunderbolt";
        case 'pci ': return "pci";
        case '1394': return "firewire";
        case 'eavb': return "avb";
        case 'ccwd': return "continuity_wired";
        case 'ccwl': return "continuity_wireless";
        case 0: return "unknown";
        default: return "other";
    }
}

static bool SaysoReadHalPod(AudioObjectID object, AudioObjectPropertySelector selector,
                            AudioObjectPropertyScope scope, AudioObjectPropertyElement element,
                            void* out, UInt32 size) {
    if (object == kAudioObjectUnknown) {
        return false;
    }
    AudioObjectPropertyAddress pa = { selector, scope, element };
    if (!AudioObjectHasProperty(object, &pa)) {
        return false;
    }
    UInt32 sz = size;
    return AudioObjectGetPropertyData(object, &pa, 0, nullptr, &sz, out) == noErr && sz == size;
}

static bool SaysoReadHalString(AudioObjectID object, AudioObjectPropertySelector selector, std::string& out) {
    CFStringRef ref = nullptr;
    if (!SaysoReadHalPod(object, selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain,
                         &ref, sizeof(ref)) || !ref) {
        return false;
    }
    char buf[512];
    bool ok = CFStringGetCString(ref, buf, sizeof(buf), kCFStringEncodingUTF8);
    CFRelease(ref);
    if (ok) {
        out = buf;
    }
    return ok;
}

static int SaysoReadInputChannelCount(AudioObjectID device) {
    AudioObjectPropertyAddress pa = {
        kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain
    };
    if (device == kAudioObjectUnknown || !AudioObjectHasProperty(device, &pa)) {
        return -1;
    }
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(device, &pa, 0, nullptr, &size) != noErr || size < sizeof(AudioBufferList)) {
        return -1;
    }
    std::vector<uint8_t> storage(size);
    AudioBufferList* abl = reinterpret_cast<AudioBufferList*>(storage.data());
    if (AudioObjectGetPropertyData(device, &pa, 0, nullptr, &size, abl) != noErr) {
        return -1;
    }
    int channels = 0;
    for (UInt32 i = 0; i < abl->mNumberBuffers; i++) {
        channels += (int)abl->mBuffers[i].mNumberChannels;
    }
    return channels;
}

// Input-scope scalar on the main element, falling back to channel 1 — most built-in and USB mics
// only expose per-channel controls.
static bool SaysoReadInputScalar(AudioObjectID device, AudioObjectPropertySelector selector, void* out, UInt32 size) {
    return SaysoReadHalPod(device, selector, kAudioObjectPropertyScopeInput, kAudioObjectPropertyElementMain, out, size) ||
           SaysoReadHalPod(device, selector, kAudioObjectPropertyScopeInput, 1, out, size);
}

struct SaysoMicDeviceSnapshot {
    AudioDeviceID id = kAudioObjectUnknown;
    bool hasName = false;
    std::string name;
    bool hasUid = false;
    std::string uid;
    UInt32 transport = 0;
    Float64 nominalSampleRate = -1;
    int inputChannels = -1;
    int isAlive = -1;            // -1 unknown, else 0/1
    int isRunningSomewhere = -1;
    bool hasHogPid = false;
    pid_t hogPid = -1;
    int muted = -1;
    Float32 volume = -1;          // -1 unknown
};

static SaysoMicDeviceSnapshot SaysoSnapshotMicDevice(AudioDeviceID device) {
    SaysoMicDeviceSnapshot snap;
    snap.id = device;
    if (device == kAudioObjectUnknown) {
        return snap;
    }
    snap.hasName = SaysoReadHalString(device, kAudioObjectPropertyName, snap.name);
    snap.hasUid = SaysoReadHalString(device, kAudioDevicePropertyDeviceUID, snap.uid);
    SaysoReadHalPod(device, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain, &snap.transport, sizeof(snap.transport));
    SaysoReadHalPod(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain, &snap.nominalSampleRate, sizeof(snap.nominalSampleRate));
    snap.inputChannels = SaysoReadInputChannelCount(device);
    UInt32 flag = 0;
    if (SaysoReadHalPod(device, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal,
                        kAudioObjectPropertyElementMain, &flag, sizeof(flag))) {
        snap.isAlive = flag ? 1 : 0;
    }
    if (SaysoReadHalPod(device, kAudioDevicePropertyDeviceIsRunningSomewhere, kAudioObjectPropertyScopeGlobal,
                        kAudioObjectPropertyElementMain, &flag, sizeof(flag))) {
        snap.isRunningSomewhere = flag ? 1 : 0;
    }
    snap.hasHogPid = SaysoReadHalPod(device, kAudioDevicePropertyHogMode, kAudioObjectPropertyScopeGlobal,
                                     kAudioObjectPropertyElementMain, &snap.hogPid, sizeof(snap.hogPid));
    if (SaysoReadInputScalar(device, kAudioDevicePropertyMute, &flag, sizeof(flag))) {
        snap.muted = flag ? 1 : 0;
    }
    SaysoReadInputScalar(device, kAudioDevicePropertyVolumeScalar, &snap.volume, sizeof(snap.volume));
    return snap;
}

// Lifecycle events are `key=value` lines; a device name with a quote or newline would break parsing.
static std::string SaysoEventSafe(const char* value) {
    std::string out = value ? value : "";
    for (char& c : out) {
        if (c == '"' || c == '\n' || c == '\r') {
            c = '\'';
        }
    }
    return out;
}

static OSStatus SaysoDefaultInputDeviceListenerProc(AudioObjectID /*inObjectID*/,
                                                    UInt32 inNumberAddresses,
                                                    const AudioObjectPropertyAddress* inAddresses,
                                                    void* /*inClientData*/) {
    for (UInt32 i = 0; i < inNumberAddresses; i++) {
        if (inAddresses[i].mSelector != kAudioHardwarePropertyDefaultInputDevice) {
            continue;
        }

        AudioDeviceID newDevice = kAudioObjectUnknown;
        UInt32 size = sizeof(newDevice);
        AudioObjectPropertyAddress pa = {
            kAudioHardwarePropertyDefaultInputDevice,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain
        };
        OSStatus err = AudioObjectGetPropertyData(kAudioObjectSystemObject, &pa, 0, nullptr, &size, &newDevice);
        if (err != noErr) {
            NSLog(@"🔊 [NATIVE] Default input listener: failed to read new default device (err=%d)", (int)err);
            continue;
        }

        AudioDeviceID previous = g_lastKnownDefaultInputDevice;
        g_lastKnownDefaultInputDevice = newDevice;
        g_micLastDefaultInputChangeMs.store(SaysoRealtimeNowMs());

        dispatch_async(dispatch_get_main_queue(), ^{
            NSString* prevName = SaysoCopyAudioDeviceName(previous);
            NSString* newName = SaysoCopyAudioDeviceName(newDevice);
            NSString* newUid = SaysoCopyAudioDeviceUID(newDevice);
            NSLog(@"🔊 [NATIVE] Default INPUT changed: %u \"%@\" -> %u \"%@\" uid=\"%@\" | Sayso micCaptureActive=%s",
                  (unsigned)previous, prevName,
                  (unsigned)newDevice, newName,
                  newUid ? newUid : @"(nil)",
                  g_isMicCapturing ? "YES" : "NO");
            // SAYSO-431: the NSLog above only reaches the unified log; this reaches the packaged log file.
            UInt32 prevTransport = 0;
            UInt32 newTransport = 0;
            SaysoReadHalPod(previous, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal,
                            kAudioObjectPropertyElementMain, &prevTransport, sizeof(prevTransport));
            SaysoReadHalPod(newDevice, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal,
                            kAudioObjectPropertyElementMain, &newTransport, sizeof(newTransport));
            EmitLifecycleEvent(std::string("mic_default_input_changed from=\"") + SaysoEventSafe([prevName UTF8String]) +
                               "\" from_transport=" + SaysoTransportTypeName(prevTransport) +
                               " to=\"" + SaysoEventSafe([newName UTF8String]) +
                               "\" to_transport=" + SaysoTransportTypeName(newTransport) +
                               " capturing=" + (g_isMicCapturing ? "1" : "0"));
            if (g_isMicCapturing) {
                SaysoScheduleMicRouteDebouncedRestart();
            }
        });
    }
    return noErr;
}

static void SaysoRegisterDefaultInputDeviceListener() {
    if (g_defaultInputListenerRegistered) {
        return;
    }
    AudioObjectPropertyAddress pa = {
        kAudioHardwarePropertyDefaultInputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectAddPropertyListener(kAudioObjectSystemObject, &pa, SaysoDefaultInputDeviceListenerProc, nullptr);
    if (st != noErr) {
        NSLog(@"❌ [NATIVE] Could not register default-input listener: %d", (int)st);
        return;
    }
    g_defaultInputListenerRegistered = true;

    AudioDeviceID current = kAudioObjectUnknown;
    UInt32 sz = sizeof(current);
    OSStatus q = AudioObjectGetPropertyData(kAudioObjectSystemObject, &pa, 0, nullptr, &sz, &current);
    if (q == noErr) {
        g_lastKnownDefaultInputDevice = current;
        NSString* nm = SaysoCopyAudioDeviceName(current);
        NSString* uid = SaysoCopyAudioDeviceUID(current);
        NSLog(@"🔊 [NATIVE] Default INPUT at init: id=%u name=\"%@\" uid=\"%@\"",
              (unsigned)current, nm, uid ? uid : @"(nil)");
    }
    NSLog(@"✅ [NATIVE] CoreAudio default-input device listener registered");
}

// Initialize the native module
NAN_METHOD(Initialize) {
    
    // Create audio processing queue
    g_audioQueue = dispatch_queue_create("com.sayso.audio", DISPATCH_QUEUE_SERIAL);
    
    // Create delegate
    g_delegate = [[AudioCaptureDelegate alloc] init];

    SaysoRegisterDefaultInputDeviceListener();
    
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// Non-destructive check: returns true if screen recording is already granted.
// Uses CGPreflightScreenCaptureAccess() (macOS 12.3+) — no dialog, no side effects.
NAN_METHOD(CheckScreenRecordingGranted) {
    bool granted = CGPreflightScreenCaptureAccess();
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(granted));
}

// Request screen recording permission.
// CGRequestScreenCaptureAccess() shows the native macOS dialog when the permission is
// "not-determined" (its own "Open System Settings" button leads the user to the right pane).
// Returns true if already granted; false if the dialog was shown or the permission was previously denied.
NAN_METHOD(RequestScreenRecordingPermission) {
    bool granted = CGRequestScreenCaptureAccess();
    NSLog(@"🎤 [NATIVE] RequestScreenRecordingPermission → granted=%d", granted);
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(granted));
}

enum SaysoBackendId { kBackendNone = 0, kBackendSck = 1, kBackendTap = 2 };
static std::atomic<int> g_activeBackend{kBackendNone};
static std::atomic<bool> g_forceScreenCaptureKit{false};

static bool SaysoOSSupportsTap() {
    if (@available(macOS 14.4, *)) {
        return true;
    }
    return false;
}

static bool SaysoShouldUseTap() {
    return SaysoOSSupportsTap() && !g_forceScreenCaptureKit.load(std::memory_order_relaxed);
}

static int64_t SaysoMonotonicMs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

enum class AudioCapturePerm { granted, denied, notDetermined, unknown };

static const char* SaysoAudioCapturePermName(AudioCapturePerm p) {
    switch (p) {
        case AudioCapturePerm::granted: return "granted";
        case AudioCapturePerm::denied: return "denied";
        case AudioCapturePerm::notDetermined: return "not-determined";
        case AudioCapturePerm::unknown: return "unknown";
    }
    return "unknown";
}

typedef int (*SaysoTccPreflightFn)(CFStringRef service, CFDictionaryRef options);
typedef void (*SaysoTccRequestFn)(CFStringRef service, CFDictionaryRef options, void (^callback)(::Boolean granted));
static SaysoTccPreflightFn g_tccPreflight = nullptr;
static SaysoTccRequestFn g_tccRequest = nullptr;

static void SaysoLoadTcc() {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void* handle = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_LAZY);
        if (!handle) {
            NSLog(@"⚠️ [NATIVE] TCC.framework unavailable — audio-capture permission will report 'unknown'");
            return;
        }
        g_tccPreflight = (SaysoTccPreflightFn)dlsym(handle, "TCCAccessPreflight");
        g_tccRequest = (SaysoTccRequestFn)dlsym(handle, "TCCAccessRequest");
        if (!g_tccPreflight || !g_tccRequest) {
            NSLog(@"⚠️ [NATIVE] TCC symbols missing (preflight=%p request=%p)", (void*)g_tccPreflight, (void*)g_tccRequest);
        }
    });
}

static AudioCapturePerm SaysoPreflightAudioCapture() {
    SaysoLoadTcc();
    if (!g_tccPreflight) {
        return AudioCapturePerm::unknown;
    }
    switch (g_tccPreflight(CFSTR("kTCCServiceAudioCapture"), nullptr)) {
        case 0: return AudioCapturePerm::granted;
        case 1: return AudioCapturePerm::denied;
        case 2: return AudioCapturePerm::notDetermined;
        default: return AudioCapturePerm::unknown;
    }
}

struct SaysoTapPipeline {
    AudioObjectID tapID = kAudioObjectUnknown;
    AudioObjectID aggID = kAudioObjectUnknown;
    AudioDeviceIOProcID procID = nullptr;
    AudioObjectID outputDeviceID = kAudioObjectUnknown;
    double outputRate = 0;
    double ioRate = 0;
    AudioStreamBasicDescription format = {};
    bool listenersInstalled = false;
    // How many of the aggregate's input buffers carry the tap (1 if interleaved, else one per
    // channel) and how many channels each carries. The aggregate's main sub-device is the output
    // device, and if that device has its own input (USB headset, AirPods, Loom-style virtual
    // devices) its mic streams come into the IOProc input too, AHEAD of the tap's. Reading every
    // buffer mixed the rep's voice into the prospect stream, so the IO block reads only the LAST
    // tapBufferCount buffers. Worked out from what the IO block receives, never by querying the
    // aggregate's stream layout before AudioDeviceStart: that query left the IOProc never called
    // (SAYSO tap stall, 2026-11-17).
    UInt32 tapBufferCount = 0;
    UInt32 tapChannelsPerBuffer = 0;
};

static dispatch_queue_t g_tapQueue = nullptr;
static dispatch_queue_t g_tapIoQueue = nullptr;
static SaysoTapPipeline g_tap;
static dispatch_source_t g_tapWatchdog = nullptr;
static uint64_t g_tapEvalToken = 0;
static int64_t g_tapNextAutoRetryMs = 0;

static std::atomic<uint64_t> g_tapSession{0};
static std::atomic<bool> g_tapWanted{false};
static std::atomic<bool> g_tapSleeping{false};
static std::atomic<bool> g_tapRecovering{false};
static std::atomic<int64_t> g_tapLastIoMs{0};
static std::atomic<uint64_t> g_tapIoBuffers{0};
static std::atomic<uint64_t> g_tapIoCalls{0};       // raw IO block invocations, for stall reports
static std::atomic<uint32_t> g_tapInputBuffers{0};  // mNumberBuffers last seen by the IO block
static std::atomic<bool> g_tapLayoutBad{false};     // the IO block saw a layout it refused to read
static bool g_tapLayoutReported = false;            // tap queue: layout event emitted for this pipeline
static bool g_tapLayoutFailReported = false;        // tap queue: tap_input_layout_failed sent this session
// Stall handling, all tap queue. A pipeline that never gets an IO callback after AudioDeviceStart
// is rebuilt fast (first start in a process routinely does this, Hestabit's original included).
// Repeated stalls back off instead of tearing the output device down every few seconds: each
// rebuild of the aggregate disturbs the output device, and a tight loop cut playback for every
// app (2026-11-17). There is no backend to fall back to (14.4+ users have no Screen Recording
// grant), so we keep retrying, just slower, and report once.
static int64_t g_tapBuiltMs = 0;           // last successful build
static uint64_t g_tapIoCallsAtBuild = 0;   // g_tapIoCalls snapshot at that build
static int g_tapStallStreak = 0;           // consecutive stalls without a healthy run in between
static int64_t g_tapStallHoldUntilMs = 0;  // no stall recovery before this
// SAYSO-697: a started pipeline that gets no IO holds the output device, and other apps lose their
// sound for as long as it exists. Past the free retries a pipeline that never ran is therefore torn
// down for the wait ("parked", g_tapNextAutoRetryMs) instead of being rebuilt and left up.
static AudioObjectID g_tapParkedOutputID = kAudioObjectUnknown;  // output device we parked on
static bool g_tapStallLoopReported = false;
static const int64_t kTapFirstIoDeadlineMs = 1500;
static const int64_t kTapStallAgeMs = 4000;
static const int64_t kTapHealthyRunMs = 10000;  // IO this long after a build resets the streak
static const int kTapStallFreeRetries = 2;       // streak values recovered immediately
static const int64_t kTapStallMaxHoldMs = 60000;
static std::atomic<uint64_t> g_tapRecoveries{0};
static std::atomic<double> g_tapRate{0};
static std::atomic<int> g_tapChannels{0};

static void SaysoTapEnsureQueues() {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        g_tapQueue = dispatch_queue_create("com.sayso.audio.tap",
            dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
        g_tapIoQueue = dispatch_queue_create("com.sayso.audio.tap.io",
            dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    });
}

static AudioObjectID SaysoGetDefaultOutputDeviceID() {
    AudioObjectID dev = kAudioObjectUnknown;
    UInt32 sz = sizeof(dev);
    AudioObjectPropertyAddress pa = {
        kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &pa, 0, nullptr, &sz, &dev) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev;
}

static double SaysoReadNominalRate(AudioObjectID device) {
    Float64 rate = 0;
    SaysoReadHalPod(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain, &rate, sizeof(rate));
    return rate;
}

static bool SaysoReadTapFormat(AudioObjectID tap, AudioStreamBasicDescription& out) {
    AudioObjectPropertyAddress pa = {
        kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    UInt32 sz = sizeof(out);
    return AudioObjectGetPropertyData(tap, &pa, 0, nullptr, &sz, &out) == noErr && sz == sizeof(out);
}

// IO queue. Reads only the tap's buffers (the last tapCount of the input list, see
// SaysoTapPipeline::tapBufferCount) and hands them to the same pipe ScreenCaptureKit uses, so JS
// sees one system-audio stream whichever backend runs.
static void SaysoTapHandleInput(const AudioBufferList* abl, double sampleRate, UInt32 tapCount,
                                UInt32 tapChannelsPerBuffer, const AudioTimeStamp* inputTime) {
    if (!abl || tapCount == 0) {
        return;
    }
    g_tapInputBuffers.store(abl->mNumberBuffers, std::memory_order_relaxed);
    if (abl->mNumberBuffers < tapCount) {
        g_tapLayoutBad.store(true, std::memory_order_relaxed);
        return;
    }
    const UInt32 tapFirst = abl->mNumberBuffers - tapCount;
    const AudioBuffer* tap = &abl->mBuffers[tapFirst];
    for (UInt32 i = 0; i < tapCount; i++) {
        if (tap[i].mNumberChannels != tapChannelsPerBuffer) {
            // Not the shape the tap format promised: refuse rather than risk streaming the rep's
            // mic as prospect audio. Reported once per pipeline by the watchdog.
            g_tapLayoutBad.store(true, std::memory_order_relaxed);
            return;
        }
    }
    // Only now is this callback audio we can use. Stamping earlier made a pipeline whose layout is
    // always rejected look healthy to the stall watchdog: silent, never rebuilt, never reported.
    g_tapLastIoMs.store(SaysoMonotonicMs(), std::memory_order_relaxed);
    g_tapIoBuffers.fetch_add(1, std::memory_order_relaxed);
    if (!SaysoSystemAudioWanted()) {
        return;  // no JS callback and no echo canceller: don't allocate on the IO queue for nothing
    }

    StreamingData* data = new StreamingData();
    if (tapCount == 1) {
        // Interleaved: one buffer carrying every channel.
        if (!tap[0].mData || tap[0].mDataByteSize == 0) {
            delete data;
            return;
        }
        data->channels = (int)std::max<UInt32>(1, tap[0].mNumberChannels);
        data->audioData.assign(static_cast<const char*>(tap[0].mData),
                               static_cast<const char*>(tap[0].mData) + tap[0].mDataByteSize);
    } else {
        // Non-interleaved: one mono buffer per channel (layout checked at build time). Interleave.
        UInt32 minBytes = tap[0].mDataByteSize;
        for (UInt32 i = 1; i < tapCount; i++) {
            minBytes = std::min(minBytes, tap[i].mDataByteSize);
        }
        const size_t frames = minBytes / sizeof(float);
        if (frames == 0) {
            delete data;
            return;
        }
        data->channels = (int)tapCount;
        data->audioData.assign(frames * (size_t)tapCount * sizeof(float), 0);
        float* dst = reinterpret_cast<float*>(data->audioData.data());
        for (UInt32 c = 0; c < tapCount; c++) {
            const float* src = static_cast<const float*>(tap[c].mData);
            if (!src) {
                continue;  // stays silent rather than shifting channels
            }
            for (size_t f = 0; f < frames; f++) {
                dst[f * (size_t)tapCount + c] = src[f];
            }
        }
    }
    data->sampleRate = sampleRate;
    data->bitDepth = 32;
    data->isFloat = true;

    if (g_actualStartMs == 0.0) {
        g_actualStartMs = (double)SaysoRealtimeNowMs();
    }
    uint64_t stampNs = 0;
    const bool measured = SaysoHostNsFromAudioTimeStamp(inputTime, stampNs);
    if (!measured) {
        stampNs = SaysoEstimateStampNs(SaysoHostNowNs(), data->audioData.size() / ((size_t)data->channels * sizeof(float)), sampleRate);
    }
    data->hostTimeNs = stampNs;
    SaysoPostSystemAudio(data, measured);
}

static void SaysoTapScheduleEvaluate(const char* reason);
static void SaysoTapRecover(const std::string& reason, uint64_t session);

static OSStatus SaysoTapPropertyListener(AudioObjectID , UInt32 ,
                                         const AudioObjectPropertyAddress* , void* ) {
    SaysoTapScheduleEvaluate("property_changed");
    return noErr;
}

static OSStatus SaysoDefaultOutputListener(AudioObjectID , UInt32 ,
                                           const AudioObjectPropertyAddress* , void* ) {
    SaysoTapScheduleEvaluate("default_output_changed");
    return noErr;
}

static void SaysoTapListenerAddresses(const SaysoTapPipeline& p, AudioObjectID ids[3], AudioObjectPropertyAddress addrs[3]) {
    ids[0] = p.tapID;
    addrs[0] = { kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    ids[1] = p.outputDeviceID;
    addrs[1] = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    ids[2] = p.aggID;
    addrs[2] = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
}

static void SaysoTapEvaluate(const std::string& reason, uint64_t session) {
    if (session != g_tapSession.load() || !g_tapWanted.load() || g_tapSleeping.load() || g_tapRecovering.load()) {
        return;
    }
    const char* why = nullptr;
    if (g_tap.tapID == kAudioObjectUnknown) {
        // Parked on this same output device: the wait stands. Only a real device change, which
        // may well work, rebuilds early.
        if (g_tapNextAutoRetryMs != 0 && SaysoMonotonicMs() < g_tapNextAutoRetryMs &&
            g_tapParkedOutputID != kAudioObjectUnknown && SaysoGetDefaultOutputDeviceID() == g_tapParkedOutputID) {
            return;
        }
        why = "no_pipeline";
    } else {
        AudioObjectID currentOut = SaysoGetDefaultOutputDeviceID();
        AudioStreamBasicDescription fmt = {};
        if (currentOut != kAudioObjectUnknown && currentOut != g_tap.outputDeviceID) {
            why = "output_device_changed";
        } else if (SaysoReadTapFormat(g_tap.tapID, fmt) &&
                   (fmt.mSampleRate != g_tap.format.mSampleRate || fmt.mChannelsPerFrame != g_tap.format.mChannelsPerFrame)) {
            why = "tap_format_changed";
        } else {
            double rate = SaysoReadNominalRate(g_tap.outputDeviceID);
            double aggRate = SaysoReadNominalRate(g_tap.aggID);
            if (rate > 0 && g_tap.outputRate > 0 && rate != g_tap.outputRate) {
                why = "output_rate_changed";
            } else if (aggRate > 0 && g_tap.ioRate > 0 && aggRate != g_tap.ioRate) {
                why = "aggregate_rate_changed";
            }
        }
    }
    if (why) {
        SaysoTapRecover(std::string(why), session);
    }
}

static void SaysoTapScheduleEvaluate(const char* reason) {
    if (!g_tapWanted.load()) {
        return;
    }
    SaysoTapEnsureQueues();
    std::string r(reason);
    const uint64_t session = g_tapSession.load();
    dispatch_async(g_tapQueue, ^{
        const uint64_t token = ++g_tapEvalToken;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC), g_tapQueue, ^{
            if (token != g_tapEvalToken) {
                return;
            }
            SaysoTapEvaluate(r, session);
        });
    });
}

static void SaysoTapDestroy(SaysoTapPipeline& p) {
    if (p.listenersInstalled) {
        AudioObjectID ids[3];
        AudioObjectPropertyAddress addrs[3];
        SaysoTapListenerAddresses(p, ids, addrs);
        for (int i = 0; i < 3; i++) {
            if (ids[i] != kAudioObjectUnknown) {
                AudioObjectRemovePropertyListener(ids[i], &addrs[i], SaysoTapPropertyListener, nullptr);
            }
        }
        p.listenersInstalled = false;
    }
    if (p.aggID != kAudioObjectUnknown && p.procID) {
        AudioDeviceStop(p.aggID, p.procID);
        AudioDeviceDestroyIOProcID(p.aggID, p.procID);
        p.procID = nullptr;
        dispatch_sync(g_tapIoQueue, ^{});
    }
    if (p.aggID != kAudioObjectUnknown) {
        OSStatus st = AudioHardwareDestroyAggregateDevice(p.aggID);
        if (st != noErr) {
            EmitLifecycleEvent("tap_destroy_aggregate_failed OSStatus=" + std::to_string((int)st));
        }
        p.aggID = kAudioObjectUnknown;
    }
    if (p.tapID != kAudioObjectUnknown) {
        if (@available(macOS 14.2, *)) {
            OSStatus st = AudioHardwareDestroyProcessTap(p.tapID);
            if (st != noErr) {
                EmitLifecycleEvent("tap_destroy_tap_failed OSStatus=" + std::to_string((int)st));
            }
        }
        p.tapID = kAudioObjectUnknown;
    }
}

static std::string SaysoStatusMsg(const char* step, OSStatus st) {
    return std::string(step) + " OSStatus=" + std::to_string((int)st);
}

static bool SaysoTapBuildPipeline(uint64_t session, std::string& err) {
    if (@available(macOS 14.4, *)) {
        SaysoTapPipeline p;

        p.outputDeviceID = SaysoGetDefaultOutputDeviceID();
        std::string outUID;
        if (p.outputDeviceID == kAudioObjectUnknown ||
            !SaysoReadHalString(p.outputDeviceID, kAudioDevicePropertyDeviceUID, outUID) || outUID.empty()) {
            err = "no_output_device";
            return false;
        }
        p.outputRate = SaysoReadNominalRate(p.outputDeviceID);
        NSString* outUIDString = [NSString stringWithUTF8String:outUID.c_str()];

        NSArray<NSNumber*>* excluded = @[];
        {
            pid_t pid = getpid();
            AudioObjectID procObject = kAudioObjectUnknown;
            UInt32 sz = sizeof(procObject);
            AudioObjectPropertyAddress pa = {
                kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
            };
            if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &pa, sizeof(pid), &pid, &sz, &procObject) == noErr &&
                procObject != kAudioObjectUnknown) {
                excluded = @[@(procObject)];
            }
        }

        CATapDescription* description = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:excluded];
        NSUUID* tapUUID = [NSUUID UUID];
        description.name = @"Sayso System Audio Tap";
        description.UUID = tapUUID;
        description.privateTap = YES;
        description.muteBehavior = CATapUnmuted;
        OSStatus st = AudioHardwareCreateProcessTap(description, &p.tapID);
        [description release];
        if (st != noErr || p.tapID == kAudioObjectUnknown) {
            err = SaysoStatusMsg("create_tap_failed", st);
            p.tapID = kAudioObjectUnknown;
            return false;
        }

        if (!SaysoReadTapFormat(p.tapID, p.format)) {
            err = "read_tap_format_failed";
            SaysoTapDestroy(p);
            return false;
        }
        if (p.format.mFormatID != kAudioFormatLinearPCM || !(p.format.mFormatFlags & kAudioFormatFlagIsFloat) ||
            p.format.mBitsPerChannel != 32 || p.format.mSampleRate <= 0 || p.format.mChannelsPerFrame == 0) {
            err = "unsupported_tap_format rate=" + std::to_string((int)p.format.mSampleRate) +
                  " bits=" + std::to_string((int)p.format.mBitsPerChannel) +
                  " ch=" + std::to_string((int)p.format.mChannelsPerFrame);
            SaysoTapDestroy(p);
            return false;
        }

        NSString* aggUID = [[NSUUID UUID] UUIDString];
        NSDictionary* aggregate = @{
            @kAudioAggregateDeviceNameKey: @"Sayso System Audio",
            @kAudioAggregateDeviceUIDKey: aggUID,
            @kAudioAggregateDeviceMainSubDeviceKey: outUIDString,
            @kAudioAggregateDeviceIsPrivateKey: @YES,
            @kAudioAggregateDeviceIsStackedKey: @NO,
            @kAudioAggregateDeviceTapAutoStartKey: @YES,
            @kAudioAggregateDeviceSubDeviceListKey: @[ @{ @kAudioSubDeviceUIDKey: outUIDString } ],
            @kAudioAggregateDeviceTapListKey: @[ @{
                @kAudioSubTapDriftCompensationKey: @YES,
                @kAudioSubTapUIDKey: [tapUUID UUIDString],
            } ],
        };
        st = AudioHardwareCreateAggregateDevice((CFDictionaryRef)aggregate, &p.aggID);
        if (st != noErr || p.aggID == kAudioObjectUnknown) {
            err = SaysoStatusMsg("create_aggregate_failed", st);
            p.aggID = kAudioObjectUnknown;
            SaysoTapDestroy(p);
            return false;
        }

        p.ioRate = SaysoReadNominalRate(p.aggID);
        if (p.ioRate <= 0) {
            p.ioRate = p.outputRate > 0 ? p.outputRate : p.format.mSampleRate;
        }

        {
            const bool nonInterleaved = (p.format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
            p.tapBufferCount = nonInterleaved ? p.format.mChannelsPerFrame : 1;
            p.tapChannelsPerBuffer = nonInterleaved ? 1 : p.format.mChannelsPerFrame;
            g_tapInputBuffers.store(0);
            g_tapLayoutBad.store(false);
            g_tapLayoutReported = false;
        }
        const double rate = p.ioRate;
        const UInt32 tapCount = p.tapBufferCount;
        const UInt32 tapChannels = p.tapChannelsPerBuffer;
        AudioDeviceIOBlock ioBlock = ^(const AudioTimeStamp* , const AudioBufferList* inInputData,
                                       const AudioTimeStamp* inInputTime, AudioBufferList* ,
                                       const AudioTimeStamp* ) {
            g_tapIoCalls.fetch_add(1, std::memory_order_relaxed);
            if (session != g_tapSession.load(std::memory_order_relaxed)) {
                return;
            }
            SaysoTapHandleInput(inInputData, rate, tapCount, tapChannels, inInputTime);
        };
        st = AudioDeviceCreateIOProcIDWithBlock(&p.procID, p.aggID, g_tapIoQueue, ioBlock);
        if (st != noErr || !p.procID) {
            err = SaysoStatusMsg("create_ioproc_failed", st);
            p.procID = nullptr;
            SaysoTapDestroy(p);
            return false;
        }
        g_tapLastIoMs.store(SaysoMonotonicMs(), std::memory_order_relaxed);
        st = AudioDeviceStart(p.aggID, p.procID);
        if (st != noErr) {
            err = SaysoStatusMsg("start_device_failed", st);
            SaysoTapDestroy(p);
            return false;
        }

        {
            AudioObjectID ids[3];
            AudioObjectPropertyAddress addrs[3];
            SaysoTapListenerAddresses(p, ids, addrs);
            for (int i = 0; i < 3; i++) {
                AudioObjectAddPropertyListener(ids[i], &addrs[i], SaysoTapPropertyListener, nullptr);
            }
            p.listenersInstalled = true;
        }

        g_tap = p;
        g_tapRate.store(p.ioRate);
        g_tapChannels.store((int)p.format.mChannelsPerFrame);
        NSLog(@"✅ [NATIVE] Core Audio tap running: %.0f Hz (tap format %.0f Hz), %u ch, output device %u (%s)",
              p.ioRate, p.format.mSampleRate, (unsigned)p.format.mChannelsPerFrame, (unsigned)p.outputDeviceID, outUID.c_str());
        return true;
    }
    err = "macos_14_4_required";
    return false;
}

static void SaysoTapTeardownPipeline() {
    SaysoTapDestroy(g_tap);
    g_tap = SaysoTapPipeline();
}

static void SaysoTapTeardownAll() {
    if (g_tapWatchdog) {
        dispatch_source_cancel(g_tapWatchdog);
        dispatch_release(g_tapWatchdog);
        g_tapWatchdog = nullptr;
    }
    const bool hadPipeline = g_tap.tapID != kAudioObjectUnknown || g_tap.aggID != kAudioObjectUnknown;
    SaysoTapTeardownPipeline();
    g_tapRecovering.store(false);
    g_tapNextAutoRetryMs = 0;
    g_tapParkedOutputID = kAudioObjectUnknown;
    if (hadPipeline) {
        EmitLifecycleEvent("tap_teardown_complete");
    }
}

static void SaysoTapRecoverAttempt(std::string reason, uint64_t session, int attempt, int64_t startedMs) {
    if (session != g_tapSession.load()) {
        // A retry scheduled by an earlier session. The newer session reset g_tapRecovering when it
        // started (SaysoTapStartOnQueue) and may own it now: clearing it here let a second rebuild
        // chain start.
        return;
    }
    if (!g_tapWanted.load()) {
        g_tapRecovering.store(false);
        return;
    }
    if (g_tapSleeping.load()) {
        g_tapRecovering.store(false);
        return;
    }
    SaysoTapTeardownPipeline();
    std::string err;
    if (SaysoTapBuildPipeline(session, err)) {
        g_tapBuiltMs = SaysoMonotonicMs();
        g_tapIoCallsAtBuild = g_tapIoCalls.load();
        g_tapRecovering.store(false);
        g_tapNextAutoRetryMs = 0;
        g_tapParkedOutputID = kAudioObjectUnknown;
        g_tapRecoveries.fetch_add(1, std::memory_order_relaxed);
        EmitLifecycleEvent("tap_recovery_succeeded reason=" + reason + " attempts=" + std::to_string(attempt + 1) +
                           " elapsed_ms=" + std::to_string(SaysoMonotonicMs() - startedMs));
        return;
    }
    static const int kBackoffMs[] = {500, 1000, 2000, 4000, 8000};
    const int kMaxRetries = (int)(sizeof(kBackoffMs) / sizeof(kBackoffMs[0]));
    if (attempt >= kMaxRetries) {
        g_tapRecovering.store(false);
        g_tapNextAutoRetryMs = SaysoMonotonicMs() + 30000;
        g_tapParkedOutputID = kAudioObjectUnknown;  // a failed build is not a park: device events may retry
        EmitLifecycleEvent("tap_recovery_failed reason=" + reason + " attempts=" + std::to_string(attempt + 1) +
                           " error=" + err);
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)kBackoffMs[attempt] * NSEC_PER_MSEC), g_tapQueue, ^{
        SaysoTapRecoverAttempt(reason, session, attempt + 1, startedMs);
    });
}

static void SaysoTapRecover(const std::string& reason, uint64_t session) {
    if (g_tapRecovering.exchange(true)) {
        return;
    }
    EmitLifecycleEvent("tap_recovery_started reason=" + reason);
    SaysoTapRecoverAttempt(reason, session, 0, SaysoMonotonicMs());
}

static bool SaysoOutputDeviceRunning(AudioObjectID device) {
    UInt32 running = 0;
    UInt32 sz = sizeof(running);
    AudioObjectPropertyAddress pa = {
        kAudioDevicePropertyDeviceIsRunningSomewhere, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(device, &pa, 0, nullptr, &sz, &running) != noErr) {
        return true;
    }
    return running != 0;
}

static void SaysoTapStartWatchdog(uint64_t session) {
    if (g_tapWatchdog) {
        dispatch_source_cancel(g_tapWatchdog);
        dispatch_release(g_tapWatchdog);
        g_tapWatchdog = nullptr;
    }
    g_tapWatchdog = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, g_tapQueue);
    dispatch_source_set_timer(g_tapWatchdog, dispatch_time(DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC),
                              1 * NSEC_PER_SEC, 200 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(g_tapWatchdog, ^{
        if (session != g_tapSession.load() || !g_tapWanted.load() || g_tapSleeping.load() || g_tapRecovering.load()) {
            return;
        }
        const int64_t now = SaysoMonotonicMs();
        const bool havePipeline = g_tap.tapID != kAudioObjectUnknown;
        if (havePipeline) {
            const UInt32 inBuffers = g_tapInputBuffers.load();
            if (!g_tapLayoutReported && inBuffers > 0) {
                g_tapLayoutReported = true;
                const UInt32 skipped = inBuffers >= g_tap.tapBufferCount ? inBuffers - g_tap.tapBufferCount : 0;
                if (g_tapLayoutBad.load()) {
                    // Once per session: a device whose layout is always rejected stalls, gets rebuilt
                    // and rejects again on every pipeline, and "_failed" goes to Sentry each time.
                    if (!g_tapLayoutFailReported) {
                        g_tapLayoutFailReported = true;
                        EmitLifecycleEvent("tap_input_layout_failed input_buffers=" + std::to_string(inBuffers) +
                                           " tap_buffers=" + std::to_string(g_tap.tapBufferCount) +
                                           " tap_channels_per_buffer=" + std::to_string(g_tap.tapChannelsPerBuffer));
                    }
                } else if (skipped > 0) {
                    EmitLifecycleEvent("tap_skipping_device_input buffers=" + std::to_string(skipped));
                }
            }
            const int64_t lastIoMs = g_tapLastIoMs.load();
            const int64_t ageMs = now - lastIoMs;
            const bool neverRan = g_tapIoCalls.load() == g_tapIoCallsAtBuild;
            if (!neverRan && lastIoMs - g_tapBuiltMs >= kTapHealthyRunMs) {
                g_tapStallStreak = 0;  // this pipeline ran fine for a while: past stalls are history
            }
            // A pipeline that never got a callback is dead from the start: check it early, but only
            // on the first try of a streak so a slow-starting device can't be rebuilt in a loop.
            const bool firstIoMissed = neverRan && g_tapStallStreak == 0 && now - g_tapBuiltMs > kTapFirstIoDeadlineMs;
            const bool stalled = ageMs > kTapStallAgeMs || firstIoMissed;
            // The hold spaces out rebuilds of a pipeline that ran. It must not keep a dead one up:
            // past the free retries, a pipeline that never ran is judged as soon as it is stalled.
            const bool holdOver = now >= g_tapStallHoldUntilMs || (neverRan && g_tapStallStreak >= kTapStallFreeRetries);
            if (stalled && holdOver && SaysoOutputDeviceRunning(g_tap.outputDeviceID)) {
                g_tapStallStreak++;
                const char* reason = g_tapLayoutBad.load()                          ? "layout_rejected"
                                     : firstIoMissed && ageMs <= kTapStallAgeMs ? "no_first_io"
                                                                                  : "io_stalled";
                EmitLifecycleEvent(std::string("tap_io_stalled reason=") + reason + " age_ms=" + std::to_string(ageMs) +
                                   " never_ran=" + std::to_string((int)neverRan) +
                                   " streak=" + std::to_string(g_tapStallStreak) +
                                   " io_calls=" + std::to_string(g_tapIoCalls.load()) +
                                   " handled=" + std::to_string(g_tapIoBuffers.load()));
                if (g_tapStallStreak > kTapStallFreeRetries) {
                    const int over = g_tapStallStreak - kTapStallFreeRetries - 1;
                    const int64_t holdMs = std::min<int64_t>(kTapStallMaxHoldMs, (int64_t)5000 << std::min(over, 4));
                    g_tapStallHoldUntilMs = now + holdMs;
                    if (!g_tapStallLoopReported) {
                        g_tapStallLoopReported = true;  // "_failed" escalates to Sentry in audioManager
                        EmitLifecycleEvent("tap_stall_recovery_failed streak=" + std::to_string(g_tapStallStreak) +
                                           " output_device=" + std::to_string(g_tap.outputDeviceID));
                    }
                    EmitLifecycleEvent("tap_stall_backoff streak=" + std::to_string(g_tapStallStreak) +
                                       " next_retry_ms=" + std::to_string(holdMs) +
                                       " parked=" + std::to_string((int)neverRan));
                    if (neverRan) {
                        // SAYSO-697: a started aggregate that never gets IO holds the output device,
                        // and other apps lose their sound for as long as it exists. Rebuilding right
                        // away just leaves the next dead one in place for the whole hold, so wait
                        // with nothing built; the no-pipeline branch below retries when it is due.
                        g_tapParkedOutputID = g_tap.outputDeviceID;
                        SaysoTapTeardownPipeline();
                        g_tapStallHoldUntilMs = 0;
                        g_tapNextAutoRetryMs = now + holdMs;
                        return;
                    }
                    // Ran, then stalled: recover now; the hold spaces out the NEXT rebuild if this
                    // one stalls too.
                }
                SaysoTapRecover(reason, session);
            }
        } else if (g_tapNextAutoRetryMs != 0 && now >= g_tapNextAutoRetryMs) {
            SaysoTapRecover("auto_retry", session);
        }
    });
    dispatch_resume(g_tapWatchdog);
}

static void SaysoTapInstallGlobalObservers() {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        SaysoTapEnsureQueues();
        AudioObjectPropertyAddress pa = {
            kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
        };
        AudioObjectAddPropertyListener(kAudioObjectSystemObject, &pa, SaysoDefaultOutputListener, nullptr);

        NSNotificationCenter* center = [[NSWorkspace sharedWorkspace] notificationCenter];
        [center addObserverForName:NSWorkspaceWillSleepNotification object:nil queue:nil
                        usingBlock:^(NSNotification* ) {
            if (!g_tapWanted.load()) {
                return;
            }
            g_tapSleeping.store(true);
            dispatch_async(g_tapQueue, ^{
                if (g_tap.tapID != kAudioObjectUnknown) {
                    EmitLifecycleEvent("tap_sleep_teardown");
                    SaysoTapTeardownPipeline();
                }
            });
        }];
        [center addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:nil
                        usingBlock:^(NSNotification* ) {
            if (!g_tapWanted.load()) {
                return;
            }
            const uint64_t session = g_tapSession.load();
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC), g_tapQueue, ^{
                if (session != g_tapSession.load() || !g_tapWanted.load()) {
                    return;
                }
                g_tapSleeping.store(false);
                SaysoTapRecover("wake", session);
            });
        }];
    });
}

static void SaysoTapCleanupHook(void* ) {
    if (!g_tapQueue) {
        return;
    }
    g_tapWanted.store(false);
    g_tapSession.fetch_add(1);
    dispatch_group_t group = dispatch_group_create();
    dispatch_group_async(group, g_tapQueue, ^{
        SaysoTapTeardownAll();
    });
    dispatch_group_wait(group, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    dispatch_release(group);
}

static void SaysoTapStartOnQueue(uint64_t startGen, uint64_t session) {
    auto failStart = [&](const std::string& message) {
        SettleSckStartForGeneration(startGen, true, message);
        if (session == g_tapSession.load()) {
            g_tapWanted.store(false);
            g_activeBackend.store(kBackendNone);
        }
    };

    if (SckStartAbandoned(startGen)) {
        EmitLifecycleEvent("tap_start_late_callback_ignored gen=" + std::to_string(startGen));
        return;
    }
    SckStartAdvanceStage(startGen, SckStartStage::building_tap);
    // A new session owns recovery from here. A chain left over from an earlier session (a start
    // without a full stop in between, e.g. around sleep) bails on the session check without
    // touching the flag, so a stale `true` would otherwise disable the watchdog for this session.
    if (session == g_tapSession.load()) {
        g_tapRecovering.store(false);
        g_tapLayoutFailReported = false;
    }

    // Reason tokens per docs/MACOS_AUDIO_CAPTURE_PERMISSIONS.md §2. not-determined is rejected rather
    // than started: AudioDeviceStart would pop the macOS prompt in the middle of a sales call, and
    // prompts belong to the permissions step.
    const AudioCapturePerm perm = SaysoPreflightAudioCapture();
    if (perm == AudioCapturePerm::denied) {
        failStart("tap_permission_denied: System Audio Recording permission is denied");
        return;
    }
    if (perm == AudioCapturePerm::notDetermined) {
        failStart("tap_permission_not_determined: System Audio Recording permission has not been requested");
        return;
    }

    std::string err;
    if (!SaysoTapBuildPipeline(session, err)) {
        failStart("tap_start_failed: " + err);
        return;
    }
    g_tapBuiltMs = SaysoMonotonicMs();
    g_tapIoCallsAtBuild = g_tapIoCalls.load();
    g_tapStallStreak = 0;
    g_tapStallHoldUntilMs = 0;
    g_tapStallLoopReported = false;

    if (SettleSckStartForGeneration(startGen, false, "")) {
        g_isCapturing.store(true);
        SaysoTapStartWatchdog(session);
        EmitLifecycleEvent("tap_started gen=" + std::to_string(startGen) +
                           " rate=" + std::to_string((int)g_tap.ioRate) +
                           " channels=" + std::to_string((int)g_tap.format.mChannelsPerFrame));
    } else {
        EmitLifecycleEvent("tap_orphan_pipeline_destroyed gen=" + std::to_string(startGen));
        SaysoTapTeardownPipeline();
    }
}

// Start system audio capture
NAN_METHOD(StartSystemAudioCapture) {
    NSLog(@"🎤 [NATIVE] Starting system audio capture");
    
    Isolate* isolate = info.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    
    if (g_isCapturing) {
        NSLog(@"⚠️ [NATIVE] System audio capture already active");
        info.GetReturnValue().Set(MakeRejectedPromise(isolate, "System audio capture already active"));
        return;
    }
    {
        std::lock_guard<std::mutex> lk(g_sckStartMutex);
        if (g_sckStartPending != nullptr) {
            NSLog(@"⚠️ [NATIVE] System audio capture start already in progress (gen=%llu)",
                  (unsigned long long)g_sckStartPending->generation);
            info.GetReturnValue().Set(MakeRejectedPromise(isolate, "System audio capture start already in progress"));
            return;
        }
    }
    if (g_sckStopPending != nullptr) {
        NSLog(@"⚠️ [NATIVE] System audio stop still in progress");
        info.GetReturnValue().Set(MakeRejectedPromise(isolate, "System audio stop still in progress"));
        return;
    }
    
    // Reset streaming-only flag
    g_streamingOnly = false;
    // SAYSO-513 S-3: JS asks for ScreenCaptureKit for THIS start only (System Audio not granted yet,
    // Screen Recording is). Deliberately not g_forceScreenCaptureKit: that would also flip
    // getSystemAudioBackend(), and with it the permission policy the rest of the app reads.
    bool forceSckThisStart = false;
    
    // Check if streamingOnly option is provided
    if (info.Length() > 0 && info[0]->IsObject()) {
        Local<Object> options = Nan::To<Object>(info[0]).ToLocalChecked();
        Local<Value> forceSckValue = Nan::Get(options, Nan::New("forceScreenCaptureKit").ToLocalChecked()).ToLocalChecked();
        if (forceSckValue->IsBoolean()) {
            forceSckThisStart = Nan::To<bool>(forceSckValue).FromJust();
        }
        Local<Value> streamingOnlyValue = Nan::Get(options, Nan::New("streamingOnly").ToLocalChecked()).ToLocalChecked();
        if (!streamingOnlyValue->IsUndefined() && streamingOnlyValue->IsBoolean()) {
            g_streamingOnly = Nan::To<bool>(streamingOnlyValue).FromJust();
            if (g_streamingOnly) {
                NSLog(@"🎤 [NATIVE] Streaming-only mode: file creation disabled");
            }
        }
    }
    
    // Reset actual start timestamp
    g_actualStartMs = 0.0;
    g_sysStamps.RequestReset();

    // Set output directory
    std::string currentPath = std::string([[[NSBundle mainBundle] bundlePath] UTF8String]);
    size_t electronPos = currentPath.find("/node_modules/electron/dist/Electron.app");
    if (electronPos != std::string::npos) {
        currentPath = currentPath.substr(0, electronPos);
        g_outputDirectory = currentPath + "/electron/full_recordings";
        NSLog(@"🎤 [NATIVE] Development mode - using project directory: %s", g_outputDirectory.c_str());
    } else {
        NSArray* paths = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES);
        NSString* appSupportDir = [paths firstObject];
        NSString* appDir = [appSupportDir stringByAppendingPathComponent:@"sayso-app"];
        NSString* tempFullRecordingsDir = [appDir stringByAppendingPathComponent:@"temp/full_recordings"];
        g_outputDirectory = std::string([tempFullRecordingsDir UTF8String]);
        NSLog(@"🎤 [NATIVE] Production mode - unified output directory: %s", g_outputDirectory.c_str());
    }
    
    NSLog(@"🎤 [NATIVE] Final output directory: %s", g_outputDirectory.c_str());
    
    MaybeLocal<Promise::Resolver> maybeResolver = Promise::Resolver::New(context);
    if (maybeResolver.IsEmpty()) {
        info.GetReturnValue().Set(MakeRejectedPromise(isolate, "Failed to create promise resolver"));
        return;
    }
    Local<Promise::Resolver> resolver = maybeResolver.ToLocalChecked();
    info.GetReturnValue().Set(resolver->GetPromise());
    
    PendingSckStart* pending = new PendingSckStart();
    pending->async.data = pending;
    pending->settled = false;
    pending->reject = false;
    pending->stage = SckStartStage::not_started;
    int uvErr = uv_async_init(uv_default_loop(), &pending->async, SckStartSettledCb);
    if (uvErr != 0) {
        delete pending;
        resolver->Reject(context, Nan::Error("Failed to initialize async notifier for system audio start")).Check();
        return;
    }
    pending->resolver.Reset(resolver);
    pending->generation = ++g_sckStartNextGeneration;
    const uint64_t startGen = pending->generation;
    {
        std::lock_guard<std::mutex> lk(g_sckStartMutex);
        g_sckStartPending = pending;
    }
    const bool useTap = g_streamingOnly && SaysoShouldUseTap() && !forceSckThisStart;
    const char* backendTag = useTap ? "tap" : "sck";
    NSLog(@"🎤 [NATIVE] %s start pending (gen=%llu)", backendTag, (unsigned long long)startGen);

    // Watchdog: SCK completion handlers are not guaranteed to fire (SAYSO-355 saw a start wedge for
    // the process lifetime). If nothing settles this generation in time, reject it so Cue can retry
    // without an app relaunch. Captures the generation VALUE — safe after the struct is freed.
    int64_t watchdogNs = 10 * NSEC_PER_SEC;
    if (useTap) {
        AudioCapturePerm perm = SaysoPreflightAudioCapture();
        // Only `unknown` (private TCC API unavailable) can still surface the macOS prompt at start —
        // `not-determined` is rejected in SaysoTapStartOnQueue. Give the user time to answer it.
        if (perm == AudioCapturePerm::unknown) {
            watchdogNs = 120 * NSEC_PER_SEC;
        }
    }
    const int64_t kSckStartWatchdogNs = watchdogNs;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kSckStartWatchdogNs), dispatch_get_main_queue(), ^{
        // SAYSO-359: peek the stage BEFORE settling — the watchdog fires from an independent timer
        // with no idea which async step was in flight, so this is the only chance to capture it.
        SckStartStage stage = SckStartPeekStage(startGen);
        std::string msg = std::string(backendTag) + "_start_timeout stage=" + SckStartStageName(stage) +
            ": system audio start did not settle within " + std::to_string(kSckStartWatchdogNs / NSEC_PER_SEC) + "s";
        if (SettleSckStartForGeneration(startGen, true, msg)) {
            EmitLifecycleEvent(std::string(backendTag) + "_start_watchdog_fired gen=" + std::to_string(startGen) +
                               " stage=" + SckStartStageName(stage) + " timeout_ms=" +
                               std::to_string(kSckStartWatchdogNs / NSEC_PER_MSEC));
        }
    });

    if (useTap) {
        SaysoTapEnsureQueues();
        SaysoTapInstallGlobalObservers();
        g_activeBackend.store(kBackendTap);
        g_tapSleeping.store(false);
        g_tapWanted.store(true);
        g_actualStartMs = 0.0;
        g_sysStamps.RequestReset();
        const uint64_t session = g_tapSession.fetch_add(1) + 1;
        dispatch_async(g_tapQueue, ^{
            SaysoTapStartOnQueue(startGen, session);
        });
        return;
    }
    g_activeBackend.store(kBackendSck);

    // The blocks below deliberately build the pipeline in LOCALS and publish to globals only after
    // winning settlement. An abandoned (timed-out/canceled) start must never clobber the globals of a
    // newer start, and must stop any stream it managed to create.
    SckStartAdvanceStage(startGen, SckStartStage::getting_shareable_content);
    [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *error) {
        if (SckStartAbandoned(startGen)) {
            EmitLifecycleEvent("sck_start_late_callback_ignored gen=" + std::to_string(startGen) +
                               " stage=" + SckStartStageName(SckStartStage::getting_shareable_content));
            return;
        }
        if (error) {
            NSLog(@"❌ [NATIVE] Failed to get shareable content: %@", error.localizedDescription);
            std::string msg([[error localizedDescription] UTF8String]);
            if (msg.empty()) {
                msg = "Failed to get shareable content (screen recording permission?)";
            }
            SettleSckStartForGeneration(startGen, true, msg);
            return;
        }

        if (content.displays.count == 0) {
            NSLog(@"❌ [NATIVE] No displays available");
            SettleSckStartForGeneration(startGen, true, "No displays available for system audio capture");
            return;
        }

        SCDisplay *display = content.displays.firstObject;
        NSLog(@"🎤 [NATIVE] Using display: %u", display.displayID);
        SckStartAdvanceStage(startGen, SckStartStage::adding_stream_output);

        SCContentFilter* filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];

        SCStreamConfiguration* config = [[SCStreamConfiguration alloc] init];

        if (@available(macOS 13.0, *)) {
            config.capturesAudio = YES;
            config.channelCount = 2;
        } else {
            SettleSckStartForGeneration(startGen, true, "System audio capture requires macOS 13 or later");
            return;
        }

        if (@available(macOS 14.0, *)) {
            config.excludesCurrentProcessAudio = YES;
        }

        // SAYSO-337: we only consume SCStreamOutputTypeAudio, but SCK still runs an internal
        // video pipeline under the hood even when nothing subscribes to it. Left at defaults
        // (full display resolution, 60fps, queueDepth 10) that pipeline drove a system-wide
        // WindowServer/GPU slowdown. Shrinking the frame to 2x2, capping to 1fps, and trimming
        // the IOSurface queue eliminates that overhead without affecting audio delivery.
        config.width = 2;
        config.height = 2;
        config.minimumFrameInterval = CMTimeMake(1, 1);
        config.queueDepth = 3;

        NSLog(@"🎤 [NATIVE] Stream configuration: Audio=%@, SampleRate=%ld, Channels=%ld, Video=%ldx%ld, MinFrameInterval=%lld/%d, QueueDepth=%ld",
              config.capturesAudio ? @"YES" : @"NO",
              (long)config.sampleRate,
              (long)config.channelCount,
              (long)config.width,
              (long)config.height,
              config.minimumFrameInterval.value,
              config.minimumFrameInterval.timescale,
              (long)config.queueDepth);

        SCStream* stream = [[SCStream alloc] initWithFilter:filter
                                              configuration:config
                                                   delegate:g_delegate];

        NSError *streamError = nil;
        BOOL outputOk = [stream addStreamOutput:g_delegate
                                           type:SCStreamOutputTypeAudio
                             sampleHandlerQueue:g_audioQueue
                                          error:&streamError];

        if (!outputOk) {
            NSString* desc = streamError ? streamError.localizedDescription : @"Unknown error";
            NSLog(@"❌ [NATIVE] Failed to add stream output: %@", desc);
            std::string msg([desc UTF8String]);
            if (msg.empty()) {
                msg = "Failed to add ScreenCaptureKit audio stream output";
            }
            SettleSckStartForGeneration(startGen, true, msg);
            return;
        }

        NSLog(@"✅ [NATIVE] Stream output added successfully");
        SckStartAdvanceStage(startGen, SckStartStage::starting_capture);
        [stream startCaptureWithCompletionHandler:^(NSError *startErr) {
            if (startErr) {
                NSLog(@"❌ [NATIVE] Failed to start capture: %@", startErr.localizedDescription);
                std::string msg([[startErr localizedDescription] UTF8String]);
                if (msg.empty()) {
                    msg = "Failed to start system audio capture";
                }
                SettleSckStartForGeneration(startGen, true, msg);
                return;
            }
            if (SettleSckStartForGeneration(startGen, false, "")) {
                // We won: publish the pipeline. g_stream non-null ⟺ capture owned + running.
                g_stream = stream;
                g_filter = filter;
                g_config = config;
                g_delegate.audioCallback = ^(CMSampleBufferRef sampleBuffer) {
                    audioCallback(sampleBuffer);
                };
                g_isCapturing = true;
                NSLog(@"✅ [NATIVE] System audio capture started successfully (gen=%llu)",
                      (unsigned long long)startGen);
            } else {
                // Abandoned start that nevertheless reached running: orphaned stream — stop it, touch
                // no globals (they may belong to a newer start by now). If this stop fails we have a
                // zombie SCK capture (purple indicator, no owner): _failed is escalated JS-side.
                EmitLifecycleEvent("sck_orphan_stream_stopping gen=" + std::to_string(startGen));
                [stream stopCaptureWithCompletionHandler:^(NSError *stopErr) {
                    if (stopErr) {
                        std::string desc([[stopErr localizedDescription] UTF8String]);
                        EmitLifecycleEvent("sck_orphan_stream_stop_failed gen=" + std::to_string(startGen) +
                                           " error=" + desc);
                    } else {
                        EmitLifecycleEvent("sck_orphan_stream_stopped gen=" + std::to_string(startGen));
                    }
                }];
            }
        }];
    }];
}

// Stop system audio capture (returns Promise; resolves after SCK stop + pipeline teardown completes)
NAN_METHOD(StopSystemAudioCapture) {
    NSLog(@"🎤 [NATIVE] Stopping system audio capture");
    
    Isolate* isolate = info.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    
    // A start may be pending (SCK callbacks not yet settled). Cancel it so a wedged start cannot
    // outlive a stop: reject its promise now; the late completion (if it ever fires) sees the
    // abandoned generation and stops its own orphaned stream (SAYSO-355).
    {
        uint64_t pendingGen = 0;
        bool hasPending = false;
        {
            std::lock_guard<std::mutex> lk(g_sckStartMutex);
            if (g_sckStartPending && !g_sckStartPending->settled) {
                hasPending = true;
                pendingGen = g_sckStartPending->generation;
            }
        }
        if (hasPending) {
            // SAYSO-359: same reasoning as the watchdog — stop-cancel fires from a separate call path
            // with no idea which stage the pending start had reached, so peek it before settling.
            SckStartStage stage = SckStartPeekStage(pendingGen);
            std::string msg = std::string("sck_start_canceled_by_stop stage=") + SckStartStageName(stage) +
                ": stop requested while start still pending";
            if (SettleSckStartForGeneration(pendingGen, true, msg)) {
                EmitLifecycleEvent("sck_start_canceled_by_stop gen=" + std::to_string(pendingGen) +
                                   " stage=" + SckStartStageName(stage));
            }
        }
    }

    const bool tapBackend = g_activeBackend.load() == kBackendTap;

    if (!g_stream && !tapBackend) {
        NSLog(@"⚠️ [NATIVE] System audio capture not active (no stream)");
        MaybeLocal<Promise::Resolver> maybeIdle = Promise::Resolver::New(context);
        if (maybeIdle.IsEmpty()) {
            info.GetReturnValue().Set(MakeRejectedPromise(isolate, "Failed to create promise resolver for stop"));
            return;
        }
        Local<Promise::Resolver> idleResolver = maybeIdle.ToLocalChecked();
        Local<Object> idleResult = Nan::New<Object>();
        Nan::Set(idleResult, Nan::New("success").ToLocalChecked(), Nan::New<v8::Boolean>(false));
        Nan::Set(idleResult, Nan::New("filePath").ToLocalChecked(), Nan::Null());
        Nan::Set(idleResult, Nan::New("actualStartMs").ToLocalChecked(), Nan::Null());
        idleResolver->Resolve(context, idleResult).Check();
        info.GetReturnValue().Set(idleResolver->GetPromise());
        return;
    }
    
    // Coalesce concurrent stop calls onto the same SCK completion
    if (g_sckStopPending != nullptr) {
        MaybeLocal<Promise::Resolver> maybeCo = Promise::Resolver::New(context);
        if (maybeCo.IsEmpty()) {
            info.GetReturnValue().Set(MakeRejectedPromise(isolate, "Failed to create promise resolver for stop"));
            return;
        }
        Local<Promise::Resolver> coResolver = maybeCo.ToLocalChecked();
        g_sckStopPending->resolvers.emplace_back();
        g_sckStopPending->resolvers.back().Reset(coResolver);
        info.GetReturnValue().Set(coResolver->GetPromise());
        return;
    }
    
    PendingSckStop* pending = new PendingSckStop();
    pending->async.data = pending;
    pending->savedFilePath = g_audioFilePath;
    pending->hasFilePath = !pending->savedFilePath.empty();
    pending->actualStartMsCopy = g_actualStartMs;
    pending->hasActualStartMs = g_actualStartMs > 0.0;
    pending->stopFailed = false;
    pending->callbackEpoch = g_sckCallbackEpoch;
    
    MaybeLocal<Promise::Resolver> maybeFirst = Promise::Resolver::New(context);
    if (maybeFirst.IsEmpty()) {
        delete pending;
        info.GetReturnValue().Set(MakeRejectedPromise(isolate, "Failed to create promise resolver for stop"));
        return;
    }
    Local<Promise::Resolver> firstResolver = maybeFirst.ToLocalChecked();
    pending->resolvers.emplace_back();
    pending->resolvers.back().Reset(firstResolver);
    
    int uvErr = uv_async_init(uv_default_loop(), &pending->async, SckStopSettledCb);
    if (uvErr != 0) {
        for (auto& pr : pending->resolvers) {
            pr.Reset();
        }
        pending->resolvers.clear();
        delete pending;
        firstResolver->Reject(context, Nan::Error("Failed to initialize async notifier for system audio stop")).Check();
        info.GetReturnValue().Set(firstResolver->GetPromise());
        return;
    }
    
    g_sckStopPending = pending;
    
    if (pending->hasFilePath) {
        NSLog(@"✅ [NATIVE] Stop will return file path: %s", pending->savedFilePath.c_str());
    } else {
        NSLog(@"⚠️ [NATIVE] No file path available at stop");
    }
    
    if (tapBackend) {
        pending->hasFilePath = false;
        pending->savedFilePath.clear();
        g_tapWanted.store(false);
        g_tapSession.fetch_add(1);
        dispatch_async(g_tapQueue, ^{
            SaysoTapTeardownAll();
            g_isCapturing.store(false);
            g_streamingOnly = false;
            g_activeBackend.store(kBackendNone);
            uv_async_send(&pending->async);
        });
        info.GetReturnValue().Set(firstResolver->GetPromise());
        return;
    }

    [g_stream stopCaptureWithCompletionHandler:^(NSError *error) {
        if (error) {
            NSLog(@"❌ [NATIVE] Failed to stop capture: %@", error.localizedDescription);
            pending->stopFailed = true;
            NSString* desc = error.localizedDescription;
            if (desc) {
                pending->stopErrorDescription = std::string([desc UTF8String]);
            }
        } else {
            NSLog(@"✅ [NATIVE] System audio capture stopped successfully");
        }
        
        if (g_delegate) {
            g_delegate.audioCallback = nil;
        }
        g_isCapturing = false;
        g_streamingOnly = false;
        closeAudioFile();
        // The streaming callback + handle are torn down in SckStopSettledCb, on the JS thread.

        g_stream = nil;
        g_filter = nil;
        g_config = nil;
        g_activeBackend.store(kBackendNone);
        
        uv_async_send(&pending->async);
    }];
    
    info.GetReturnValue().Set(firstResolver->GetPromise());
}

// SAYSO-353: observe AVFoundation's own "engine config changed, graph stopped, rebuild it" signal
// on top of the existing Core Audio default-input-device listener. The two are not redundant: the
// HAL default-device notification only fires when the OS *default input* changes, but AVAudioEngine
// can also be stopped by AirPods ear-detection routing audio away while remaining the default
// device, or by other mid-session route churn the HAL listener never sees. Feeds into the same
// debounced restart path either way.
static void SaysoObserveMicEngineConfigChange(AVAudioEngine* engine) {
    if (!engine) {
        return;
    }
    // ARC is off in this file: addObserverForName:... returns an autoreleased token (it doesn't
    // match the alloc/new/copy/mutableCopy ownership-transfer convention), so it must be retained
    // explicitly to survive past the next autorelease pool drain — otherwise g_micEngineConfigChangeObserver
    // dangles the moment the run loop next turns, and removeObserver: in MicEngineTeardownOnly later
    // touches freed memory. Same discipline as g_micEngine's explicit release (SAYSO-361).
    g_micEngineObserverAttachedAtMs = SaysoNowMs();
    g_micEngineConfigChangeObserver = [[[NSNotificationCenter defaultCenter]
        addObserverForName:AVAudioEngineConfigurationChangeNotification
                    object:engine
                     queue:nil
                usingBlock:^(NSNotification* _Nonnull note) {
                    int64_t sinceAttachMs = SaysoNowMs() - g_micEngineObserverAttachedAtMs;
                    // SAYSO-431: record every notification, echoes included — a stall right after a
                    // real one is the signature of the audio graph being rebuilt under us.
                    const bool ignored = sinceAttachMs < kMicEngineConfigChangeCooldownMs;
                    g_micLastEngineConfigChangeMs.store(SaysoRealtimeNowMs());
                    g_micEngineConfigChanges.fetch_add(1);
                    // AVAudioEngine stops and uninitializes itself before posting this — the ignored
                    // echo included, so an ignored notification can leave the engine stopped with
                    // nothing scheduled to restart it. Diagnostics must show that, not hide it.
                    g_micEngineRunning.store(false);
                    EmitLifecycleEvent(std::string("mic_engine_config_change ignored=") + (ignored ? "1" : "0") +
                                       " since_attach_ms=" + std::to_string(sinceAttachMs));
                    if (ignored) {
                        // Fires implausibly soon after we just built this engine — likely an echo
                        // of our own rebuild (e.g. AVAudioEngine's own format renegotiation) rather
                        // than a genuine external route change. Ignoring it here avoids a
                        // rebuild -> notification -> rebuild loop; a real, distinct route change
                        // this close in time will still be caught by the HAL default-input listener
                        // running in parallel, or by this same observer once past the cooldown.
                        NSLog(@"🔊 [NATIVE] AVAudioEngineConfigurationChangeNotification ignored — %lldms "
                              @"after engine attach (cooldown %lldms, likely our own rebuild)",
                              (long long)sinceAttachMs, (long long)kMicEngineConfigChangeCooldownMs);
                        return;
                    }
                    NSLog(@"🔊 [NATIVE] AVAudioEngineConfigurationChangeNotification received");
                    SaysoScheduleMicRouteDebouncedRestart();
                }] retain];
}

static void SaysoRemoveMicEngineConfigChangeObserver() {
    if (g_micEngineConfigChangeObserver) {
        [[NSNotificationCenter defaultCenter] removeObserver:g_micEngineConfigChangeObserver];
        [g_micEngineConfigChangeObserver release];
        g_micEngineConfigChangeObserver = nil;
    }
}

static dispatch_queue_t SaysoMicRouteRestartQueue();

// SAYSO-430: a stopped engine is parked here for kMicEngineQuarantineMs before its real release.
// Both obvious alternatives crash, so do NOT "simplify" this back to an immediate release:
//   - Never releasing (pre-SAYSO-361): the leaked engine's AVAudioIOUnit keeps its HAL property
//     listener registered forever, and a later device change fires it at a dead engine →
//     SAYSO-APP-5T (PartitionAlloc CorruptionDetected).
//   - Releasing immediately (SAYSO-361 → 1.3.x): AVAudioIOUnit delivers HAL property changes as
//     blocks on its own serial queue holding a raw pointer to itself, and unregistering the listener
//     in dealloc can't cancel a block that's already queued. We tear down *because* the device just
//     changed, so that backlog is at its largest exactly when we free → SAYSO-APP-82 (wild isa in
//     IOUnitPropertyListener → objc_msgSend).
// A fixed delay alone is not enough: the race harness (scenario F) still faulted inside the listener
// when a 5s-old engine was freed while a plug/unplug was in progress, because each new device change
// queues fresh blocks against every engine still alive. So an engine is released only once it is at
// least kMicEngineQuarantineMs old AND no audio device change has been seen for kMicEngineQuietMs —
// i.e. when its listener's backlog is empty and nothing is refilling it.
// Evicting early brings the race back, so the only cap is kMicEngineMaxParkMs: devices that never
// settle for 3s (a flapping Bluetooth link) would otherwise keep every engine alive forever. Even
// then the release waits for a kMicEngineMaxParkQuietMs lull, never mid-burst. Normal
// worst case (SAYSO-383's cold-start retry under device churn) is single-digit engines alive at
// once; kMicEngineQuarantineWarnCount flags anything beyond that. Only touched on
// SaysoMicRouteRestartQueue, so the deque needs no lock.
static const int64_t kMicEngineQuarantineMs = 5000;
static const int64_t kMicEngineQuietMs = 3000;
static const int64_t kMicEngineMaxParkMs = 60000;
static const int64_t kMicEngineMaxParkQuietMs = 500;   // the backstop still waits for a short lull
static const int64_t kMicEngineReapCheckMs = 1000;
static const size_t kMicEngineQuarantineWarnCount = 10;
struct SaysoParkedMicEngine {
    AVAudioEngine* engine;
    uint64_t parkedNs;
};
// Never freed: the reaper can fire on the restart queue while exit() runs static destructors.
static std::deque<SaysoParkedMicEngine>& g_quarantinedMicEngines = *new std::deque<SaysoParkedMicEngine>();
static bool g_micEngineReapScheduled = false;
static std::atomic<uint64_t> g_lastAudioDeviceChangeNs{0};

static uint64_t SaysoNowNs() {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
}

// Monotonic max: a writer preempted between reading the clock and storing must not move the stamp
// back over a newer change.
static void SaysoNoteAudioDeviceChange() {
    const uint64_t t = SaysoNowNs();
    uint64_t prev = g_lastAudioDeviceChangeNs.load(std::memory_order_relaxed);
    while (prev < t && !g_lastAudioDeviceChangeNs.compare_exchange_weak(prev, t, std::memory_order_relaxed)) {
    }
}

// Has no device change been seen for `ms`? Read the stamp before the clock: a change stamped in
// between is then at most "now", never newer, so the unsigned difference cannot wrap.
static bool SaysoAudioDevicesQuietFor(int64_t ms) {
    const uint64_t lastChange = g_lastAudioDeviceChangeNs.load(std::memory_order_relaxed);
    const uint64_t now = SaysoNowNs();
    return now >= lastChange && now - lastChange >= (uint64_t)ms * NSEC_PER_MSEC;
}

// Process-lifetime watchers feeding g_lastAudioDeviceChangeNs. Installed on the first quarantine and
// never removed. The engine notification (object:nil) covers changes that never touch the system
// object, e.g. an aggregate's sub-device list.
static void SaysoInstallAudioDeviceChangeWatch() {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        dispatch_queue_t q = dispatch_get_global_queue(QOS_CLASS_UTILITY, 0);
        AudioObjectPropertyListenerBlock stamp = ^(UInt32, const AudioObjectPropertyAddress*) {
            SaysoNoteAudioDeviceChange();
        };
        const AudioObjectPropertySelector selectors[] = {
            kAudioHardwarePropertyDefaultInputDevice,
            kAudioHardwarePropertyDefaultOutputDevice,
            kAudioHardwarePropertyDevices,
        };
        for (AudioObjectPropertySelector sel : selectors) {
            AudioObjectPropertyAddress addr = {sel, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
            OSStatus st = AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &addr, q, stamp);
            if (st != noErr) {
                NSLog(@"⚠️ [NATIVE] device-change watch for engine release failed (selector %u, status %d)",
                      (unsigned)sel, (int)st);
            }
        }
        [[NSNotificationCenter defaultCenter] addObserverForName:AVAudioEngineConfigurationChangeNotification
                                                          object:nil
                                                           queue:nil
                                                      usingBlock:^(NSNotification*) {
            SaysoNoteAudioDeviceChange();
        }];
    });
}

// Runs on SaysoMicRouteRestartQueue; reschedules itself while anything is parked.
static void SaysoScheduleMicEngineReap() {
    if (g_micEngineReapScheduled) return;
    g_micEngineReapScheduled = true;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kMicEngineReapCheckMs * NSEC_PER_MSEC),
                   SaysoMicRouteRestartQueue(), ^{
        g_micEngineReapScheduled = false;
        // Parked in order, so the front is always the oldest. Quiet is re-checked right before each
        // release, so a change that lands mid-loop stops it.
        const uint64_t minAgeNs = (uint64_t)(kMicEngineQuarantineMs * NSEC_PER_MSEC);
        const uint64_t maxAgeNs = (uint64_t)kMicEngineMaxParkMs * NSEC_PER_MSEC;
        while (!g_quarantinedMicEngines.empty()) {
            const uint64_t age = SaysoNowNs() - g_quarantinedMicEngines.front().parkedNs;
            const bool normal = age >= minAgeNs && SaysoAudioDevicesQuietFor(kMicEngineQuietMs);
            // Backstop for devices that never settle for 3s: still never in the middle of a burst.
            const bool backstop = age >= maxAgeNs && SaysoAudioDevicesQuietFor(kMicEngineMaxParkQuietMs);
            if (!normal && !backstop) break;
            if (!normal) {
                NSLog(@"⚠️ [NATIVE] releasing a mic engine parked %llus without a 3s quiet period — devices keep changing",
                      (unsigned long long)(age / NSEC_PER_SEC));
            }
            [g_quarantinedMicEngines.front().engine release];
            g_quarantinedMicEngines.pop_front();
        }
        if (!g_quarantinedMicEngines.empty()) SaysoScheduleMicEngineReap();
    });
}

// Takes over the caller's +1 on `engine` (from alloc). The caller must already have stopped it.
static void SaysoQuarantineMicEngine(AVAudioEngine* engine) {
    SaysoInstallAudioDeviceChangeWatch();
    // We tear down because something just changed, even if the watch hasn't seen it yet.
    SaysoNoteAudioDeviceChange();
    g_quarantinedMicEngines.push_back({engine, SaysoNowNs()});
    if (g_quarantinedMicEngines.size() == kMicEngineQuarantineWarnCount + 1) {   // once per spike
        NSLog(@"⚠️ [NATIVE] %zu mic engines in quarantine (expected ≤ %zu) — engine churn is unusually high",
              g_quarantinedMicEngines.size(), kMicEngineQuarantineWarnCount);
    }
    SaysoScheduleMicEngineReap();
}

// Tear down mic engine + tap without clearing Node callbacks (internal retry path).
// SAYSO-361: ARC is off in this file (binding.gyp has no -fobjc-arc), so the engine must be
// released explicitly — but not immediately; see SaysoQuarantineMicEngine (SAYSO-430).
static void MicEngineTeardownOnly() {
    g_micEngineRunning.store(false);
    SaysoRemoveMicEngineConfigChangeObserver();
    if (g_micInputNode) {
        [g_micInputNode removeTapOnBus:0];
        g_micInputNode = nullptr;
    }
    if (g_micEngine) {
        [g_micEngine stop];
        SaysoQuarantineMicEngine(g_micEngine);
        g_micEngine = nullptr;
    }
}

static bool WaitForMicFirstTapMs(int timeoutMs) {
    const useconds_t stepUs = 2000;
    int elapsedMs = 0;
    while (elapsedMs < timeoutMs) {
        if (g_micFirstTapSeen.load(std::memory_order_acquire)) {
            return true;
        }
        usleep(stepUs);
        elapsedMs += 2;
    }
    return g_micFirstTapSeen.load(std::memory_order_acquire);
}

// ─── SAYSO-428: multi-channel mic downmix + raw-array gain ────────────────────
// Joining a WebRTC call in Safari (WebKit's voice processing) flips the built-in MacBook mic from
// its processed mono stream to the raw 3-mic array: 48 kHz / 3ch, NON-interleaved (one
// AudioBuffer per channel), and ~30 dB quieter (measured −66 vs −36 dBFS RMS on the same speech).
// The tap used to memcpy floatChannelData[0] for frameLength*channels samples — reading past the
// end of channel 0's buffer — and audioConverter.js then averaged those bytes as if interleaved,
// so the agent's side went untranscribed for the whole call. Multi-channel input is now averaged
// to mono here, and an AGC restores speech level in float before JS quantizes to PCM16 (at −66
// dBFS a PCM16 sample has ~16 codes of resolution; boosting after quantization can't recover that).
// Mono input is passed through untouched, exactly as before.

static const float kMicAgcTargetRms = 0.025f;       // ≈ −32 dBFS: speech-block level of a normal built-in mic
static const float kMicAgcMaxGain = 63.1f;          // +36 dB cap — measured raw-array deficit is ~30 dB
static const float kMicAgcGainRisePerBlock = 1.059f; // +0.5 dB per block (~+5 dB/s at 48k/4800) — slow up
static const float kMicLimiterKnee = 0.9f;
// Speech is detected RELATIVE to the tracked noise floor, not against an absolute threshold: raw-array
// speech sits at ~−67 dBFS while normal-mic speech sits at ~−33, so no fixed gate separates the two.
// Gain starts at 1.0 and only moves once a block stands ≥12 dB above the noise floor — an absolute gate
// would lock the estimate onto room noise during the opening seconds and boost it ~30 dB before the
// first word pulled the gain back down (seen in the offline replay of a real session).
static const float kMicAgcSpeechOverNoise = 4.0f;   // +12 dB above the noise floor = speech
static const float kMicAgcNoiseFloorRise = 1.02f;   // floor tracks down instantly, up ~0.17 dB/block (~1.7 dB/s)
static const float kMicAgcMinRms = 1e-5f;           // ≈ −100 dBFS: digital silence never counts as speech
// A live mic never sits this quiet. Blocks below it are warm-up or zeroed buffers, and they must not
// seed the noise floor: a floor parked at −100 dBFS makes ordinary room noise clear the +12 dB gate,
// and the gain then locks onto the noise instead of speech (offline replay: room noise at −70 dBFS
// boosted to −35). Until a real block arrives the floor stays unseeded and no gain is applied.
static const float kMicAgcFloorMinRms = 3e-5f;      // ≈ −90 dBFS
// The gain holds at unity for the first few blocks while the floor is seeded, and the first-speech
// jump needs two consecutive speech blocks. Without both, a near-silent warm-up buffer (AVAudioEngine
// routinely delivers one — this file already handles `no_tap_buffers`) seeds the floor at −100 dBFS,
// the next block of ordinary room noise clears the +12 dB gate, and the jump locks the gain onto that
// noise. The faster floor recovery above bounds the same failure mid-session: from a floor collapsed
// by one quiet block it now takes ~3s, not ~140s, before room noise stops reading as speech.
static const int kMicAgcWarmupBlocks = 5;           // ~0.5s of floor seeding before the gain may move
static const int kMicAgcSpeechBlocksToLock = 2;     // consecutive speech blocks before the first jump
static const int kMicAgcStatusFirstBlocks = 50;     // first status event ~5s after the format is seen
static const int kMicAgcStatusEveryBlocks = 300;    // then ~every 30s while multi-channel

// Set on SaysoMicRouteRestartQueue whenever a fresh engine is built; consumed by the tap block so
// all state below is only ever touched on the tap's delivery thread (one tap exists at a time —
// MicEngineTeardownOnly removes the old tap before a new engine installs its own).
static std::atomic<bool> g_micTapStateResetRequested{true};
static int g_micTapLastChannels = 0;
static double g_micTapLastSampleRate = 0;
struct MicAgcState {
    float gain = 1.0f;
    float speechLevel = 0;
    float noiseFloor = 0;
    int blocks = 0;
    int speechRun = 0;
    void Reset() { *this = MicAgcState(); }
};
static MicAgcState g_micAgc;
static bool g_micLayoutMismatchReported = false;

// A multi-channel mic buffer we can't read: count the drop, and say why once per format (reset where
// the tap adopts a new format). Both the plain and the echo-cancellation paths of the mic tap block
// use it. Without the event, the only symptom is the JS stall watchdog restarting the engine.
static void SaysoMicReportLayoutDrop(AVAudioPCMBuffer* buffer, int channels, bool interleaved) {
    g_micTapDroppedLayout.fetch_add(1, std::memory_order_relaxed);
    if (g_micLayoutMismatchReported) return;
    g_micLayoutMismatchReported = true;
    const AudioBufferList* abl = buffer.audioBufferList;
    EmitLifecycleEvent("mic_downmix_layout_mismatch_failed channels=" + std::to_string(channels) +
                       " buffers=" + std::to_string(abl ? (int)abl->mNumberBuffers : -1) +
                       " interleaved=" + (interleaved ? "1" : "0"));
}

static std::string SaysoFormatDb(float linear) {
    char buf[16];
    snprintf(buf, sizeof(buf), "%.1f", linear > 0 ? 20.0 * log10(linear) : -120.0);
    return std::string(buf);
}

// Frames that are safely readable across every channel buffer — never trusts frameLength alone.
static int SaysoMicReadableFrames(AVAudioPCMBuffer* buffer, bool interleaved, int channels, size_t bytesPerSample) {
    const AudioBufferList* abl = buffer.audioBufferList;
    int frames = (int)buffer.frameLength;
    if (!abl || abl->mNumberBuffers == 0) return 0;
    if (interleaved) {
        size_t avail = abl->mBuffers[0].mDataByteSize / (bytesPerSample * (size_t)channels);
        return std::min(frames, (int)avail);
    }
    if ((int)abl->mNumberBuffers < channels) return 0;
    for (int c = 0; c < channels; c++) {
        size_t avail = abl->mBuffers[c].mDataByteSize / bytesPerSample;
        frames = std::min(frames, (int)avail);
    }
    return frames;
}

// Averages all channels into `out` (mono float32) and applies the AGC + soft limiter in place.
// Called only from the mic tap block for channels > 1.
static void SaysoMicDownmix(AVAudioPCMBuffer* buffer, bool isFloat32, bool interleaved, int channels,
                                    int frames, std::vector<float>& out) {
    out.resize(frames);
    const float invChannels = 1.0f / (float)channels;
    // Channel pointers hoisted out of the sample loop: `buffer.floatChannelData` is an ObjC property
    // access, and reading it per sample cost ~144k message sends/s on the tap thread.
    float* const* floatChannels = isFloat32 ? buffer.floatChannelData : nullptr;
    int16_t* const* int16Channels = isFloat32 ? nullptr : buffer.int16ChannelData;
    if ((isFloat32 && !floatChannels) || (!isFloat32 && !int16Channels)) {
        out.clear();
        return;
    }
    for (int i = 0; i < frames; i++) {
        float sum = 0;
        for (int c = 0; c < channels; c++) {
            if (isFloat32) {
                sum += interleaved ? floatChannels[0][i * channels + c] : floatChannels[c][i];
            } else {
                const int16_t v = interleaved ? int16Channels[0][i * channels + c] : int16Channels[c][i];
                sum += (float)v / 32768.0f;
            }
        }
        const float mono = sum * invChannels;
        out[i] = mono;
        }
    }

static void SaysoMicAgcApply(MicAgcState& st, float* x, int frames) {
    double sumSq = 0;
    for (int i = 0; i < frames; i++) sumSq += (double)x[i] * x[i];
    const float blockRms = frames > 0 ? (float)sqrt(sumSq / frames) : 0;
    const float prevGain = st.gain;

    if (blockRms >= kMicAgcFloorMinRms) {
        if (st.noiseFloor <= 0 || blockRms < st.noiseFloor) {
            st.noiseFloor = blockRms;
        } else {
            st.noiseFloor = std::min(st.noiseFloor * kMicAgcNoiseFloorRise, blockRms);
        }
    }

    const bool isSpeech = st.noiseFloor > 0 && blockRms > kMicAgcMinRms &&
                          blockRms > st.noiseFloor * kMicAgcSpeechOverNoise;
    st.speechRun = isSpeech ? st.speechRun + 1 : 0;

    // During warm-up only the floor is seeded; the gain stays at unity (audio untouched).
    if (isSpeech && st.blocks >= kMicAgcWarmupBlocks) {
        if (st.speechLevel <= 0) {
            if (st.speechRun >= kMicAgcSpeechBlocksToLock) {
                // First speech: jump straight to the right gain rather than ramping, so the opening
                // word isn't lost and a loud multi-channel interface isn't slammed into the limiter.
                st.speechLevel = blockRms;
                st.gain = std::min(kMicAgcMaxGain, std::max(1.0f, kMicAgcTargetRms / blockRms));
            }
        } else {
            // Fast attack, slow release on the speech-level estimate.
            const float coeff = blockRms > st.speechLevel ? 0.5f : 0.05f;
            st.speechLevel += coeff * (blockRms - st.speechLevel);
            const float desired = std::min(kMicAgcMaxGain, std::max(1.0f, kMicAgcTargetRms / st.speechLevel));
            st.gain = desired < st.gain ? desired : std::min(desired, st.gain * kMicAgcGainRisePerBlock);
        }
    }
    // Between words the gain holds — silence never pumps the noise floor up.

    for (int i = 0; i < frames; i++) {
        const float g = prevGain + (st.gain - prevGain) * ((float)i / (float)frames);
        float y = x[i] * g;
        const float a = fabs(y);
        if (a > kMicLimiterKnee) {
            const float headroom = 1.0f - kMicLimiterKnee;
            y = copysign(kMicLimiterKnee + headroom * (float)tanh((a - kMicLimiterKnee) / headroom), y);
        }
        x[i] = y;
    }
}

static void SaysoMicDownmixWithGain(AVAudioPCMBuffer* buffer, bool isFloat32, bool interleaved, int channels,
                                    int frames, std::vector<float>& out) {
    SaysoMicDownmix(buffer, isFloat32, interleaved, channels, frames, out);
    if (out.empty()) return;
    SaysoMicAgcApply(g_micAgc, out.data(), frames);
}

static MicAgcState g_micAgcPipe;
static std::vector<float> g_agcAccum;
static uint64_t g_agcAccumStampNs = 0;
static const size_t kAgcBlockFrames = 8;

// ~5s of 10 ms echo-pipeline frames.
static const size_t kEchoMicMaxPending = 512;

static void SaysoEchoDeliver(const int16_t* pcm, size_t n, float gainDb, uint64_t hostNs) {
    StreamingData* data = new StreamingData();
    data->audioData.assign(reinterpret_cast<const char*>(pcm), reinterpret_cast<const char*>(pcm) + n * sizeof(int16_t));
    data->sampleRate = sayso::echo::EchoPipeline::kSampleRate;
    data->channels = 1;
    data->bitDepth = 16;
    data->isFloat = false;
    data->gainDb = gainDb;
    data->hostTimeNs = hostNs;
    SaysoAudioPipePost(g_micAudioPipe, data, kEchoMicMaxPending);
}

static void SaysoEchoFlushAgcAccum() {
    if (g_agcAccum.empty()) return;
    std::vector<int16_t> pcm(g_agcAccum.size());
    for (size_t i = 0; i < pcm.size(); i++) pcm[i] = sayso::echo::FloatToS16(g_agcAccum[i]);
    SaysoEchoDeliver(pcm.data(), pcm.size(), 0.0f, g_agcAccumStampNs);
    g_agcAccum.clear();
}

static void SaysoEchoFrameSink(const int16_t* s, size_t n, uint64_t hostNs) {
    if (g_echoAgcResetRequested.exchange(false, std::memory_order_acq_rel)) {
        SaysoEchoFlushAgcAccum();
        g_micAgcPipe.Reset();
    }
    if (!g_echoMicMultiChannel.load(std::memory_order_relaxed)) {
        SaysoEchoFlushAgcAccum();
        SaysoEchoDeliver(s, n, 0.0f, hostNs);
        return;
    }
    if (g_agcAccum.empty()) g_agcAccumStampNs = hostNs;
    for (size_t i = 0; i < n; i++) g_agcAccum.push_back(sayso::echo::S16ToFloat(s[i]));
    if (g_agcAccum.size() < kAgcBlockFrames * n) return;
    SaysoMicAgcApply(g_micAgcPipe, g_agcAccum.data(), (int)g_agcAccum.size());
    g_micAgcPipe.blocks++;
    std::vector<int16_t> pcm(g_agcAccum.size());
    for (size_t i = 0; i < pcm.size(); i++) pcm[i] = sayso::echo::FloatToS16(g_agcAccum[i]);
    const float gainDb = g_micAgcPipe.gain > 0 ? (float)(20.0 * log10(g_micAgcPipe.gain)) : 0.0f;
    SaysoEchoDeliver(pcm.data(), pcm.size(), gainDb, g_agcAccumStampNs);
    g_agcAccum.clear();
}

static void SaysoEchoEngage();
static void SaysoEchoDisengage();

// Starts engine and blocks until the realtime tap enqueues at least one buffer (or timeout).
// SAYSO-347: `failReason`, when non-null, is set to one of "no_input_node" / "tap_install_failed" /
// "engine_start_failed" / "no_tap_buffers" on failure — the same collapsing bug this ticket fixed one
// level up (all four used to report as a single StartMicrophoneCapture-level "no_tap_buffers"), most
// importantly "engine_start_failed" carrying a real NSError that was previously NSLog'd and discarded.
// Default nullptr keeps the SaysoPerformMicRestartIfCapturing call site (which only needs the bool)
// unaffected.
static bool TryStartMicrophoneCaptureOnce(int waitForFirstTapMs, const char** failReason = nullptr) {
    g_micFirstTapSeen.store(false, std::memory_order_release);
    g_micTapStateResetRequested.store(true); // SAYSO-428: new engine → re-announce format, reset AGC
    // SAYSO-431: counters describe the current (or last failed) engine build only.
    g_micEngineBuilds.fetch_add(1);
    g_micEngineBuiltAtMs.store(SaysoRealtimeNowMs());
    g_micTapCallbacks.store(0);
    g_micTapDelivered.store(0);
    g_micTapDroppedNoHandle.store(0);
    g_micTapDroppedNoCallback.store(0);
    g_micTapDroppedEmpty.store(0);
    g_micTapDroppedLayout.store(0);
    g_micTapDroppedUnsupported.store(0);

    g_micEngine = [[AVAudioEngine alloc] init];
    g_micInputNode = [g_micEngine inputNode];

    if (!g_micInputNode) {
        NSLog(@"❌ [NATIVE] Failed to get input node from audio engine");
        // Reading inputNode already created the IO unit and its HAL listener — same hazard as teardown.
        SaysoQuarantineMicEngine(g_micEngine);
        g_micEngine = nullptr;
        if (failReason) *failReason = "no_input_node";
        return false;
    }

    SaysoObserveMicEngineConfigChange(g_micEngine);

    // Use nil format so the tap matches the hardware connection. Passing inputFormatForBus:0 can
    // raise NSException "Failed to create tap due to format mismatch" on some routes (e.g. after SCK).
    @try {
        [g_micInputNode installTapOnBus:0 bufferSize:4096 format:nil block:^(AVAudioPCMBuffer* buffer, AVAudioTime* when) {
        const uint64_t micCallbackNs = SaysoHostNowNs();
        if (!buffer) {
            return;
        }
        g_micTapCallbacks.fetch_add(1, std::memory_order_relaxed);
        g_micTapLastCallbackMs.store(SaysoRealtimeNowMs(), std::memory_order_relaxed);
        
        // No V8 access here: an open pipe is the "callback is set" signal (SAYSO-362).
        if (!SaysoAudioPipeIsOpen(g_micAudioPipe)) {
            g_micTapDroppedNoHandle.fetch_add(1, std::memory_order_relaxed);
            NSLog(@"⚠️ [NATIVE] Mic callback skipped - no microphone streaming callback set");
            return;
        }
        
        AVAudioFormat* bufferFormat = buffer.format;
        int channels = (int)bufferFormat.channelCount;
        int frameLength = (int)buffer.frameLength;
        g_micDiagTapSampleRate.store((int)bufferFormat.sampleRate, std::memory_order_relaxed);
        g_micDiagTapChannels.store(channels, std::memory_order_relaxed);
        g_micDiagTapCommonFormat.store((unsigned long)bufferFormat.commonFormat, std::memory_order_relaxed);
        if (frameLength <= 0 || channels <= 0) {
            g_micTapDroppedEmpty.fetch_add(1, std::memory_order_relaxed);
            return;
        }

        const bool isFloat32 = bufferFormat.commonFormat == AVAudioPCMFormatFloat32;
        const bool isInt16 = bufferFormat.commonFormat == AVAudioPCMFormatInt16;
        const bool interleaved = bufferFormat.isInterleaved;

        // SAYSO-428: (re)announce the input format on the first buffer of every engine build and on
        // any change, and reset the AGC so a new route never inherits the previous route's gain.
        if (g_micTapStateResetRequested.exchange(false) ||
            channels != g_micTapLastChannels || bufferFormat.sampleRate != g_micTapLastSampleRate) {
            g_micTapLastChannels = channels;
            g_micTapLastSampleRate = bufferFormat.sampleRate;
            g_micAgc.gain = 1.0f;
            g_micAgc.speechLevel = 0;
            g_micAgc.noiseFloor = 0;
            g_micAgc.blocks = 0;
            g_micAgc.speechRun = 0;
            g_micLayoutMismatchReported = false;
            g_micStamps.Rebase();
            g_echoAgcResetRequested.store(true, std::memory_order_release);
            const bool downmix = channels > 1 && (isFloat32 || isInt16);
            EmitLifecycleEvent("mic_input_format sample_rate=" + std::to_string((int)bufferFormat.sampleRate) +
                               " channels=" + std::to_string(channels) +
                               " interleaved=" + (interleaved ? "1" : "0") +
                               " common_format=" + std::to_string((unsigned long)bufferFormat.commonFormat) +
                               " downmix=" + (downmix ? "1" : "0") + " agc=" + (downmix ? "1" : "0"));
        }

        if (g_echoEngaged.load(std::memory_order_acquire) && g_echoPipe && (isFloat32 || isInt16)) {
            uint64_t echoStampNs = 0;
            const bool echoStampMeasured = SaysoHostNsFromAVAudioTime(when, echoStampNs);
            const int echoRate = (int)bufferFormat.sampleRate;
            size_t pushed = 0;
            if (channels > 1) {
                const int frames = SaysoMicReadableFrames(buffer, interleaved, channels, isFloat32 ? sizeof(float) : sizeof(int16_t));
                std::vector<float> mono;
                if (frames > 0) SaysoMicDownmix(buffer, isFloat32, interleaved, channels, frames, mono);
                if (mono.empty()) {
                    SaysoMicReportLayoutDrop(buffer, channels, interleaved);  // SAYSO-716
                    return;
                }
                pushed = mono.size();
                if (!echoStampMeasured) echoStampNs = SaysoEstimateStampNs(micCallbackNs, pushed, bufferFormat.sampleRate);
                g_echoMicMultiChannel.store(true, std::memory_order_relaxed);
                g_echoPipe->PushMic(mono.data(), pushed, 1, echoRate, echoStampNs);
            } else {
                pushed = (size_t)frameLength;
                if (!echoStampMeasured) echoStampNs = SaysoEstimateStampNs(micCallbackNs, pushed, bufferFormat.sampleRate);
                g_echoMicMultiChannel.store(false, std::memory_order_relaxed);
                if (isFloat32) {
                    float* const* fc = buffer.floatChannelData;
                    if (!fc) { g_micTapDroppedLayout.fetch_add(1, std::memory_order_relaxed); return; }
                    g_echoPipe->PushMic(fc[0], pushed, 1, echoRate, echoStampNs);
                } else {
                    int16_t* const* ic = buffer.int16ChannelData;
                    if (!ic) { g_micTapDroppedLayout.fetch_add(1, std::memory_order_relaxed); return; }
                    g_echoPipe->PushMic(ic[0], pushed, 1, echoRate, echoStampNs);
                }
            }
            g_micStamps.Observe(echoStampNs, pushed, bufferFormat.sampleRate, echoStampMeasured, micCallbackNs);
            g_micFirstTapSeen.store(true, std::memory_order_release);
            g_micTapDelivered.fetch_add(1, std::memory_order_relaxed);
            g_micTapLastDeliveredMs.store(SaysoRealtimeNowMs(), std::memory_order_relaxed);
            return;
        }

        StreamingData* streamData = new StreamingData();
        size_t dataSize = 0;

        if (channels > 1 && (isFloat32 || isInt16)) {
            // SAYSO-428: average channels (either layout) into mono float32 + AGC. Emitting mono keeps
            // the JS converter's interleaved-downmix path out of the mic pipeline entirely.
            const int frames = SaysoMicReadableFrames(buffer, interleaved, channels, isFloat32 ? sizeof(float) : sizeof(int16_t));
            if (frames <= 0) {
                // Without this the tap would drop every buffer for the whole session with no
                // diagnostic, and the only symptom would be the JS stall watchdog restarting the
                // engine in a loop.
                SaysoMicReportLayoutDrop(buffer, channels, interleaved);
                delete streamData;
                return;
            }
            std::vector<float> mono;
            SaysoMicDownmixWithGain(buffer, isFloat32, interleaved, channels, frames, mono);
            dataSize = (size_t)frames * sizeof(float);
            streamData->audioData.resize(dataSize);
            memcpy(streamData->audioData.data(), mono.data(), dataSize);
            streamData->bitDepth = 32;
            streamData->isFloat = true;
            streamData->gainDb = g_micAgc.gain > 0 ? (float)(20.0 * log10(g_micAgc.gain)) : 0.0f;
            channels = 1;

            g_micAgc.blocks++;
            if (g_micAgc.blocks == kMicAgcStatusFirstBlocks ||
                (g_micAgc.blocks > kMicAgcStatusFirstBlocks &&
                 (g_micAgc.blocks - kMicAgcStatusFirstBlocks) % kMicAgcStatusEveryBlocks == 0)) {
                EmitLifecycleEvent("mic_agc_status gain_db=" + SaysoFormatDb(g_micAgc.gain) +
                                   " speech_db=" + (g_micAgc.speechLevel > 0 ? SaysoFormatDb(g_micAgc.speechLevel) : std::string("none")) +
                                   " noise_db=" + SaysoFormatDb(g_micAgc.noiseFloor) +
                                   " source_channels=" + std::to_string(g_micTapLastChannels));
            }
        } else if (isFloat32) {
            float* floatData = buffer.floatChannelData[0];
            dataSize = frameLength * channels * sizeof(float);
            streamData->audioData.resize(dataSize);
            memcpy(streamData->audioData.data(), floatData, dataSize);
            streamData->bitDepth = 32;
            streamData->isFloat = true;
        } else if (bufferFormat.commonFormat == AVAudioPCMFormatInt16) {
            int16_t* intData = buffer.int16ChannelData[0];
            dataSize = frameLength * channels * sizeof(int16_t);
            streamData->audioData.resize(dataSize);
            memcpy(streamData->audioData.data(), intData, dataSize);
            streamData->bitDepth = 16;
            streamData->isFloat = false;
        } else {
            g_micTapDroppedUnsupported.fetch_add(1, std::memory_order_relaxed);
            NSLog(@"⚠️ [NATIVE] Unsupported audio format: %lu", (unsigned long)bufferFormat.commonFormat);
            delete streamData;
            return;
        }
        
        streamData->sampleRate = bufferFormat.sampleRate;
        streamData->channels = channels;
        
        uint64_t micStampNs = 0;
        const bool micStampMeasured = SaysoHostNsFromAVAudioTime(when, micStampNs);
        const size_t micSentFrames = streamData->audioData.size() / ((size_t)(streamData->bitDepth / 8) * (size_t)channels);
        if (!micStampMeasured) micStampNs = SaysoEstimateStampNs(micCallbackNs, micSentFrames, bufferFormat.sampleRate);
        g_micStamps.Observe(micStampNs, micSentFrames, bufferFormat.sampleRate, micStampMeasured, micCallbackNs);
        streamData->hostTimeNs = micStampNs;
        
        // Re-checked under the lock: JS may have cleared the callback since the check above.
        if (!SaysoAudioPipePost(g_micAudioPipe, streamData)) {
            g_micTapDroppedNoHandle.fetch_add(1, std::memory_order_relaxed);
            return;
        }
        g_micFirstTapSeen.store(true, std::memory_order_release);
        g_micTapDelivered.fetch_add(1, std::memory_order_relaxed);
        g_micTapLastDeliveredMs.store(SaysoRealtimeNowMs(), std::memory_order_relaxed);
    }];
    } @catch (NSException *ex) {
        NSLog(@"❌ [NATIVE] installTapOnBus failed: %@ — %@", ex.name, ex.reason);
        MicEngineTeardownOnly();
        if (failReason) *failReason = "tap_install_failed";
        return false;
    }

    NSError* error = nil;
    // Set before starting: the config-change observer is already attached and can mark the engine
    // stopped while startAndReturnError is still returning. Storing the result afterwards would
    // overwrite that with `true`. A failed start clears it again via MicEngineTeardownOnly below.
    g_micEngineRunning.store(true);
    BOOL ok = [g_micEngine startAndReturnError:&error];

    if (!ok) {
        NSLog(@"❌ [NATIVE] Failed to start microphone capture: %@ (code=%ld)",
              error.localizedDescription, (long)error.code);
        MicEngineTeardownOnly();
        if (failReason) *failReason = "engine_start_failed";
        return false;
    }

    if (!WaitForMicFirstTapMs(waitForFirstTapMs)) {
        NSLog(@"⚠️ [NATIVE] Mic engine started but no tap buffers within %d ms — tearing down for retry",
              waitForFirstTapMs);
        MicEngineTeardownOnly();
        if (failReason) *failReason = "no_tap_buffers";
        return false;
    }

    return true;
}

static dispatch_queue_t SaysoMicRouteRestartQueue() {
    static dispatch_queue_t q;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        q = dispatch_queue_create("com.sayso.micRouteRestart", DISPATCH_QUEUE_SERIAL);
    });
    return q;
}

// SAYSO-353: backoff schedule after SaysoPerformMicRestartIfCapturing's two immediate attempts both
// fail. Retries continue at the last (4s) step once the list is exhausted, until the ~30s ceiling
// (measured from g_micRouteRecoveryStartMs, not from each individual retry) is reached. Replaces
// the old behavior of permanently latching g_isMicCapturing false after one failed attempt pair.
static const int64_t kMicRouteRecoveryBackoffMs[] = {250, 500, 1000, 2000, 4000};
static const size_t kMicRouteRecoveryBackoffSteps =
    sizeof(kMicRouteRecoveryBackoffMs) / sizeof(kMicRouteRecoveryBackoffMs[0]);
static const int64_t kMicRouteRecoveryCeilingMs = 30000;

static void SaysoAttemptMicRouteRecovery(AudioDeviceID targetDevice, size_t stepIndex, uint64_t wave,
                                          bool leavingBluetooth);

// SAYSO-353: shared "is this dispatched step still relevant" predicate for every guarded
// dispatch_after in the mic route-restart chain (the debounce chain's two stages, and the backoff
// retry chain) — factored out after review found the near-identical hand-written copies of this
// check error-prone to keep in sync (one of them failing to clear g_micRouteRecovering on a stale
// generation was a real bug). Pure predicate, no side effects — callers own their own cleanup on
// `false` (StopMicrophoneCapture/StartMicrophoneCapture are the authoritative resetters for
// g_micRouteRecovering now, not this check; see those methods).
static bool SaysoMicRouteStepStillValid(uint64_t wave) {
    return g_isMicCapturing.load() && wave == g_micRouteRestartGeneration.load(std::memory_order_acquire);
}

// Schedules the next backoff attempt, or gives up and reports terminal failure once the ~30s
// ceiling is reached. `wave` pins this chain to the generation it started under — a newer
// device-change notification bumping the generation invalidates it, same mechanism
// SaysoScheduleMicRouteDebouncedRestart already uses for its own debounce chain, so an in-flight
// recovery for a stale target device doesn't fight a fresh one for the current target.
// `leavingBluetooth` is carried through from the original SaysoPerformMicRestartIfCapturing call so
// every retry in the chain keeps the widened first-tap-wait, not just the first two immediate
// attempts (review finding: this used to fall back to the un-widened 1200ms mid-recovery).
static void SaysoScheduleMicRouteRecoveryRetry(AudioDeviceID targetDevice, size_t stepIndex, uint64_t wave,
                                                bool leavingBluetooth) {
    int64_t elapsedMs = SaysoNowMs() - g_micRouteRecoveryStartMs;
    if (elapsedMs >= kMicRouteRecoveryCeilingMs) {
        g_micRouteRecovering = false;
        NSLog(@"❌ [NATIVE] Mic route recovery FAILED after %lldms (ceiling reached) — mic capture remains "
              @"logically active but not producing audio; a future device change will retry",
              (long long)elapsedMs);
        EmitLifecycleEvent("mic_route_recovery_failed elapsedMs=" + std::to_string(elapsedMs));
        return;
    }

    int64_t delayMs = kMicRouteRecoveryBackoffMs[std::min(stepIndex, kMicRouteRecoveryBackoffSteps - 1)];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayMs * NSEC_PER_MSEC), SaysoMicRouteRestartQueue(), ^{
        if (!SaysoMicRouteStepStillValid(wave)) {
            return;
        }
        SaysoAttemptMicRouteRecovery(targetDevice, stepIndex, wave, leavingBluetooth);
    });
}

// One retry attempt in the backoff sequence. Runs on SaysoMicRouteRestartQueue.
static void SaysoAttemptMicRouteRecovery(AudioDeviceID targetDevice, size_t stepIndex, uint64_t wave,
                                          bool leavingBluetooth) {
    NSLog(@"🔁 [NATIVE] Mic route recovery: attempt %zu for default input id=%u (elapsed=%lldms)%s",
          stepIndex + 1, (unsigned)targetDevice, (long long)(SaysoNowMs() - g_micRouteRecoveryStartMs),
          leavingBluetooth ? " [leaving Bluetooth — widened]" : "");

    MicEngineTeardownOnly();
    bool ok = TryStartMicrophoneCaptureOnce(leavingBluetooth ? 2500 : 1200);

    if (ok) {
        g_micOpenedInputDeviceId = targetDevice;
        g_micRouteRecovering = false;
        int64_t elapsedMs = SaysoNowMs() - g_micRouteRecoveryStartMs;
        NSLog(@"✅ [NATIVE] Mic route recovery succeeded on attempt %zu (%lldms); now following default input "
              @"id=%u", stepIndex + 1, (long long)elapsedMs, (unsigned)targetDevice);
        EmitLifecycleEvent("mic_route_recovery_succeeded elapsedMs=" + std::to_string(elapsedMs) +
                            " attempts=" + std::to_string(stepIndex + 1));
        return;
    }

    SaysoScheduleMicRouteRecoveryRetry(targetDevice, stepIndex + 1, wave, leavingBluetooth);
}

// Runs on SaysoMicRouteRestartQueue. Restarts AVAudioEngine so capture follows the new OS default input.
// When `forcedAfterDefaultInputNotification` is YES, always teardown+restart if capture is active: Core Audio
// can fire default-input changes for route/format churn where the HAL default id still matches
// `g_micOpenedInputDeviceId` while AVAudioEngine is stuck on a dead Bluetooth path (e.g. AirPods removed).
// `leavingBluetoothHint` is computed once by the caller (SaysoScheduleMicRouteDebouncedRestart) against
// g_micOpenedInputDeviceId before the debounce/stability delays elapse — safe to reuse here since this
// function only ever runs at the end of that same dispatch chain on this single serial queue, so nothing
// else can have mutated g_micOpenedInputDeviceId in between (a competing stop/restart would already have
// invalidated the chain via the generation check before reaching this call).
static void SaysoPerformMicRestartIfCapturing(BOOL forcedAfterDefaultInputNotification, bool leavingBluetoothHint) {
    if (!g_isMicCapturing) {
        return;
    }
    if (!SaysoAudioPipeIsOpen(g_micAudioPipe)) {   // no V8 access off the JS thread
        return;
    }

    AudioDeviceID currentDefault = SaysoGetCurrentDefaultInputDeviceID();
    if (currentDefault == kAudioObjectUnknown) {
        NSLog(@"🔊 [NATIVE] Mic route restart skipped: could not read default input device");
        return;
    }

    if (!forcedAfterDefaultInputNotification && currentDefault == g_micOpenedInputDeviceId &&
        g_micEngine != nullptr) {
        NSLog(@"🔊 [NATIVE] Mic route restart skipped: default id %u unchanged and engine present",
              (unsigned)currentDefault);
        return;
    }

    if (forcedAfterDefaultInputNotification && currentDefault == g_micOpenedInputDeviceId &&
        g_micEngine != nullptr) {
        NSLog(@"🔊 [NATIVE] Mic route: forced restart after default-input notification (id %u unchanged — "
              @"rebinding engine/tap)",
              (unsigned)currentDefault);
    }

    // SAYSO-353: leaving Bluetooth needs a longer first tap-wait — the HFP path can still be
    // collapsing in the background for a few hundred ms even though the HAL default has already
    // flipped to the fallback device, and a fresh engine can transiently fail to get tap buffers
    // during that window despite not being bound to the Bluetooth device at all.
    const bool leavingBluetooth = leavingBluetoothHint;

    NSLog(@"🔊 [NATIVE] Mic route: restarting engine for default input id=%u (previous opened id=%u)%s",
          (unsigned)currentDefault, (unsigned)g_micOpenedInputDeviceId,
          leavingBluetooth ? " [leaving Bluetooth — widened first attempt]" : "");

    MicEngineTeardownOnly();

    const int kFirstTapWaitMs = leavingBluetooth ? 2500 : 1200;
    const int kRetryTapWaitMs = 1500;
    bool ok = TryStartMicrophoneCaptureOnce(kFirstTapWaitMs);
    if (!ok) {
        NSLog(@"🎤 [NATIVE] Mic route: repeating capture once after default change");
        ok = TryStartMicrophoneCaptureOnce(kRetryTapWaitMs);
    }

    if (ok) {
        g_micOpenedInputDeviceId = currentDefault;
        // A fresh notification can succeed immediately while a PREVIOUS notification's recovery
        // was still in flight (stale g_micRouteRecovering=true) — clear it so a later failure gets
        // its own fresh ceiling instead of inheriting a stale in-progress state.
        g_micRouteRecovering = false;
        NSLog(@"✅ [NATIVE] Mic route restart succeeded; now following default input id=%u",
              (unsigned)currentDefault);
    } else {
        // SAYSO-353: no longer latches g_isMicCapturing off. Capture stays logically active and
        // hands off to the backoff recovery loop instead of giving up after ~2.9s.
        NSLog(@"⚠️ [NATIVE] Mic route: immediate attempts failed for default input id=%u — entering backoff "
              @"recovery", (unsigned)currentDefault);
        // Deliberately NOT reset to kAudioObjectUnknown here (review finding): this is read by the
        // NEXT SaysoScheduleMicRouteDebouncedRestart's `changed`/leavingBluetooth check if another
        // notification arrives while this recovery episode is still in flight. Clearing it would
        // make that check always see "unchanged" and silently fall back to the un-widened slow path
        // for the rest of the recovery — exactly the scenario the widening exists for. It's still
        // safe to leave stale here: the only other reader (the `!forced && unchanged && engine
        // present` skip a few lines up) also requires g_micEngine != nullptr, which is false for the
        // whole time this variable would be "wrong" (engine is torn down during recovery).
        // Only start the ~30s ceiling clock on the FIRST failure of a recovery episode — a
        // Bluetooth device flapping through repeated notifications must not get a fresh 30s budget
        // on every single one of them, or the ceiling (and the Sentry/UI alert it gates) can be
        // evaded indefinitely by exactly the scenario this ticket's widened timing exists for.
        if (!g_micRouteRecovering.exchange(true)) {
            g_micRouteRecoveryStartMs = SaysoNowMs();
            EmitLifecycleEvent("mic_route_recovery_started");
        }
        SaysoScheduleMicRouteRecoveryRetry(currentDefault, 0,
                                            g_micRouteRestartGeneration.load(std::memory_order_acquire),
                                            leavingBluetooth);
    }
}

// Coalesces rapid default-input notifications. Each notification bumps `g_micRouteRestartGeneration`
// so earlier timers no-op.
// Fast path: HAL default id != id we opened the engine against → short delays so we don't leave the
// tap on a dead Bluetooth path for hundreds of ms while the user is already on built-in mic.
// Leaving-Bluetooth path (SAYSO-353): id changed AND the device being left was Bluetooth → the HFP
// teardown continues in the background past the fast-path window, so widen the delay to ~400-600ms
// rather than treat it identically to a wired/built-in switch.
// Slow path: same id (stuck engine / spurious notify) → longer debounce + stability to absorb flap.
static void SaysoScheduleMicRouteDebouncedRestart() {
    dispatch_async(SaysoMicRouteRestartQueue(), ^{
        if (!g_isMicCapturing) {
            return;
        }

        AudioDeviceID halNow = SaysoGetCurrentDefaultInputDeviceID();
        const bool changed =
            (halNow != kAudioObjectUnknown && g_micOpenedInputDeviceId != kAudioObjectUnknown &&
             halNow != g_micOpenedInputDeviceId);
        const bool leavingBluetooth = changed && SaysoIsBluetoothInputDevice(g_micOpenedInputDeviceId);
        const bool fastPath = changed && !leavingBluetooth;

        const int64_t debounceNs =
            fastPath ? (80 * NSEC_PER_MSEC) : leavingBluetooth ? (450 * NSEC_PER_MSEC) : (600 * NSEC_PER_MSEC);
        const int64_t stabilityDelayNs =
            fastPath ? (60 * NSEC_PER_MSEC) : (150 * NSEC_PER_MSEC);

        if (fastPath) {
            NSLog(@"🔊 [NATIVE] Mic route: fast-path schedule (HAL default %u ≠ opened %u) debounce=%lldms "
                  @"stability=%lldms",
                  (unsigned)halNow, (unsigned)g_micOpenedInputDeviceId, (long long)(debounceNs / NSEC_PER_MSEC),
                  (long long)(stabilityDelayNs / NSEC_PER_MSEC));
        } else if (leavingBluetooth) {
            NSLog(@"🔊 [NATIVE] Mic route: leaving-Bluetooth schedule (HAL default %u ≠ opened %u, opened was "
                  @"Bluetooth) debounce=%lldms stability=%lldms",
                  (unsigned)halNow, (unsigned)g_micOpenedInputDeviceId, (long long)(debounceNs / NSEC_PER_MSEC),
                  (long long)(stabilityDelayNs / NSEC_PER_MSEC));
        }

        const uint64_t wave = g_micRouteRestartGeneration.fetch_add(1, std::memory_order_acq_rel) + 1;

        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, debounceNs), SaysoMicRouteRestartQueue(), ^{
            if (!SaysoMicRouteStepStillValid(wave)) {
                return;
            }

            AudioDeviceID firstDefault = SaysoGetCurrentDefaultInputDeviceID();
            if (firstDefault == kAudioObjectUnknown) {
                NSLog(@"🔊 [NATIVE] Mic route debounce fired: could not read default input — skipping restart");
                return;
            }

            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, stabilityDelayNs), SaysoMicRouteRestartQueue(), ^{
                if (!SaysoMicRouteStepStillValid(wave)) {
                    return;
                }

                AudioDeviceID secondDefault = SaysoGetCurrentDefaultInputDeviceID();
                if (secondDefault == kAudioObjectUnknown) {
                    return;
                }
                if (firstDefault != secondDefault) {
                    NSLog(@"🔊 [NATIVE] Mic route: default input still changing (%u → %u) — coalescing again",
                          (unsigned)firstDefault, (unsigned)secondDefault);
                    SaysoScheduleMicRouteDebouncedRestart();
                    return;
                }
                SaysoPerformMicRestartIfCapturing(YES, leavingBluetooth);
            });
        });
    });
}

// SAYSO-347: StartMicrophoneCapture used to collapse three distinct failure modes (wiring bug,
// teardown/lifecycle race, audio-route problem) into a bare `false`, indistinguishable in Sentry.
// Success still returns plain `true` for JS-side backward compatibility with a stale native build;
// failure now returns { ok: false, reason } so callers can propagate a specific, greppable cause.
static Local<Value> MicStartResult(bool ok, const char* reason = nullptr) {
    if (ok) {
        return Nan::New<v8::Boolean>(true);
    }
    Local<Object> result = Nan::New<Object>();
    Nan::Set(result, Nan::New("ok").ToLocalChecked(), Nan::New<v8::Boolean>(false));
    if (reason) {
        Nan::Set(result, Nan::New("reason").ToLocalChecked(), Nan::New<String>(reason).ToLocalChecked());
    }
    return result;
}

// Start microphone capture for streaming
// SAYSO-361: the actual engine work (TryStartMicrophoneCaptureOnce) now runs inside
// dispatch_sync(SaysoMicRouteRestartQueue(), ...) — the same queue SaysoPerformMicRestartIfCapturing
// already uses for route-change restarts. Previously this NAN method touched g_micEngine directly
// from the V8 thread while the route-restart path touched it from a background queue; funneling both
// through one serial queue means the engine is now only ever touched from one thread context — that
// serialization is the sole synchronization mechanism, no mutex needed on top of it. dispatch_sync
// keeps this call synchronous (the JS-facing
// NAN contract is frozen — see docs/NATIVE_AUDIO_CONTRACT.md) and the dispatched block makes no V8
// calls, per this file's existing audio-thread convention (info.GetReturnValue() is only touched
// after dispatch_sync returns, back on the calling V8 thread).
NAN_METHOD(StartMicrophoneCapture) {
    NSLog(@"🎤 [NATIVE] Starting microphone capture");

    if (g_micStreamingCallback.IsEmpty()) {
        NSLog(@"⚠️ [NATIVE] Microphone streaming callback is empty - cannot capture microphone");
        info.GetReturnValue().Set(MicStartResult(false, "callback_empty"));
        return;
    }

    SaysoAudioPipeOpen(g_micAudioPipe, MicStreamingAsyncCallback);

    __block bool alreadyActive = false;
    __block bool started = false;
    __block const char* failReason = nullptr;

    dispatch_sync(SaysoMicRouteRestartQueue(), ^{
        // SAYSO-353 review finding: an explicit Start is an authoritative "any prior recovery state
        // no longer applies" signal — without this, g_micRouteRecovering can get stuck true forever
        // if a stale backoff retry's generation check invalidates it out from under a Stop-then-
        // quick-Start sequence (neither Stop nor Start otherwise touch the flag, and nothing else
        // reliably resolves it in that specific window).
        g_micRouteRecovering = false;

        if (g_isMicCapturing) {
            alreadyActive = true;
            return;
        }

        SaysoEchoEngage();

        const int kFirstTapWaitMs = 1200;
        const int kRetryTapWaitMs = 1500;

        if (!TryStartMicrophoneCaptureOnce(kFirstTapWaitMs, &failReason)) {
            NSLog(@"🎤 [NATIVE] Mic: repeating capture once (cold start / Bluetooth input path) — first attempt failed: %s",
                  failReason ? failReason : "unknown");
            if (!TryStartMicrophoneCaptureOnce(kRetryTapWaitMs, &failReason)) {
                NSLog(@"❌ [NATIVE] Microphone capture failed after retry: %s", failReason ? failReason : "unknown");
                g_micOpenedInputDeviceId = kAudioObjectUnknown;
                SaysoEchoDisengage();
                return;
            }
        }

        g_isMicCapturing = true;
        g_micOpenedInputDeviceId = SaysoGetCurrentDefaultInputDeviceID();
        NSLog(@"✅ [NATIVE] Microphone capture started successfully (first tap received); default input id=%u",
              (unsigned)g_micOpenedInputDeviceId);
        started = true;
    });

    if (alreadyActive) {
        NSLog(@"⚠️ [NATIVE] Microphone capture already active");
        info.GetReturnValue().Set(MicStartResult(false, "already_active"));
        return;
    }

    if (!started) {
        info.GetReturnValue().Set(MicStartResult(false, failReason ? failReason : "no_tap_buffers"));
        return;
    }

    info.GetReturnValue().Set(MicStartResult(true));
}

// Stop microphone capture
// SAYSO-361: teardown now runs inside dispatch_sync(SaysoMicRouteRestartQueue(), ...) for the same
// reason as StartMicrophoneCapture above — one canonical thread context for all engine lifecycle work.
NAN_METHOD(StopMicrophoneCapture) {
    NSLog(@"🎤 [NATIVE] Stopping microphone capture");

    g_micRouteRestartGeneration.fetch_add(1, std::memory_order_acq_rel);

    dispatch_sync(SaysoMicRouteRestartQueue(), ^{
        MicEngineTeardownOnly();
        g_isMicCapturing = false;
        g_micOpenedInputDeviceId = kAudioObjectUnknown;
        // SAYSO-353 review finding: same reasoning as StartMicrophoneCapture above — an explicit
        // Stop is authoritative and must not leave a stale recovery flag behind for the next session.
        g_micRouteRecovering = false;
    });
    SaysoEchoDisengage();

    // Note: On macOS, no audio session to deactivate
    NSLog(@"✅ [NATIVE] Microphone capture stopped");
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// Check if mic capture is active
NAN_METHOD(IsMicrophoneCaptureActive) {
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(g_isMicCapturing.load()));
}

// SAYSO-353: lets JS-side recovery logic (the mid-session stall watchdog) check whether the
// native backoff recovery loop is already in flight before starting its own stop/start cycle —
// without this, the two mechanisms can fire close enough together to interrupt each other,
// discarding the native side's Bluetooth-aware widened timing for a generic cold restart.
NAN_METHOD(IsMicRouteRecovering) {
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(g_micRouteRecovering.load()));
}

// ─── SAYSO-431: mic diagnostics snapshot ──────────────────────────────────────
// Point-in-time answer to "why did the mic stop": what the OS default input is and whether another
// process holds it, whether our engine is still running, when the route/graph last changed, and
// whether the tap received buffers at all. Attached to the stall and mic-start-failure Sentry events.
//
// Async on purpose. HAL property reads are synchronous IPC to coreaudiod, which is exactly the
// daemon that is misbehaving when these events fire; a sync NAN call could block the main process
// indefinitely. The reads run on a GCD utility queue and the promise settles via uv_async (same
// ownership model as PendingSckStart: the block is the only writer and sends exactly once, the JS
// thread closes the handle and frees). At most one snapshot is in flight — if coreaudiod hangs, later
// calls resolve null immediately instead of parking one GCD thread per stall tick.
struct PendingMicDiagnostics {
    uv_async_t async;
    Nan::Persistent<v8::Promise::Resolver> resolver;
    int64_t takenAtMs = 0;
    SaysoMicDeviceSnapshot defaultInput;
    bool hasOpened = false;       // opened device differs from the default and is known
    SaysoMicDeviceSnapshot openedInput;
    AudioDeviceID openedId = kAudioObjectUnknown;
    bool capturing = false;
    bool routeRecovering = false;
    bool engineRunning = false;
    uint64_t engineBuilds = 0;
    int64_t engineBuiltAtMs = 0;
    int64_t lastDefaultInputChangeMs = 0;
    int64_t lastEngineConfigChangeMs = 0;
    uint64_t engineConfigChanges = 0;
    uint64_t tapCallbacks = 0;
    uint64_t tapDelivered = 0;
    uint64_t tapDroppedNoHandle = 0;
    uint64_t tapDroppedNoCallback = 0;
    uint64_t tapDroppedEmpty = 0;
    uint64_t tapDroppedLayout = 0;
    uint64_t tapDroppedUnsupported = 0;
    int64_t tapLastCallbackMs = 0;
    int64_t tapLastDeliveredMs = 0;
    int tapSampleRate = 0;
    int tapChannels = 0;
    unsigned long tapCommonFormat = 0;
};

static std::atomic<bool> g_micDiagnosticsInFlight{false};

static Local<Value> SaysoMsSinceOrNull(int64_t nowMs, int64_t thenMs) {
    if (thenMs <= 0) {
        return Nan::Null();
    }
    return Nan::New<Number>((double)std::max<int64_t>(0, nowMs - thenMs));
}

static Local<Object> SaysoMicDeviceSnapshotToJs(const SaysoMicDeviceSnapshot& d) {
    Local<Object> o = Nan::New<Object>();
    auto str = [](bool has, const std::string& v) -> Local<Value> {
        return has ? Local<Value>(Nan::New<String>(v.c_str()).ToLocalChecked()) : Local<Value>(Nan::Null());
    };
    auto tri = [](int v) -> Local<Value> {
        return v < 0 ? Local<Value>(Nan::Null()) : Local<Value>(Nan::New<v8::Boolean>(v == 1));
    };
    Nan::Set(o, Nan::New("id").ToLocalChecked(), Nan::New<Number>((double)d.id));
    Nan::Set(o, Nan::New("name").ToLocalChecked(), str(d.hasName, d.name));
    Nan::Set(o, Nan::New("uid").ToLocalChecked(), str(d.hasUid, d.uid));
    Nan::Set(o, Nan::New("transport").ToLocalChecked(),
             Nan::New<String>(SaysoTransportTypeName(d.transport)).ToLocalChecked());
    Nan::Set(o, Nan::New("nominalSampleRate").ToLocalChecked(),
             d.nominalSampleRate > 0 ? Local<Value>(Nan::New<Number>(d.nominalSampleRate)) : Local<Value>(Nan::Null()));
    Nan::Set(o, Nan::New("inputChannels").ToLocalChecked(),
             d.inputChannels >= 0 ? Local<Value>(Nan::New<Number>(d.inputChannels)) : Local<Value>(Nan::Null()));
    Nan::Set(o, Nan::New("isAlive").ToLocalChecked(), tri(d.isAlive));
    Nan::Set(o, Nan::New("isRunningSomewhere").ToLocalChecked(), tri(d.isRunningSomewhere));
    Nan::Set(o, Nan::New("hogModePid").ToLocalChecked(),
             d.hasHogPid ? Local<Value>(Nan::New<Number>((double)d.hogPid)) : Local<Value>(Nan::Null()));
    Nan::Set(o, Nan::New("inputMuted").ToLocalChecked(), tri(d.muted));
    Nan::Set(o, Nan::New("inputVolume").ToLocalChecked(),
             d.volume >= 0 ? Local<Value>(Nan::New<Number>(d.volume)) : Local<Value>(Nan::Null()));
    return o;
}

static void MicDiagnosticsSettledCb(uv_async_t* handle) {
    PendingMicDiagnostics* p = static_cast<PendingMicDiagnostics*>(handle->data);
    if (!p) {
        return;
    }
    Nan::HandleScope scope;
    Isolate* isolate = Isolate::GetCurrent();
    Local<Context> context = isolate->GetCurrentContext();
    Local<Promise::Resolver> res = Nan::New(p->resolver);
    p->resolver.Reset();

    const int64_t now = p->takenAtMs;
    Local<Object> result = Nan::New<Object>();
    Nan::Set(result, Nan::New("defaultInput").ToLocalChecked(),
             p->defaultInput.id != kAudioObjectUnknown ? Local<Value>(SaysoMicDeviceSnapshotToJs(p->defaultInput))
                                                       : Local<Value>(Nan::Null()));
    Nan::Set(result, Nan::New("openedInputId").ToLocalChecked(),
             p->openedId != kAudioObjectUnknown ? Local<Value>(Nan::New<Number>((double)p->openedId))
                                                : Local<Value>(Nan::Null()));
    Nan::Set(result, Nan::New("openedInput").ToLocalChecked(),
             p->hasOpened ? Local<Value>(SaysoMicDeviceSnapshotToJs(p->openedInput)) : Local<Value>(Nan::Null()));
    Nan::Set(result, Nan::New("capturing").ToLocalChecked(), Nan::New<v8::Boolean>(p->capturing));
    Nan::Set(result, Nan::New("routeRecovering").ToLocalChecked(), Nan::New<v8::Boolean>(p->routeRecovering));
    Nan::Set(result, Nan::New("engineRunning").ToLocalChecked(), Nan::New<v8::Boolean>(p->engineRunning));
    Nan::Set(result, Nan::New("engineBuilds").ToLocalChecked(), Nan::New<Number>((double)p->engineBuilds));
    Nan::Set(result, Nan::New("msSinceEngineBuilt").ToLocalChecked(), SaysoMsSinceOrNull(now, p->engineBuiltAtMs));
    Nan::Set(result, Nan::New("msSinceDefaultInputChange").ToLocalChecked(),
             SaysoMsSinceOrNull(now, p->lastDefaultInputChangeMs));
    Nan::Set(result, Nan::New("msSinceEngineConfigChange").ToLocalChecked(),
             SaysoMsSinceOrNull(now, p->lastEngineConfigChangeMs));
    Nan::Set(result, Nan::New("engineConfigChanges").ToLocalChecked(), Nan::New<Number>((double)p->engineConfigChanges));

    Local<Object> tap = Nan::New<Object>();
    Nan::Set(tap, Nan::New("callbacks").ToLocalChecked(), Nan::New<Number>((double)p->tapCallbacks));
    Nan::Set(tap, Nan::New("delivered").ToLocalChecked(), Nan::New<Number>((double)p->tapDelivered));
    Nan::Set(tap, Nan::New("droppedNoHandle").ToLocalChecked(), Nan::New<Number>((double)p->tapDroppedNoHandle));
    Nan::Set(tap, Nan::New("droppedNoCallback").ToLocalChecked(), Nan::New<Number>((double)p->tapDroppedNoCallback));
    Nan::Set(tap, Nan::New("droppedEmpty").ToLocalChecked(), Nan::New<Number>((double)p->tapDroppedEmpty));
    Nan::Set(tap, Nan::New("droppedLayout").ToLocalChecked(), Nan::New<Number>((double)p->tapDroppedLayout));
    Nan::Set(tap, Nan::New("droppedUnsupported").ToLocalChecked(), Nan::New<Number>((double)p->tapDroppedUnsupported));
    Nan::Set(tap, Nan::New("msSinceLastCallback").ToLocalChecked(), SaysoMsSinceOrNull(now, p->tapLastCallbackMs));
    Nan::Set(tap, Nan::New("msSinceLastDelivered").ToLocalChecked(), SaysoMsSinceOrNull(now, p->tapLastDeliveredMs));
    Nan::Set(tap, Nan::New("lastSampleRate").ToLocalChecked(),
             p->tapSampleRate > 0 ? Local<Value>(Nan::New<Number>(p->tapSampleRate)) : Local<Value>(Nan::Null()));
    Nan::Set(tap, Nan::New("lastChannels").ToLocalChecked(),
             p->tapChannels > 0 ? Local<Value>(Nan::New<Number>(p->tapChannels)) : Local<Value>(Nan::Null()));
    Nan::Set(tap, Nan::New("lastCommonFormat").ToLocalChecked(),
             p->tapCommonFormat > 0 ? Local<Value>(Nan::New<Number>((double)p->tapCommonFormat)) : Local<Value>(Nan::Null()));
    Nan::Set(result, Nan::New("tap").ToLocalChecked(), tap);

    res->Resolve(context, result).Check();
    g_micDiagnosticsInFlight.store(false);

    uv_close(reinterpret_cast<uv_handle_t*>(handle), [](uv_handle_t* h) {
        PendingMicDiagnostics* self = static_cast<PendingMicDiagnostics*>(h->data);
        delete self;
    });
}

// Resolves the snapshot object, or null when a previous snapshot is still in flight. Never rejects.
NAN_METHOD(GetMicInputDiagnostics) {
    Isolate* isolate = info.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    MaybeLocal<Promise::Resolver> maybeResolver = Promise::Resolver::New(context);
    if (maybeResolver.IsEmpty()) {
        return;
    }
    Local<Promise::Resolver> resolver = maybeResolver.ToLocalChecked();

    if (g_micDiagnosticsInFlight.exchange(true)) {
        resolver->Resolve(context, Nan::Null()).Check();
        info.GetReturnValue().Set(resolver->GetPromise());
        return;
    }

    PendingMicDiagnostics* p = new PendingMicDiagnostics();
    p->resolver.Reset(resolver);
    p->async.data = p;
    uv_async_init(uv_default_loop(), &p->async, MicDiagnosticsSettledCb);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        // Atomics first, so they describe the moment of the call rather than after a slow HAL read.
        p->takenAtMs = SaysoRealtimeNowMs();
        p->openedId = g_micOpenedInputDeviceId.load();
        p->capturing = g_isMicCapturing.load();
        p->routeRecovering = g_micRouteRecovering.load();
        p->engineRunning = g_micEngineRunning.load();
        p->engineBuilds = g_micEngineBuilds.load();
        p->engineBuiltAtMs = g_micEngineBuiltAtMs.load();
        p->lastDefaultInputChangeMs = g_micLastDefaultInputChangeMs.load();
        p->lastEngineConfigChangeMs = g_micLastEngineConfigChangeMs.load();
        p->engineConfigChanges = g_micEngineConfigChanges.load();
        p->tapCallbacks = g_micTapCallbacks.load();
        p->tapDelivered = g_micTapDelivered.load();
        p->tapDroppedNoHandle = g_micTapDroppedNoHandle.load();
        p->tapDroppedNoCallback = g_micTapDroppedNoCallback.load();
        p->tapDroppedEmpty = g_micTapDroppedEmpty.load();
        p->tapDroppedLayout = g_micTapDroppedLayout.load();
        p->tapDroppedUnsupported = g_micTapDroppedUnsupported.load();
        p->tapLastCallbackMs = g_micTapLastCallbackMs.load();
        p->tapLastDeliveredMs = g_micTapLastDeliveredMs.load();
        p->tapSampleRate = g_micDiagTapSampleRate.load();
        p->tapChannels = g_micDiagTapChannels.load();
        p->tapCommonFormat = g_micDiagTapCommonFormat.load();

        const AudioDeviceID defaultId = SaysoGetCurrentDefaultInputDeviceID();
        p->defaultInput = SaysoSnapshotMicDevice(defaultId);
        if (p->openedId != kAudioObjectUnknown && p->openedId != defaultId) {
            p->hasOpened = true;
            p->openedInput = SaysoSnapshotMicDevice(p->openedId);
        }
        uv_async_send(&p->async);
    });

    info.GetReturnValue().Set(resolver->GetPromise());
}

// Set streaming callback for real-time audio chunks
NAN_METHOD(SetStreamingCallback) {
    g_sckCallbackEpoch++;
    if (info.Length() < 1 || info[0]->IsNull() || info[0]->IsUndefined()) {
        g_streamingCallback.Reset();
        SaysoAudioPipeClose(g_sckAudioPipe);

        info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
        return;
    }
    
    if (!info[0]->IsFunction()) {
        Nan::ThrowTypeError("Callback must be a function");
        return;
    }
    
    // Store persistent reference to callback
    g_streamingCallback.Reset(Nan::To<Function>(info[0]).ToLocalChecked());
    
    SaysoAudioPipeOpen(g_sckAudioPipe, StreamingAsyncCallback);
    
    NSLog(@"🎤 [NATIVE] Streaming callback set");
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// Set microphone-specific streaming callback
NAN_METHOD(SetMicrophoneStreamingCallback) {
    if (info.Length() < 1 || info[0]->IsNull() || info[0]->IsUndefined()) {
        // Clear callback
        g_micStreamingCallback.Reset();
        SaysoAudioPipeClose(g_micAudioPipe);
        
        info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
        return;
    }
    
    if (!info[0]->IsFunction()) {
        Nan::ThrowTypeError("Callback must be a function");
        return;
    }
    
    // Store persistent reference to callback
    g_micStreamingCallback.Reset(Nan::To<Function>(info[0]).ToLocalChecked());
    
    SaysoAudioPipeOpen(g_micAudioPipe, MicStreamingAsyncCallback);
    
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// Check if system audio capture is active
NAN_METHOD(IsSystemAudioCaptureActive) {
    // "Active" includes a start still settling: callers use this probe to decide whether teardown
    // is needed before a fresh start, and a pending start absolutely needs teardown (SAYSO-355 —
    // the wedge was invisible precisely because this returned false while a start was stuck).
    bool pendingStart = false;
    {
        std::lock_guard<std::mutex> lk(g_sckStartMutex);
        pendingStart = (g_sckStartPending != nullptr && !g_sckStartPending->settled);
    }
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(g_isCapturing || pendingStart));
}

// Register the native→JS lifecycle diagnostics callback (pass null to clear).
// The uv_async_t is created once on first registration and intentionally never closed — freeing
// it on callback-clear is the UAF class documented in SAYSO-349.
NAN_METHOD(SetLifecycleEventCallback) {
    if (info.Length() < 1 || info[0]->IsNull() || info[0]->IsUndefined()) {
        g_lifecycleCallback.Reset();
        info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
        return;
    }
    if (!info[0]->IsFunction()) {
        Nan::ThrowTypeError("Callback must be a function");
        return;
    }
    g_lifecycleCallback.Reset(Nan::To<Function>(info[0]).ToLocalChecked());
    {
        std::lock_guard<std::mutex> lk(g_lifecycleMutex);
        if (!g_lifecycleAsyncHandle) {
            g_lifecycleAsyncHandle = new uv_async_t();
            uv_async_init(uv_default_loop(), g_lifecycleAsyncHandle, LifecycleAsyncCallback);
        }
    }
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// List output devices (CoreAudio implementation)
NAN_METHOD(ListOutputDevices) {
    NSLog(@"🎤 [NATIVE] Listing output devices");
    
    AudioObjectPropertyAddress propertyAddress = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    
    UInt32 dataSize = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, 
                                                    &propertyAddress, 
                                                    0, 
                                                    NULL, 
                                                    &dataSize);
    
    if (status != noErr) {
        NSLog(@"❌ [NATIVE] Failed to get device list size: %d", status);
        info.GetReturnValue().Set(Nan::New<Array>(0));
        return;
    }
    
    UInt32 deviceCount = dataSize / sizeof(AudioDeviceID);
    AudioDeviceID* devices = new AudioDeviceID[deviceCount];
    
    status = AudioObjectGetPropertyData(kAudioObjectSystemObject, 
                                      &propertyAddress, 
                                      0, 
                                      NULL, 
                                      &dataSize, 
                                      devices);
    
    if (status != noErr) {
        NSLog(@"❌ [NATIVE] Failed to get device list: %d", status);
        delete[] devices;
        info.GetReturnValue().Set(Nan::New<Array>(0));
        return;
    }
    
    Local<Array> result = Nan::New<Array>();
    UInt32 outputDeviceCount = 0;
    
    for (UInt32 i = 0; i < deviceCount; i++) {
        AudioDeviceID deviceID = devices[i];
        
        // Check if it's an output device
        propertyAddress.mScope = kAudioDevicePropertyScopeOutput;
        propertyAddress.mSelector = kAudioDevicePropertyStreams;
        
        dataSize = 0;
        status = AudioObjectGetPropertyDataSize(deviceID, 
                                              &propertyAddress, 
                                              0, 
                                              NULL, 
                                              &dataSize);
        
        if (status == noErr && dataSize > 0) {
            // Get device name
            propertyAddress.mSelector = kAudioDevicePropertyDeviceNameCFString;
            propertyAddress.mScope = kAudioObjectPropertyScopeGlobal;
            
            CFStringRef deviceName = NULL;
            dataSize = sizeof(deviceName);
            status = AudioObjectGetPropertyData(deviceID, 
                                              &propertyAddress, 
                                              0, 
                                              NULL, 
                                              &dataSize, 
                                              &deviceName);
            
            if (status == noErr && deviceName) {
                char nameBuffer[256];
                CFStringGetCString(deviceName, nameBuffer, sizeof(nameBuffer), kCFStringEncodingUTF8);
                
                Local<Object> device = Nan::New<Object>();
                device->Set(Nan::GetCurrentContext(), Nan::New("id").ToLocalChecked(), Nan::New<Number>(deviceID));
                device->Set(Nan::GetCurrentContext(), Nan::New("name").ToLocalChecked(), Nan::New(nameBuffer).ToLocalChecked());
                
                result->Set(Nan::GetCurrentContext(), outputDeviceCount++, device);
                
                CFRelease(deviceName);
            }
        }
    }
    
    delete[] devices;
    info.GetReturnValue().Set(result);
}

// Create multi-output device (CoreAudio implementation)
NAN_METHOD(CreateMultiOutputDevice) {
    if (info.Length() < 2) {
        Nan::ThrowError("Expected 2 arguments: name and subDevices");
        return;
    }
    
    String::Utf8Value name(Nan::GetCurrentContext()->GetIsolate(), info[0]);
    Local<Array> subDevices = Local<Array>::Cast(info[1]);
    
    NSLog(@"🎤 [NATIVE] Creating multi-output device: %s", *name);
    
    // Create aggregate device description
    CFMutableDictionaryRef description = CFDictionaryCreateMutable(NULL, 0, 
                                                                &kCFTypeDictionaryKeyCallBacks, 
                                                                &kCFTypeDictionaryValueCallBacks);
    
    // Set device name
    CFStringRef deviceName = CFStringCreateWithCString(NULL, *name, kCFStringEncodingUTF8);
    CFDictionarySetValue(description, CFSTR(kAudioAggregateDeviceNameKey), deviceName);
    
    // Set sub-devices
    CFMutableArrayRef subDevicesArray = CFArrayCreateMutable(NULL, 0, &kCFTypeArrayCallBacks);
    
    for (uint32_t i = 0; i < subDevices->Length(); i++) {
        Local<Value> subDevice = subDevices->Get(Nan::GetCurrentContext(), i).ToLocalChecked();
        if (subDevice->IsString()) {
            String::Utf8Value subDeviceName(Nan::GetCurrentContext()->GetIsolate(), subDevice);
            CFStringRef subDeviceCFString = CFStringCreateWithCString(NULL, *subDeviceName, kCFStringEncodingUTF8);
            CFArrayAppendValue(subDevicesArray, subDeviceCFString);
            CFRelease(subDeviceCFString);
        }
    }
    
    CFDictionarySetValue(description, CFSTR(kAudioAggregateDeviceSubDeviceListKey), subDevicesArray);
    
    // Create the aggregate device
    AudioDeviceID aggregateDeviceID;
    OSStatus status = AudioHardwareCreateAggregateDevice(description, &aggregateDeviceID);
    
    // Clean up
    CFRelease(subDevicesArray);
    CFRelease(deviceName);
    CFRelease(description);
    
    if (status != noErr) {
        NSLog(@"❌ [NATIVE] Failed to create aggregate device: %d", status);
        info.GetReturnValue().Set(Nan::New<v8::Boolean>(false));
        return;
    }
    
    NSLog(@"✅ [NATIVE] Created aggregate device with ID: %u", aggregateDeviceID);
    info.GetReturnValue().Set(Nan::New<Number>(aggregateDeviceID));
}

// Delete multi-output device
NAN_METHOD(DeleteMultiOutputDevice) {
    if (info.Length() < 1) {
        Nan::ThrowError("Expected 1 argument: deviceID");
        return;
    }
    
    AudioDeviceID deviceID = info[0]->Uint32Value(Nan::GetCurrentContext()).FromJust();
    NSLog(@"🎤 [NATIVE] Deleting multi-output device: %u", deviceID);
    
    OSStatus status = AudioHardwareDestroyAggregateDevice(deviceID);
    
    if (status != noErr) {
        NSLog(@"❌ [NATIVE] Failed to delete aggregate device: %d", status);
        info.GetReturnValue().Set(Nan::New<v8::Boolean>(false));
        return;
    }
    
    NSLog(@"✅ [NATIVE] Deleted aggregate device successfully");
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(true));
}

// Module initialization

NAN_METHOD(SetForceScreenCaptureKit) {
    bool force = info.Length() > 0 && Nan::To<bool>(info[0]).FromMaybe(false);
    g_forceScreenCaptureKit.store(force);
    NSLog(@"🎤 [NATIVE] System audio backend override: forceScreenCaptureKit=%d", force);
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(force));
}

NAN_METHOD(GetSystemAudioBackend) {
    info.GetReturnValue().Set(Nan::New(SaysoShouldUseTap() ? "core-audio-tap" : "screencapturekit").ToLocalChecked());
}

NAN_METHOD(GetSystemAudioPermissionStatus) {
    info.GetReturnValue().Set(Nan::New(SaysoAudioCapturePermName(SaysoPreflightAudioCapture())).ToLocalChecked());
}

struct PendingPermRequest {
    uv_async_t async;
    Nan::Persistent<v8::Promise::Resolver> resolver;
};

static void PermRequestSettledCb(uv_async_t* handle) {
    PendingPermRequest* p = static_cast<PendingPermRequest*>(handle->data);
    Nan::HandleScope scope;
    Local<Context> context = Isolate::GetCurrent()->GetCurrentContext();
    Local<Promise::Resolver> res = Nan::New(p->resolver);
    p->resolver.Reset();
    res->Resolve(context, Nan::New(SaysoAudioCapturePermName(SaysoPreflightAudioCapture())).ToLocalChecked()).Check();
    uv_close(reinterpret_cast<uv_handle_t*>(handle), [](uv_handle_t* h) {
        delete static_cast<PendingPermRequest*>(h->data);
    });
}

NAN_METHOD(RequestSystemAudioPermission) {
    Isolate* isolate = info.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    MaybeLocal<Promise::Resolver> maybe = Promise::Resolver::New(context);
    if (maybe.IsEmpty()) {
        info.GetReturnValue().Set(MakeRejectedPromise(isolate, "Failed to create promise resolver"));
        return;
    }
    Local<Promise::Resolver> resolver = maybe.ToLocalChecked();
    info.GetReturnValue().Set(resolver->GetPromise());

    AudioCapturePerm current = SaysoPreflightAudioCapture();
    if (current == AudioCapturePerm::granted || current == AudioCapturePerm::denied) {
        resolver->Resolve(context, Nan::New(SaysoAudioCapturePermName(current)).ToLocalChecked()).Check();
        return;
    }
    if (!g_tccRequest) {
        resolver->Resolve(context, Nan::New(SaysoAudioCapturePermName(AudioCapturePerm::unknown)).ToLocalChecked()).Check();
        return;
    }

    PendingPermRequest* pending = new PendingPermRequest();
    pending->async.data = pending;
    if (uv_async_init(uv_default_loop(), &pending->async, PermRequestSettledCb) != 0) {
        delete pending;
        resolver->Reject(context, Nan::Error("Failed to initialize async notifier for permission request")).Check();
        return;
    }
    pending->resolver.Reset(resolver);
    g_tccRequest(CFSTR("kTCCServiceAudioCapture"), nullptr, ^(::Boolean granted) {
        NSLog(@"🎤 [NATIVE] System audio permission request answered: granted=%d", granted);
        uv_async_send(&pending->async);
    });
}

static std::string SaysoFourCC(UInt32 v) {
    char c[5] = {(char)(v >> 24), (char)(v >> 16), (char)(v >> 8), (char)v, 0};
    for (int i = 0; i < 4; i++) {
        if (c[i] < 32 || c[i] > 126) return std::to_string(v);
    }
    return std::string(c);
}

static std::string SaysoStringProperty(AudioObjectID obj, AudioObjectPropertySelector sel) {
    AudioObjectPropertyAddress a = {sel, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    CFStringRef cf = nullptr;
    UInt32 size = sizeof(cf);
    if (AudioObjectGetPropertyData(obj, &a, 0, nullptr, &size, &cf) != noErr || !cf) return "";
    char buf[512];
    const bool ok = CFStringGetCString(cf, buf, sizeof(buf), kCFStringEncodingUTF8);
    CFRelease(cf);
    return ok ? std::string(buf) : "";
}

struct SaysoOutputDevice {
    AudioObjectID id = kAudioObjectUnknown;
    std::string name, uid, transportName, transportRaw, dataSourceRaw;
    double sampleRate = 0;
    sayso::echo::Transport transport = sayso::echo::Transport::kOther;
    sayso::echo::OutputKind kind = sayso::echo::OutputKind::kUnknown;
};

static bool SaysoQueryDefaultOutputDevice(SaysoOutputDevice& out) {
    AudioObjectPropertyAddress a = {kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioObjectID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, nullptr, &size, &dev) != noErr || dev == kAudioObjectUnknown) return false;
    out.id = dev;
    out.name = SaysoStringProperty(dev, kAudioObjectPropertyName);
    out.uid = SaysoStringProperty(dev, kAudioDevicePropertyDeviceUID);

    UInt32 t = 0;
    size = sizeof(t);
    AudioObjectPropertyAddress ta = {kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    if (AudioObjectGetPropertyData(dev, &ta, 0, nullptr, &size, &t) == noErr) {
        out.transportRaw = SaysoFourCC(t);
        using sayso::echo::Transport;
        switch (t) {
            case kAudioDeviceTransportTypeBuiltIn: out.transport = Transport::kBuiltIn; out.transportName = "builtin"; break;
            case kAudioDeviceTransportTypeBluetooth:
            case kAudioDeviceTransportTypeBluetoothLE: out.transport = Transport::kBluetooth; out.transportName = "bluetooth"; break;
            case kAudioDeviceTransportTypeUSB: out.transport = Transport::kUsb; out.transportName = "usb"; break;
            case kAudioDeviceTransportTypeHDMI:
            case kAudioDeviceTransportTypeDisplayPort: out.transport = Transport::kDisplay; out.transportName = "display"; break;
            case kAudioDeviceTransportTypeAirPlay: out.transport = Transport::kAirPlay; out.transportName = "airplay"; break;
            case kAudioDeviceTransportTypeVirtual:
            case kAudioDeviceTransportTypeAggregate:
            case kAudioDeviceTransportTypeAutoAggregate: out.transport = Transport::kVirtual; out.transportName = "virtual"; break;
            default: out.transport = Transport::kOther; out.transportName = "other"; break;
        }
    }

    std::string dataSource;
    UInt32 ds = 0;
    size = sizeof(ds);
    AudioObjectPropertyAddress da = {kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain};
    if (AudioObjectHasProperty(dev, &da) && AudioObjectGetPropertyData(dev, &da, 0, nullptr, &size, &ds) == noErr) {
        out.dataSourceRaw = SaysoFourCC(ds);
        if (out.dataSourceRaw == "hdpn" || out.dataSourceRaw == "ihdp") dataSource = "headphones";
        else if (out.dataSourceRaw == "ispk" || out.dataSourceRaw == "espk") dataSource = "speaker";
    }
    Float64 rate = 0;
    size = sizeof(rate);
    AudioObjectPropertyAddress ra = {kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    if (AudioObjectGetPropertyData(dev, &ra, 0, nullptr, &size, &rate) == noErr) out.sampleRate = rate;
    out.kind = sayso::echo::ClassifyOutput(out.transport, dataSource, out.name);
    return true;
}

static Local<Object> SaysoOutputDeviceToObject(const SaysoOutputDevice& d);

NAN_METHOD(GetOutputDeviceInfo) {
    SaysoOutputDevice d;
    if (!SaysoQueryDefaultOutputDevice(d)) {
        info.GetReturnValue().Set(Nan::Null());
        return;
    }
    info.GetReturnValue().Set(SaysoOutputDeviceToObject(d));
}

using SaysoOutputChangeHandler = std::function<void(const SaysoOutputDevice&, const std::string& cause)>;

static dispatch_queue_t g_devWatchQueue = nullptr;
static dispatch_source_t g_devWatchTimer = nullptr;
static AudioObjectPropertyListenerBlock g_devWatchBlock = nullptr;
static AudioObjectID g_devWatchedOutput = kAudioObjectUnknown;
static bool g_devWatching = false;
static std::string g_devWatchCauses;
static std::mutex g_outputChangeMutex;
static SaysoOutputChangeHandler g_outputChangeHandler;
static std::atomic<uint64_t> g_devWatchReports{0};
static std::atomic<bool> g_devWatchUserStarted{false};

static const AudioObjectPropertyAddress kAddrDefaultOut = {kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
static const AudioObjectPropertyAddress kAddrDefaultIn = {kAudioHardwarePropertyDefaultInputDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
static const AudioObjectPropertyAddress kAddrRate = {kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
static const AudioObjectPropertyAddress kAddrSource = {kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain};

static void SaysoDevWatchDetach() {
    if (g_devWatchedOutput != kAudioObjectUnknown && g_devWatchBlock) {
        AudioObjectPropertyAddress r = kAddrRate, d = kAddrSource;
        AudioObjectRemovePropertyListenerBlock(g_devWatchedOutput, &r, g_devWatchQueue, g_devWatchBlock);
        AudioObjectRemovePropertyListenerBlock(g_devWatchedOutput, &d, g_devWatchQueue, g_devWatchBlock);
    }
    g_devWatchedOutput = kAudioObjectUnknown;
}

static void SaysoDevWatchAttach(AudioObjectID dev) {
    SaysoDevWatchDetach();
    if (dev == kAudioObjectUnknown || !g_devWatchBlock) return;
    AudioObjectPropertyAddress r = kAddrRate, d = kAddrSource;
    AudioObjectAddPropertyListenerBlock(dev, &r, g_devWatchQueue, g_devWatchBlock);
    if (AudioObjectHasProperty(dev, &d)) AudioObjectAddPropertyListenerBlock(dev, &d, g_devWatchQueue, g_devWatchBlock);
    g_devWatchedOutput = dev;
}

static void SaysoDevWatchReport() {
    if (!g_devWatching) return;
    const std::string cause = g_devWatchCauses;
    g_devWatchCauses.clear();
    SaysoOutputDevice d;
    const bool have = SaysoQueryDefaultOutputDevice(d);
    SaysoDevWatchAttach(have ? d.id : kAudioObjectUnknown);
    g_devWatchReports.fetch_add(1, std::memory_order_relaxed);
    if (have) {
        EmitLifecycleEvent("output_device_changed cause=" + cause + " name=\"" + d.name + "\" transport=" + d.transportName +
                           " data_source=" + (d.dataSourceRaw.empty() ? std::string("none") : d.dataSourceRaw) +
                           " rate=" + std::to_string((int)d.sampleRate) + " kind=" + sayso::echo::ToString(d.kind));
    } else {
        EmitLifecycleEvent("output_device_changed cause=" + cause + " device=none");
    }
    SaysoOutputChangeHandler handler;
    {
        std::lock_guard<std::mutex> lk(g_outputChangeMutex);
        handler = g_outputChangeHandler;
    }
    if (handler && have) handler(d, cause);
}

static void SaysoDevWatchNotified(const char* cause) {
    if (!g_devWatching) return;
    if (g_devWatchCauses.find(cause) == std::string::npos) {
        if (!g_devWatchCauses.empty()) g_devWatchCauses += ",";
        g_devWatchCauses += cause;
    }
    dispatch_source_set_timer(g_devWatchTimer, dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), DISPATCH_TIME_FOREVER, 10 * NSEC_PER_MSEC);
}

static void SaysoDevWatchStop() {
    if (!g_devWatchQueue) return;
    dispatch_sync(g_devWatchQueue, ^{
        if (!g_devWatching) return;
        g_devWatching = false;
        AudioObjectPropertyAddress o = kAddrDefaultOut, i = kAddrDefaultIn;
        if (g_devWatchBlock) {
            AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &o, g_devWatchQueue, g_devWatchBlock);
            AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &i, g_devWatchQueue, g_devWatchBlock);
        }
        SaysoDevWatchDetach();
        if (g_devWatchTimer) {
            dispatch_source_cancel(g_devWatchTimer);
            dispatch_release(g_devWatchTimer);
            g_devWatchTimer = nullptr;
        }
        if (g_devWatchBlock) {
            Block_release(g_devWatchBlock);
            g_devWatchBlock = nullptr;
        }
        g_devWatchCauses.clear();
    });
}

static bool SaysoDevWatchStart(SaysoOutputDevice& initial) {
    if (!g_devWatchQueue) g_devWatchQueue = dispatch_queue_create("com.sayso.deviceWatch", DISPATCH_QUEUE_SERIAL);
    __block bool started = false;
    __block bool have = false;
    dispatch_sync(g_devWatchQueue, ^{
        if (g_devWatching) {
            have = SaysoQueryDefaultOutputDevice(initial);
            started = true;
            return;
        }
        g_devWatchTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, g_devWatchQueue);
        dispatch_source_set_event_handler(g_devWatchTimer, ^{ SaysoDevWatchReport(); });
        dispatch_source_set_timer(g_devWatchTimer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
        dispatch_resume(g_devWatchTimer);
        g_devWatchBlock = Block_copy(^(UInt32 count, const AudioObjectPropertyAddress* addrs) {
            for (UInt32 k = 0; k < count; k++) {
                switch (addrs[k].mSelector) {
                    case kAudioHardwarePropertyDefaultOutputDevice: SaysoDevWatchNotified("default_output"); break;
                    case kAudioHardwarePropertyDefaultInputDevice: SaysoDevWatchNotified("default_input"); break;
                    case kAudioDevicePropertyNominalSampleRate: SaysoDevWatchNotified("sample_rate"); break;
                    case kAudioDevicePropertyDataSource: SaysoDevWatchNotified("data_source"); break;
                    default: SaysoDevWatchNotified("other"); break;
                }
            }
        });
        g_devWatching = true;
        AudioObjectPropertyAddress o = kAddrDefaultOut, i = kAddrDefaultIn;
        AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &o, g_devWatchQueue, g_devWatchBlock);
        AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &i, g_devWatchQueue, g_devWatchBlock);
        have = SaysoQueryDefaultOutputDevice(initial);
        SaysoDevWatchAttach(have ? initial.id : kAudioObjectUnknown);
        started = true;
    });
    return started && have;
}

static void SaysoDevWatchCleanupHook(void* ) { SaysoDevWatchStop(); }

static Local<Object> SaysoOutputDeviceToObject(const SaysoOutputDevice& d) {
    Local<Object> o = Nan::New<Object>();
    Nan::Set(o, Nan::New("id").ToLocalChecked(), Nan::New<Number>((double)d.id));
    Nan::Set(o, Nan::New("name").ToLocalChecked(), Nan::New(d.name).ToLocalChecked());
    Nan::Set(o, Nan::New("uid").ToLocalChecked(), Nan::New(d.uid).ToLocalChecked());
    Nan::Set(o, Nan::New("transport").ToLocalChecked(), Nan::New(d.transportName).ToLocalChecked());
    Nan::Set(o, Nan::New("transportRaw").ToLocalChecked(), Nan::New(d.transportRaw).ToLocalChecked());
    Nan::Set(o, Nan::New("dataSource").ToLocalChecked(), Nan::New(d.dataSourceRaw).ToLocalChecked());
    Nan::Set(o, Nan::New("sampleRate").ToLocalChecked(), Nan::New<Number>(d.sampleRate));
    Nan::Set(o, Nan::New("kind").ToLocalChecked(), Nan::New(sayso::echo::ToString(d.kind)).ToLocalChecked());
    return o;
}

NAN_METHOD(StartOutputDeviceWatcher) {
    g_devWatchUserStarted.store(true);
    SaysoOutputDevice d;
    if (SaysoDevWatchStart(d)) {
        info.GetReturnValue().Set(SaysoOutputDeviceToObject(d));
    } else {
        info.GetReturnValue().Set(Nan::Null());
    }
}

NAN_METHOD(StopOutputDeviceWatcher) {
    g_devWatchUserStarted.store(false);
    if (!g_echoEngaged.load()) SaysoDevWatchStop();
    info.GetReturnValue().Set(Nan::True());
}

// The most recent echo-cancellation failure as emitted, for getEchoCancellationState's lastError.
// Kept for the life of the process; heap-allocated because the worker can outlive static destructors.
static std::mutex& g_aecLastErrorMutex = *new std::mutex();
static std::string& g_aecLastError = *new std::string();

static void SaysoEmitAecEvent(const std::string& event) {
    if (event.rfind("aec_failed", 0) == 0 || event.rfind("aec_engine_unavailable", 0) == 0) {
        std::lock_guard<std::mutex> lk(g_aecLastErrorMutex);
        g_aecLastError = event;
    }
    EmitLifecycleEvent(event);
}

static void SaysoEchoOnOutputChanged(const SaysoOutputDevice& d, const std::string& ) {
    if (!g_echoPipe) return;
    g_echoPipe->SetOutputKind(d.kind);
    g_echoPipe->NotifyDeviceChange();
}

// setAudioPriority (SAYSO-737): read when the echo cancellation worker starts.
static std::atomic<bool> g_audioPriority{false};

static void SaysoEchoEngage() {
    using namespace sayso::echo;
    const Setting want = (Setting)g_echoRequested.load();
    if (want == Setting::kOff) {
        g_echoEngaged.store(false, std::memory_order_release);
        return;
    }
    if (!EchoEngine::IsCompiledIn()) {
        g_echoEngaged.store(false, std::memory_order_release);
        SaysoEmitAecEvent("aec_engine_unavailable reason=not_built");
        return;
    }
    if (!g_echoPipe) {
        EchoPipeline::Config cfg;
        cfg.setting = want;
        cfg.onEvent = [](const EchoEvent& e) { EmitLifecycleEvent(FormatEvent(e)); };
        cfg.onMonitor = SaysoEmitAecEvent;
        g_echoPipe = new EchoPipeline(SaysoEchoFrameSink, cfg);
    }
    g_echoPipe->SetSetting(want);
    g_echoPipe->SetHighPriority(g_audioPriority.load(std::memory_order_acquire));
    SaysoOutputDevice out;
    const bool haveOut = SaysoQueryDefaultOutputDevice(out);
    g_echoPipe->SetOutputKind(haveOut ? out.kind : OutputKind::kUnknown);
    g_micAgcPipe.Reset();
    g_agcAccum.clear();
    g_echoMicMultiChannel.store(false, std::memory_order_relaxed);
    g_echoAgcResetRequested.store(false, std::memory_order_relaxed);
    SaysoAudioPipeDiscardPending(g_micAudioPipe);
    if (!g_echoPipe->Start()) {
        g_echoEngaged.store(false, std::memory_order_release);
        return;  // the pipeline reported why
    }
    {
        std::lock_guard<std::mutex> lk(g_outputChangeMutex);
        g_outputChangeHandler = SaysoEchoOnOutputChanged;
    }
    SaysoOutputDevice watched;
    SaysoDevWatchStart(watched);
    g_echoEngaged.store(true, std::memory_order_release);
}

static void SaysoEchoDisengage() {
    if (!g_echoEngaged.exchange(false, std::memory_order_acq_rel)) return;
    if (g_echoPipe) g_echoPipe->Stop();
    {
        std::lock_guard<std::mutex> lk(g_outputChangeMutex);
        g_outputChangeHandler = nullptr;
    }
    if (!g_devWatchUserStarted.load()) SaysoDevWatchStop();
    SaysoAudioPipeDiscardPending(g_micAudioPipe);
}

// setAudioPriority(on: boolean) -> undefined. Applies from the next mic start. Here it raises only
// the echo cancellation worker: the system-audio queues already ask for high priority, and the mic
// tap's thread belongs to AVAudioEngine.
NAN_METHOD(SetAudioPriority) {
    if (info.Length() < 1 || !info[0]->IsBoolean()) {
        Nan::ThrowTypeError("setAudioPriority(on: boolean)");
        return;
    }
    g_audioPriority.store(Nan::To<bool>(info[0]).FromJust(), std::memory_order_release);
}

NAN_METHOD(SetEchoCancellation) {
    using namespace sayso::echo;
    if (info.Length() < 1 || !info[0]->IsString()) {
        Nan::ThrowTypeError("setEchoCancellation expects 'off', 'auto' or 'on'");
        return;
    }
    const std::string mode = *Nan::Utf8String(info[0]);
    Setting want;
    if (mode == "off") want = Setting::kOff;
    else if (mode == "auto") want = Setting::kAuto;
    else if (mode == "on") want = Setting::kOn;
    else {
        info.GetReturnValue().Set(Nan::Null());
        return;
    }
    const Setting before = (Setting)g_echoRequested.exchange((int)want);
    if ((before == Setting::kOff) != (want == Setting::kOff)) {
        SaysoEmitAecEvent(want == Setting::kOff ? "aec_switched off" : "aec_switched on");
    }
    const bool engaged = g_echoEngaged.load(std::memory_order_acquire);
    bool live = false;
    if (engaged && g_echoPipe) {
        g_echoPipe->SetSetting(want);
        live = true;
    }
    Local<Object> r = Nan::New<Object>();
    Nan::Set(r, Nan::New("requested").ToLocalChecked(), Nan::New(mode).ToLocalChecked());
    Nan::Set(r, Nan::New("engaged").ToLocalChecked(), Nan::New<v8::Boolean>(engaged));
    Nan::Set(r, Nan::New("appliedLive").ToLocalChecked(), Nan::New<v8::Boolean>(live));
    Nan::Set(r, Nan::New("available").ToLocalChecked(), Nan::New<v8::Boolean>(EchoEngine::IsCompiledIn()));
    info.GetReturnValue().Set(r);
}

// getEchoCancellationState() -> { built, enabled, active, reason?, delayMs?, lastError? }. Sync, never
// throws. Same shape as Windows; `reason` (why it is or isn't cancelling) is macOS only.
NAN_METHOD(GetEchoCancellationState) {
    using namespace sayso::echo;
    Local<Object> o = Nan::New<Object>();
    Nan::Set(o, Nan::New("built").ToLocalChecked(), Nan::New<v8::Boolean>(EchoEngine::IsCompiledIn()));
    Nan::Set(o, Nan::New("enabled").ToLocalChecked(),
             Nan::New<v8::Boolean>((Setting)g_echoRequested.load() != Setting::kOff));
    bool active = false;
    if (g_echoPipe && g_echoEngaged.load(std::memory_order_acquire)) {
        const PipelineStats st = g_echoPipe->GetStats();
        active = st.running && st.processing && st.referenceActive && !st.engineFailing;
        Nan::Set(o, Nan::New("reason").ToLocalChecked(), Nan::New(ToString(st.reason)).ToLocalChecked());
        if (st.hasDelay) {
            Nan::Set(o, Nan::New("delayMs").ToLocalChecked(), Nan::New<Integer>((int)lround(st.apmDelayMs)));
        }
    }
    Nan::Set(o, Nan::New("active").ToLocalChecked(), Nan::New<v8::Boolean>(active));
    std::string lastError;
    {
        std::lock_guard<std::mutex> lk(g_aecLastErrorMutex);
        lastError = g_aecLastError;
    }
    if (!lastError.empty()) {
        Nan::Set(o, Nan::New("lastError").ToLocalChecked(), Nan::New(lastError).ToLocalChecked());
    }
    info.GetReturnValue().Set(o);
}

NAN_METHOD(GetEchoCancellationStatus) {
    using namespace sayso::echo;
    auto num = [](Local<Object> o, const char* k, double v) { Nan::Set(o, Nan::New(k).ToLocalChecked(), Nan::New<Number>(v)); };
    auto str = [](Local<Object> o, const char* k, const char* v) { Nan::Set(o, Nan::New(k).ToLocalChecked(), Nan::New(v).ToLocalChecked()); };
    auto flag = [](Local<Object> o, const char* k, bool v) { Nan::Set(o, Nan::New(k).ToLocalChecked(), Nan::New<v8::Boolean>(v)); };
    Local<Object> o = Nan::New<Object>();
    const int req = g_echoRequested.load();
    str(o, "requested", req == (int)Setting::kOff ? "off" : (req == (int)Setting::kOn ? "on" : "auto"));
    flag(o, "engaged", g_echoEngaged.load(std::memory_order_acquire));
    flag(o, "linked", EchoEngine::IsCompiledIn());
    if (g_echoPipe) {
        const PipelineStats st = g_echoPipe->GetStats();
        flag(o, "running", st.running);
        flag(o, "processing", st.processing);
        str(o, "reason", ToString(st.reason));
        str(o, "setting", ToString(st.setting));
        str(o, "output", ToString(st.output));
        flag(o, "referenceActive", st.referenceActive);
        flag(o, "engineAvailable", st.engineAvailable);
        num(o, "framesOut", (double)st.framesOut);
        num(o, "framesNoReference", (double)st.framesNoReference);
        num(o, "refWaitTimeouts", (double)st.refWaitTimeouts);
        num(o, "resyncs", (double)st.resyncs);
        num(o, "engineResyncs", (double)st.engineResyncs);
        num(o, "deviceChanges", (double)st.deviceChanges);
        num(o, "gapsFilled", (double)st.gapsFilled);
        num(o, "transitions", (double)st.transitions);
        num(o, "stepsSnapped", (double)st.stepsSnapped);
        num(o, "slips", (double)st.slips);
        num(o, "netSlippedSamples", (double)st.netSlippedSamples);
        num(o, "driftPpm", st.driftPpm);
        num(o, "refErrorSamples", st.refErrorSamples);
        num(o, "offsetMs", st.offsetMs);
        num(o, "refBufferedMs", st.refBufferedMs);
        num(o, "erleDb", st.erleDb);
        num(o, "apmDelayMs", st.apmDelayMs);
        num(o, "apmCpuPct", st.apmCpuPct);
        num(o, "micChunksDropped", (double)st.micChunksDropped);
        num(o, "refChunksDropped", (double)st.refChunksDropped);
        num(o, "concurrentPushDropped", (double)st.concurrentPushDropped);
    }
    // Mic pipe totals since it was last opened. `delivered` is JS-thread-only, as is this method.
    uint64_t sinkDropped = 0;
    {
        std::lock_guard<std::mutex> lk(g_micAudioPipe.mutex);
        sinkDropped = g_micAudioPipe.dropped;
    }
    num(o, "sinkDelivered", (double)g_micAudioPipe.delivered);
    num(o, "sinkDropped", (double)sinkDropped);
    info.GetReturnValue().Set(o);
}

static Local<Object> StampStatsToObject(const sayso::echo::StampStats& st) {
    Local<Object> o = Nan::New<Object>();
    Nan::Set(o, Nan::New("buffers").ToLocalChecked(), Nan::New<Number>((double)st.buffers));
    Nan::Set(o, Nan::New("measured").ToLocalChecked(), Nan::New<Number>((double)st.measured));
    Nan::Set(o, Nan::New("estimated").ToLocalChecked(), Nan::New<Number>((double)st.estimated));
    Nan::Set(o, Nan::New("nonMonotonic").ToLocalChecked(), Nan::New<Number>((double)st.nonMonotonic));
    Nan::Set(o, Nan::New("gaps").ToLocalChecked(), Nan::New<Number>((double)st.gaps));
    Nan::Set(o, Nan::New("rebases").ToLocalChecked(), Nan::New<Number>((double)st.rebases));
    Nan::Set(o, Nan::New("sampleRate").ToLocalChecked(), Nan::New<Number>(st.sampleRate));
    Nan::Set(o, Nan::New("lagMs").ToLocalChecked(), Nan::New<Number>(st.lagMs));
    Nan::Set(o, Nan::New("jitterUs").ToLocalChecked(), Nan::New<Number>(st.jitterUs));
    Nan::Set(o, Nan::New("maxJitterUs").ToLocalChecked(), Nan::New<Number>(st.maxJitterUs));
    Nan::Set(o, Nan::New("clockPpm").ToLocalChecked(), st.clockPpmValid ? Nan::New<Number>(st.clockPpm).As<v8::Value>() : Nan::Null().As<v8::Value>());
    return o;
}

NAN_METHOD(GetCaptureTimestampStats) {
    Local<Object> result = Nan::New<Object>();
    Nan::Set(result, Nan::New("clock").ToLocalChecked(), Nan::New("mach_absolute_time").ToLocalChecked());
    Nan::Set(result, Nan::New("nowMs").ToLocalChecked(), Nan::New<Number>((double)SaysoHostNowNs() / 1e6));
    Nan::Set(result, Nan::New("mic").ToLocalChecked(), StampStatsToObject(g_micStamps.Get()));
    Nan::Set(result, Nan::New("system").ToLocalChecked(), StampStatsToObject(g_sysStamps.Get()));
    if (info.Length() > 0 && info[0]->IsTrue()) {
        g_micStamps.RequestReset();
        g_sysStamps.RequestReset();
    }
    info.GetReturnValue().Set(result);
}

NAN_METHOD(GetEchoEngineInfo) {
    using sayso::echo::EchoEngine;
    Local<Object> result = Nan::New<Object>();
    bool available = false;
    if (EchoEngine::IsCompiledIn()) {
        EchoEngine engine;
        if (engine.Start()) {
            int16_t mic[sayso::echo::kFrameSamples] = {0};
            int16_t out[sayso::echo::kFrameSamples];
            engine.ProcessReference(mic);
            available = engine.ProcessCapture(mic, out);
        }
    }
    const char* version = EchoEngine::Version();
    Nan::Set(result, Nan::New("available").ToLocalChecked(), Nan::New<v8::Boolean>(available));
    Nan::Set(result, Nan::New("linked").ToLocalChecked(), Nan::New<v8::Boolean>(EchoEngine::IsCompiledIn()));
    Nan::Set(result, Nan::New("version").ToLocalChecked(),
             version ? Nan::New(version).ToLocalChecked() : Nan::Null().As<v8::Value>());
    info.GetReturnValue().Set(result);
}

NAN_MODULE_INIT(Init) {
    Nan::Set(target, Nan::New("initialize").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(Initialize)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("checkScreenRecordingGranted").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(CheckScreenRecordingGranted)).ToLocalChecked());

    Nan::Set(target, Nan::New("requestScreenRecordingPermission").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(RequestScreenRecordingPermission)).ToLocalChecked());

    Nan::Set(target, Nan::New("setForceScreenCaptureKit").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetForceScreenCaptureKit)).ToLocalChecked());
    Nan::Set(target, Nan::New("getSystemAudioBackend").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetSystemAudioBackend)).ToLocalChecked());
    Nan::Set(target, Nan::New("getSystemAudioPermissionStatus").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetSystemAudioPermissionStatus)).ToLocalChecked());
    Nan::Set(target, Nan::New("requestSystemAudioPermission").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(RequestSystemAudioPermission)).ToLocalChecked());
    Nan::Set(target, Nan::New("startOutputDeviceWatcher").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StartOutputDeviceWatcher)).ToLocalChecked());
    Nan::Set(target, Nan::New("stopOutputDeviceWatcher").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StopOutputDeviceWatcher)).ToLocalChecked());
    node::AddEnvironmentCleanupHook(v8::Isolate::GetCurrent(), SaysoDevWatchCleanupHook, nullptr);
    Nan::Set(target, Nan::New("getOutputDeviceInfo").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetOutputDeviceInfo)).ToLocalChecked());
    Nan::Set(target, Nan::New("getCaptureTimestampStats").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetCaptureTimestampStats)).ToLocalChecked());
    Nan::Set(target, Nan::New("setEchoCancellation").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetEchoCancellation)).ToLocalChecked());
    Nan::Set(target, Nan::New("setAudioPriority").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetAudioPriority)).ToLocalChecked());
    Nan::Set(target, Nan::New("getEchoCancellationState").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetEchoCancellationState)).ToLocalChecked());
    Nan::Set(target, Nan::New("getEchoCancellationStatus").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetEchoCancellationStatus)).ToLocalChecked());
    Nan::Set(target, Nan::New("getEchoEngineInfo").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetEchoEngineInfo)).ToLocalChecked());

    node::AddEnvironmentCleanupHook(v8::Isolate::GetCurrent(), SaysoTapCleanupHook, nullptr);

    Nan::Set(target, Nan::New("startSystemAudioCapture").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StartSystemAudioCapture)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("stopSystemAudioCapture").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StopSystemAudioCapture)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("setStreamingCallback").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetStreamingCallback)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("setMicrophoneStreamingCallback").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetMicrophoneStreamingCallback)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("isSystemAudioCaptureActive").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(IsSystemAudioCaptureActive)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("listOutputDevices").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(ListOutputDevices)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("createMultiOutputDevice").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(CreateMultiOutputDevice)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("deleteMultiOutputDevice").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(DeleteMultiOutputDevice)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("startMicrophoneCapture").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StartMicrophoneCapture)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("stopMicrophoneCapture").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(StopMicrophoneCapture)).ToLocalChecked());
    
    Nan::Set(target, Nan::New("isMicrophoneCaptureActive").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(IsMicrophoneCaptureActive)).ToLocalChecked());

    Nan::Set(target, Nan::New("isMicRouteRecovering").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(IsMicRouteRecovering)).ToLocalChecked());

    Nan::Set(target, Nan::New("getMicInputDiagnostics").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(GetMicInputDiagnostics)).ToLocalChecked());

    Nan::Set(target, Nan::New("setLifecycleEventCallback").ToLocalChecked(),
             Nan::GetFunction(Nan::New<FunctionTemplate>(SetLifecycleEventCallback)).ToLocalChecked());
}

NODE_MODULE(native_audio, Init)