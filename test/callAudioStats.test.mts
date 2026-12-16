// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpuBusyPercent,
  createCallAudioTracker,
  lostMicAudio,
  sumCpuTimes,
  type CallAudioDetails,
} from '../electron/audio/callAudioStats.ts';
import { shouldRaiseAudioPriority } from '../electron/audio/audioPriority.ts';

const DETAILS: CallAudioDetails = {
  platform: 'windows',
  appVersion: '1.4.5',
  audioPriority: true,
  echo: { activePercent: 98, reductionDb: 1.2, addedLatencyMs: 4 },
  device: { cpu: 'Intel(R) N50', cores: 2, ramMb: 3716, freeRamMb: 270, cpuBusyPct: 97 },
};

const T0 = 1_000_000;

/** 10 ms chunks for `callSeconds`, skipping the ones `lost` says never arrived. */
function play(callSeconds: number, lost: (chunk: number) => boolean = () => false) {
  const tracker = createCallAudioTracker();
  tracker.reset();
  tracker.micOpened(T0);
  for (let i = 0; i < callSeconds * 100; i++) {
    if (!lost(i)) tracker.onMicChunk(10, T0 + i * 10);
  }
  tracker.stop(T0 + callSeconds * 1000);
  return tracker;
}

test('a healthy call: everything captured, nothing lost, no warning', () => {
  const stats = play(60).build(DETAILS);
  assert.equal(stats.duration_s, 60);
  assert.deepEqual(stats.mic, {
    captured_pct: 100,
    delivered_pct: 100,
    worst_20s_pct: 100,
    lost_before_app_s: 0,
    lost_in_echo_queue_s: 0,
    lost_in_delivery_s: 0,
  });
  assert.equal(stats.longest_freeze_ms, 10);
  assert.equal(lostMicAudio(stats), false);
});

test('a third of the mic never reaches us: lost before the app, and a warning', () => {
  const stats = play(60, (i) => i % 3 === 2).build(DETAILS);
  assert.equal(stats.mic.captured_pct, 66.7);
  assert.equal(stats.mic.delivered_pct, 66.7);
  assert.equal(stats.mic.lost_before_app_s, 20);
  assert.equal(stats.mic.lost_in_delivery_s, 0);
  assert.equal(lostMicAudio(stats), true);
});

test('packets the app was too slow to take were captured, but not delivered (Windows)', () => {
  const tracker = play(60, (i) => i % 4 === 3);
  tracker.onEvent('microphone_queue_overflow dropped=1000');
  tracker.onEvent('microphone_queue_overflow dropped=500');
  const { mic } = tracker.build(DETAILS);
  assert.equal(mic.captured_pct, 100);
  assert.equal(mic.delivered_pct, 75);
  assert.equal(mic.lost_in_delivery_s, 15);
  assert.equal(mic.lost_before_app_s, 0);
});

test('the worst 20 seconds show a bad stretch that the whole call hides', () => {
  const { mic } = play(400, (i) => i >= 10_000 && i < 11_000).build(DETAILS);
  assert.equal(mic.delivered_pct, 97.5);
  assert.equal(mic.worst_20s_pct, 50);
});

test('audio that arrives late after a freeze is a freeze, not lost audio', () => {
  const tracker = createCallAudioTracker();
  tracker.reset();
  tracker.micOpened(T0);
  for (let i = 0; i < 6000; i++) {
    // Chunks from 30 s to 33 s all arrive together at 33 s.
    const at = i >= 3000 && i < 3300 ? 33_000 : i * 10;
    tracker.onMicChunk(10, T0 + at);
  }
  tracker.stop(T0 + 60_000);
  const stats = tracker.build(DETAILS);
  assert.equal(stats.longest_freeze_ms, 3010);
  assert.equal(stats.mic.delivered_pct, 100);
  assert.equal(stats.mic.worst_20s_pct, 100);
});

test('macOS: silence filled in for missing audio does not count as captured', () => {
  const tracker = play(60);
  tracker.onEvent('aec_stopped mode=aec mic_dropped=100 system_dropped=10 mic_filled_ms=6000 mic_dropped_ms=1000 system_dropped_ms=107 worker_stall_ms_max=2900');
  const stats = tracker.build({ ...DETAILS, platform: 'mac' });
  assert.equal(stats.mic.delivered_pct, 90);
  assert.equal(stats.mic.captured_pct, 91.7);
  assert.equal(stats.mic.lost_in_echo_queue_s, 1);
  assert.equal(stats.mic.lost_before_app_s, 5);
  assert.equal(stats.system.lost_in_echo_queue_s, 0.1);
  assert.equal(stats.echo?.worker_stall_ms, 2900);
});

