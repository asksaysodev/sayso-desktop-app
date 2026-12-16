#include "echo_watchdog.h"

#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>

namespace sayso::aec {
namespace {

// Analysis at 4 kHz: plenty for locating speech echo, cheap to correlate.
constexpr size_t kDecimation = 12;              // 48 kHz -> 4 kHz
constexpr double kAnalysisRate = 48000.0 / kDecimation;
constexpr size_t kHistory = 8000;               // 2 s of analysis samples
// Where an echo can be relative to its reference: up to 100 ms ahead of it
// (misaligned) and 250 ms behind it (speaker and room latency).
constexpr int kMaxEchoAhead = 400;              // 100 ms
constexpr int kMaxEchoBehind = 1000;            // 250 ms
// The far end counts as talking above about -50 dBFS (mean square per frame).
constexpr double kFarEndMeanSquare = 1e-5;
constexpr int kWindowFrames = 100;              // judged once a second
constexpr int kMinFarFrames = 30;               // with at least 0.3 s of far-end speech
// Healthy calls remove 12-17 dB; a lost echo leaves under 6.
constexpr double kDegradedDb = 6.0;
constexpr double kRecoveredDb = 10.0;
constexpr double kHealthyDb = 12.0;
constexpr int kLowWindows = 2;                  // two low seconds in a row
constexpr uint64_t kSettleFrames = 300;         // 3 s for a (re)started engine to converge
constexpr uint64_t kFirstBackoffFrames = 500;   // 5 s between actions, doubling while they fail
constexpr uint64_t kMaxBackoffFrames = 6000;    // up to 60 s
constexpr uint64_t kLearnEveryFrames = 1000;    // re-measure the healthy echo position every 10 s
constexpr size_t kLearnWindow = 2000;           // 0.5 s
constexpr size_t kCheckWindow = 4000;           // 1 s
// Correlations: the mic carries clear echo of the reference; the cleaned mic
// still carries it (the canceller is not removing it, as opposed to the rep
// talking over it); a reliable measurement of where a healthy echo sits.
constexpr double kEchoCorr = 0.3;
constexpr double kResidualCorr = 0.25;
constexpr double kLearnCorr = 0.5;
constexpr int kAlignTolerance = 8;              // 2 ms
constexpr size_t kLevelHistory = 300;           // 3 s of 10 ms loudness values
constexpr size_t kLevelWindow = 150;            // compared over 1.5 s

std::string Fmt(const char* format, ...) {
  char buf[256];
  va_list args;
  va_start(args, format);
  vsnprintf(buf, sizeof(buf), format, args);
  va_end(args);
  return buf;
}

double Ms(int analysisSamples) { return analysisSamples * 1000.0 / kAnalysisRate; }

}  // namespace

EchoWatchdog::EchoWatchdog()
    : ref_(kHistory, 0.0f), mic_(kHistory, 0.0f), out_(kHistory, 0.0f), refLevel_(kLevelHistory, 0.0f),
      outLevel_(kLevelHistory, 0.0f) {}

void EchoWatchdog::Reset() {
  std::fill(ref_.begin(), ref_.end(), 0.0f);
  std::fill(mic_.begin(), mic_.end(), 0.0f);
  std::fill(out_.begin(), out_.end(), 0.0f);
  std::fill(refLevel_.begin(), refLevel_.end(), 0.0f);
  std::fill(outLevel_.begin(), outLevel_.end(), 0.0f);
  written_ = 0;
  windowFrames_ = farFrames_ = lowWindows_ = 0;
  sumMic_ = sumOut_ = 0;
  frames_ = engineFrame_ = quietUntil_ = backoffFrames_ = actedAt_ = lastLagCheck_ = 0;
  echoKnown_ = false;
  echoLag_ = 0;
  detections_ = realignments_ = restarts_ = recoveries_ = 0;
}

void EchoWatchdog::ForgetEchoPosition() {
  echoKnown_ = false;
  lowWindows_ = 0;
}

void EchoWatchdog::OnEngineStarted() {
  engineFrame_ = frames_;
  windowFrames_ = farFrames_ = lowWindows_ = 0;
  sumMic_ = sumOut_ = 0;
}

void EchoWatchdog::Push(std::vector<float>& ring, const float* frame, size_t samples) {
  size_t pos = written_;
  for (size_t i = 0; i + kDecimation <= samples; i += kDecimation) {
    float sum = 0;
    for (size_t j = 0; j < kDecimation; j++) sum += frame[i + j];
    ring[pos % kHistory] = sum / kDecimation;
    pos++;
  }
}

void EchoWatchdog::Linear(const std::vector<float>& ring, size_t newest, size_t count, std::vector<float>& out) const {
  out.resize(count);
  for (size_t i = 0; i < count; i++) out[i] = ring[(newest - count + i) % kHistory];
}

// Where the mic's echo of the reference is: the lag with the strongest
// normalized correlation over the last `windowSamples`, mic leading by up to
// kMaxEchoAhead or trailing by up to kMaxEchoBehind.
EchoWatchdog::Match EchoWatchdog::FindEcho(size_t windowSamples) const {
  Match m;
  const size_t span = windowSamples + kMaxEchoAhead + kMaxEchoBehind;
  if (written_ < span) return m;
  Linear(mic_, written_, span, a_);
  Linear(ref_, written_, span, b_);
  const size_t first = kMaxEchoBehind;  // mic samples [first, first + windowSamples)
  double micEnergy = 0;
  for (size_t i = first; i < first + windowSamples; i++) micEnergy += a_[i] * a_[i];
  if (micEnergy <= 0) return m;
  // Reference energy under the window at each lag, from a running sum.
  double best = -1;
  for (int lag = -kMaxEchoAhead; lag <= kMaxEchoBehind; lag++) {
    const float* r = b_.data() + (static_cast<std::ptrdiff_t>(first) - lag);
    const float* x = a_.data() + first;
    double c = 0, e = 0;
    for (size_t i = 0; i < windowSamples; i++) {
      c += static_cast<double>(x[i]) * r[i];
      e += static_cast<double>(r[i]) * r[i];
    }
    if (e <= 0) continue;
    const double n = c / std::sqrt(micEnergy * e);
    if (n > best) {
      best = n;
      m.lag = lag;
    }
  }
  m.found = best > 0;
  m.micCorr = best;
  return m;
}

// How closely the loudness of what was sent on follows the reference's, at
// the echo's lag (in 10 ms frames, either neighbour too): high when echo is
// left in it, low when it carries only the rep's voice and noise.
double EchoWatchdog::ResidualCorrelation(int lag) const {
  const size_t levels = std::min<size_t>(frames_, kLevelHistory);
  const int lagFrames = static_cast<int>(std::lround(Ms(lag) / 10.0));
  const int reach = std::max(std::abs(lagFrames) + 1, 1);
  if (levels < kLevelWindow + static_cast<size_t>(reach)) return 0;
  double best = 0;
  for (int l = lagFrames - 1; l <= lagFrames + 1; l++) {
    // out frame k against reference frame k - l, over the newest frames whose
    // reference partner is also in the history.
    double so = 0, sr = 0, soo = 0, srr = 0, sor = 0;
    int n = 0;
    for (size_t i = 0; i < kLevelWindow; i++) {
      const int64_t k = static_cast<int64_t>(frames_) - 1 - static_cast<int64_t>(i) - std::max(-l, 0);
      const int64_t j = k - l;
      if (k < 0 || j < 0 || static_cast<int64_t>(frames_) - j > static_cast<int64_t>(kLevelHistory)) continue;
      const double o = outLevel_[static_cast<size_t>(k) % kLevelHistory];
      const double r = refLevel_[static_cast<size_t>(j) % kLevelHistory];
      so += o; sr += r; soo += o * o; srr += r * r; sor += o * r;
      n++;
    }
    if (n < 50) continue;
    const double vo = soo - so * so / n, vr = srr - sr * sr / n;
    if (vo <= 0 || vr <= 0) continue;
    best = std::max(best, (sor - so * sr / n) / std::sqrt(vo * vr));
  }
  return best;
}

EchoWatchdog::Decision EchoWatchdog::OnFrame(const float* reference, const float* mic, const float* out,
                                             size_t samples, bool cancelled) {
  Decision d;
  frames_++;
  Push(ref_, reference, samples);
  Push(mic_, mic, samples);
  Push(out_, out, samples);
  written_ += samples / kDecimation;

  double refSq = 0, micSq = 0, outSq = 0;
  for (size_t i = 0; i < samples; i++) {
    refSq += static_cast<double>(reference[i]) * reference[i];
    micSq += static_cast<double>(mic[i]) * mic[i];
    outSq += static_cast<double>(out[i]) * out[i];
  }
  refLevel_[(frames_ - 1) % kLevelHistory] = static_cast<float>(std::sqrt(refSq / samples));
  outLevel_[(frames_ - 1) % kLevelHistory] = static_cast<float>(std::sqrt(outSq / samples));
  windowFrames_++;
  if (cancelled && refSq / samples > kFarEndMeanSquare && frames_ - engineFrame_ >= kSettleFrames) {
    farFrames_++;
    sumMic_ += micSq;
    sumOut_ += outSq;
  }
  if (windowFrames_ < kWindowFrames) return d;

  const bool judged = farFrames_ >= kMinFarFrames;
  const double removed = judged ? 10.0 * std::log10((sumMic_ + 1e-12) / (sumOut_ + 1e-12)) : 0.0;
  windowFrames_ = farFrames_ = 0;
  sumMic_ = sumOut_ = 0;
  if (!judged) return d;

  if (actedAt_ != 0 && removed >= kRecoveredDb) {
    recoveries_++;
    d.events.push_back(Fmt("aec_recovered reduction_db=%.1f after_s=%.1f", removed, (frames_ - actedAt_) / 100.0));
    actedAt_ = 0;
    backoffFrames_ = 0;
  }
  if (removed >= kHealthyDb && frames_ - lastLagCheck_ >= kLearnEveryFrames) {
    // Cancellation works: remember where the echo is on this device.
    lastLagCheck_ = frames_;
    const Match m = FindEcho(kLearnWindow);
    if (m.found && m.micCorr >= kLearnCorr) {
      echoKnown_ = true;
      echoLag_ = m.lag;
    }
  }

  lowWindows_ = removed < kDegradedDb ? lowWindows_ + 1 : 0;
  if (lowWindows_ < kLowWindows || frames_ < quietUntil_) return d;
  lowWindows_ = 0;
  backoffFrames_ = backoffFrames_ == 0 ? kFirstBackoffFrames : std::min(backoffFrames_ * 2, kMaxBackoffFrames);
  quietUntil_ = frames_ + backoffFrames_;

  // Low figures alone are not enough: the rep talking over the far end, or a
  // headset with no echo at all, look the same. Act only when the mic clearly
  // carries the far end's echo and the cleaned mic still does.
  const Match m = FindEcho(kCheckWindow);
  if (!m.found || m.micCorr < kEchoCorr) return d;
  const double residual = ResidualCorrelation(m.lag);
  if (residual < kResidualCorr) return d;

  detections_++;
  actedAt_ = frames_;
  // Where the echo should be: where it was while cancellation worked, or, not
  // known yet, at least not ahead of its reference (which cannot be cancelled).
  const int target = echoKnown_ ? echoLag_ : std::max(m.lag, 0);
  const std::string expected = echoKnown_ ? Fmt("%.1f", Ms(target)) : "unknown";
  if (std::abs(m.lag - target) > kAlignTolerance) {
    d.kind = Decision::kRealign;
    d.shiftSamples = static_cast<int64_t>(m.lag - target) * static_cast<int64_t>(kDecimation);
    realignments_++;
    d.events.push_back(Fmt("aec_degraded reduction_db=%.1f echo_corr=%.2f residual_corr=%.2f echo_lag_ms=%.1f "
                           "expected_lag_ms=%s action=realign shift_ms=%.1f",
                           removed, m.micCorr, residual, Ms(m.lag), expected.c_str(), Ms(m.lag - target)));
  } else {
    d.kind = Decision::kRestart;
    restarts_++;
    d.events.push_back(Fmt("aec_degraded reduction_db=%.1f echo_corr=%.2f residual_corr=%.2f echo_lag_ms=%.1f "
                           "expected_lag_ms=%s action=restart",
                           removed, m.micCorr, residual, Ms(m.lag), expected.c_str()));
  }
  return d;
}

}  // namespace sayso::aec
