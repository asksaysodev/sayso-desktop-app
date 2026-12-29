// Notices when echo cancellation stops working during a call, and says how
// to recover. Platform-free; driven by the pipeline's worker thread, one
// 10 ms frame at a time.
//
// The engine can lose the echo without any stream or device change: a
// timing step that lands the reference after its echo (where it cannot be
// cancelled), or a filter stuck after a disturbance. Nothing else in the
// pipeline would notice, so the watchdog measures the result instead: echo
// removed while the far end is talking, against what is normal for this
// device (learned during the call, with a fixed floor). When that stays low, it compares
// the mic and the cleaned mic with the reference to tell real uncancelled
// echo from the rep simply talking, and to find where the echo actually is.
//
// Its decision is one of: nothing, re-align the reference by a measured
// amount and restart the engine, or restart the engine. Every detection,
// action and recovery comes with a lifecycle event for the log.

#ifndef SAYSO_AEC_ECHO_WATCHDOG_H_
#define SAYSO_AEC_ECHO_WATCHDOG_H_

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace sayso::aec {

class EchoWatchdog {
 public:
  struct Decision {
    enum Kind { kNone, kRealign, kRestart } kind = kNone;
    // kRealign: move the reference this many 48 kHz samples later on the mic's
    // timeline (negative = earlier), then restart the engine.
    int64_t shiftSamples = 0;
    std::vector<std::string> events;  // lifecycle events to emit, in order
  };

  EchoWatchdog();

  // A new session: everything is forgotten.
  void Reset();
  // A mic or system-audio stream changed: the echo's position on the new
  // device is not known yet.
  void ForgetEchoPosition();
  // The engine was (re)created: give it time to converge before judging it.
  void OnEngineStarted();

  // One processed 10 ms frame at 48 kHz: the reference the engine got, the raw
  // mic, and what was sent on (cleaned when `cancelled`).
  Decision OnFrame(const float* reference, const float* mic, const float* out, size_t samples, bool cancelled);

  uint64_t detections() const { return detections_; }
  uint64_t realignments() const { return realignments_; }
  uint64_t restarts() const { return restarts_; }
  uint64_t recoveries() const { return recoveries_; }

 private:
  struct Match {
    bool found = false;
    int lag = 0;         // analysis samples; > 0 = echo after its reference
    double micCorr = 0;  // how much of the mic is that echo
  };
  // Limits for the current device, in dB of echo removed per judged second.
  struct Limits {
    double normal = -1;  // the device's normal, -1 = not known yet
    double degraded = 0, recovered = 0, healthy = 0;
  };
  double NormalDb() const;
  Limits CurrentLimits() const;
  void RememberNormal(double removed);
  Match FindEcho(size_t windowSamples) const;
  double ResidualCorrelation(int lag) const;
  void Push(std::vector<float>& ring, const float* frame, size_t samples);
  void Linear(const std::vector<float>& ring, size_t newest, size_t count, std::vector<float>& out) const;

  // Analysis history (reference, mic, output), downsampled, newest last.
  std::vector<float> ref_, mic_, out_;
  size_t written_ = 0;  // analysis samples written so far (ring position = written_ % size)
  // Loudness per 10 ms frame (RMS) of the reference and of what was sent on,
  // newest last. The engine's suppressor scrambles the residual's waveform,
  // but residual echo still follows the reference's loudness.
  std::vector<float> refLevel_, outLevel_;
  mutable std::vector<float> a_, b_;  // scratch

  // Current one-second window.
  int windowFrames_ = 0;
  int farFrames_ = 0;
  double sumMic_ = 0, sumOut_ = 0;
  int lowWindows_ = 0;

  uint64_t frames_ = 0;           // frames seen this session
  uint64_t engineFrame_ = 0;      // frame the engine last started at
  uint64_t quietUntil_ = 0;       // no checks before this frame (cooldown / backoff)
  uint64_t backoffFrames_ = 0;
  uint64_t actedAt_ = 0;          // frame of the last action, 0 = none pending
  uint64_t lastLagCheck_ = 0;
  bool echoKnown_ = false;
  int echoLag_ = 0;               // where the echo sits when cancellation works, analysis samples
  // Echo removed in this device's recent normal seconds (a ring, newest at
  // normalPos_ - 1 once full): what "degraded" is measured against.
  std::vector<float> normal_;
  size_t normalPos_ = 0;

  uint64_t detections_ = 0, realignments_ = 0, restarts_ = 0, recoveries_ = 0;
};

}  // namespace sayso::aec

#endif  // SAYSO_AEC_ECHO_WATCHDOG_H_