test('a running total is replaced by the final one, and a mic restart adds to it', () => {
  const tracker = play(60);
  tracker.onEvent('aec_stats mode=aec mic_filled_ms=1000');
  tracker.onEvent('aec_stopped mode=aec mic_filled_ms=2000');
  tracker.onEvent('aec_stopped mode=aec mic_filled_ms=1000');
  assert.equal(tracker.build(DETAILS).mic.lost_before_app_s, 3);
});

test('Windows capture thread numbers: mic only, summed over restarts', () => {
  const tracker = play(30);
  tracker.onEvent('capture_stats path=mic open_ms=20000 captured_ms=19000 gaps=2 gap_ms=40 discontinuities=3 poll_gap_ms_max=31');
  tracker.onEvent('capture_stats path=mic open_ms=10000 captured_ms=9000 gaps=1 gap_ms=60 discontinuities=1 poll_gap_ms_max=450');
  tracker.onEvent('capture_stats path=sys_audio open_ms=10000 captured_ms=1 gaps=9 gap_ms=9 discontinuities=9 poll_gap_ms_max=9999');
  assert.deepEqual(tracker.build(DETAILS).capture_thread, {
    captured_s: 28,
    gaps: 3,
    gap_s: 0.1,
    discontinuities: 4,
    longest_stall_ms: 450,
  });
  assert.equal(play(30).build(DETAILS).capture_thread, null, 'macOS sends none');
});

test('time asleep is not lost audio', () => {
  const tracker = createCallAudioTracker();
  tracker.reset();
  tracker.micOpened(T0);
  for (let i = 0; i < 3000; i++) tracker.onMicChunk(10, T0 + i * 10);
  tracker.sleep(T0 + 30_000);
  tracker.wake(T0 + 630_000);
  for (let i = 0; i < 3000; i++) tracker.onMicChunk(10, T0 + 630_000 + i * 10);
  tracker.stop(T0 + 660_000);
  const stats = tracker.build(DETAILS);
  assert.equal(stats.duration_s, 60);
  assert.equal(stats.mic.delivered_pct, 100);
  assert.equal(stats.mic.worst_20s_pct, 100);
  assert.ok(stats.longest_freeze_ms <= 10);
});

test('only the first stop counts, and chunks after it are ignored', () => {
  const tracker = play(30);
  tracker.onMicChunk(10_000, T0 + 31_000);
  tracker.stop(T0 + 90_000);
  const stats = tracker.build(DETAILS);
  assert.equal(stats.duration_s, 30);
  assert.equal(stats.mic.delivered_pct, 100);
});

test('a mic that never delivers: 0%, warned about only once the call is long enough', () => {
  const at = (callSeconds: number) => {
    const tracker = createCallAudioTracker();
    tracker.reset();
  tracker.micOpened(T0);
    tracker.stop(T0 + callSeconds * 1000);
    return tracker.build({ ...DETAILS, echo: null });
  };
  assert.equal(at(30).mic.delivered_pct, 0);
  assert.equal(at(30).echo, null);
  assert.equal(lostMicAudio(at(30)), true);
  assert.equal(lostMicAudio(at(5)), false);
});

test('a new call starts from zero', () => {
  const tracker = play(60, (i) => i % 2 === 0);
  tracker.onEvent('microphone_queue_overflow dropped=1000');
  tracker.reset();
  tracker.micOpened(T0);
  for (let i = 0; i < 3000; i++) tracker.onMicChunk(10, T0 + i * 10);
  tracker.stop(T0 + 30_000);
  assert.equal(tracker.build(DETAILS).mic.delivered_pct, 100);
  assert.equal(tracker.build(DETAILS).mic.lost_in_delivery_s, 0);
});

test('audio priority reads as off when Windows refused it', () => {
  const tracker = play(30);
  assert.equal(tracker.build(DETAILS).audio_priority, true);
  tracker.onEvent('audio_priority_unavailable path=mic code=1550');
  assert.equal(tracker.build(DETAILS).audio_priority, false);
});

test('the report fits what the server accepts: under 4 KB, at most 3 levels, snake_case names', () => {
  const tracker = play(30);
  tracker.onEvent('capture_stats path=mic captured_ms=1 gaps=0 gap_ms=0 discontinuities=0 poll_gap_ms_max=1');
  const stats = tracker.build({ ...DETAILS, device: { ...DETAILS.device, cpu: 'x'.repeat(128) } });
  assert.ok(Buffer.byteLength(JSON.stringify(stats)) < 4096);
  const check = (value: object, depth: number) => {
    assert.ok(depth <= 3);
    for (const [key, item] of Object.entries(value)) {
      assert.match(key, /^[a-z][a-z0-9_]{0,39}$/);
      assert.notEqual(item, undefined);
      if (item && typeof item === 'object') check(item, depth + 1);
    }
  };
  check(stats, 1);
});

test('how busy the computer was', () => {
  const before = sumCpuTimes([{ times: { user: 100, sys: 0, idle: 900 } }, { times: { user: 0, sys: 100, idle: 900 } }]);
  assert.equal(cpuBusyPercent(before, { idle: before.idle + 25, total: before.total + 100 }), 75);
  assert.equal(cpuBusyPercent(null, before), null);
  assert.equal(cpuBusyPercent(before, before), null);
});

test('a start that fails before the mic opens has nothing to report', () => {
  const tracker = createCallAudioTracker();
  tracker.reset();
  tracker.stop(T0 + 30_000);
  assert.equal(tracker.hadMic(), false);
  assert.equal(play(30).hadMic(), true);
});

/** 60 s of healthy audio, a sleep at 60 s, then mic audio from 660 s with no `resume`. */
function playMissedWake(secondsAfter: number, lost: (chunk: number) => boolean = () => false) {
  const tracker = createCallAudioTracker();
  tracker.reset();
  tracker.micOpened(T0);
  for (let i = 0; i < 6000; i++) tracker.onMicChunk(10, T0 + i * 10);
  tracker.sleep(T0 + 60_000);
  for (let i = 0; i < secondsAfter * 100; i++) {
    if (!lost(i)) tracker.onMicChunk(10, T0 + 660_000 + i * 10);
  }
  tracker.stop(T0 + 660_000 + secondsAfter * 1000);
  return tracker.build(DETAILS);
}

test('a wake the OS never reported: steady mic audio restarts the clock, so later loss still shows', () => {
  const healthy = playMissedWake(1860);
  assert.equal(healthy.duration_s, 60 + 1800);
  assert.equal(healthy.mic.delivered_pct, 100);
  const bad = playMissedWake(1860, (i) => i % 2 === 1);
  assert.equal(bad.duration_s, 60 + 1800);
  assert.ok(bad.mic.delivered_pct! < 55);
  assert.equal(lostMicAudio(bad), true);
});

test('a short dark wake is still sleep: neither its time nor its audio counts', () => {
  const stats = playMissedWake(45);
  assert.equal(stats.duration_s, 60);
  assert.equal(stats.mic.delivered_pct, 100);
  assert.equal(stats.mic.captured_pct, 100);
});

test('macOS without echo cancellation has no thread to raise: in neither priority group', () => {
  const tracker = play(30);
  assert.equal(tracker.build({ ...DETAILS, platform: 'mac' }).audio_priority, null);
  tracker.onEvent('aec_started rate=16000 frame_ms=10 setting=auto output=speakers');
  assert.equal(tracker.build({ ...DETAILS, platform: 'mac' }).audio_priority, true);
  assert.equal(tracker.build({ ...DETAILS, platform: 'mac', audioPriority: false }).audio_priority, false);
});

test('half of the sessions raise audio priority; the dev override wins', () => {
  const ids = [...'0123456789abcdef'].map((c) => `3ce6420d-cfe9-4020-a9f5-13ec62b6c67${c}`);
  assert.equal(ids.filter((id) => shouldRaiseAudioPriority(undefined, id)).length, 8);
  assert.ok(ids.every((id) => shouldRaiseAudioPriority('1', id)));
  assert.ok(ids.every((id) => !shouldRaiseAudioPriority('0', id)));
});
