import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCueStartTimer, cueStartErrorCode, formatCueStart, isCueStartCancelled } from '../electron/audio/cueStartTimer.ts';

const PRESSED = 1_000_000;

/** A start with each moment given in ms after the press. */
function replay({ session = 500, connect = 520, user = 1400, prospect = 1420, attempts = 1, mic = 300, system = 400, end = 1420 } = {}) {
  let t = PRESSED;
  const timer = createCueStartTimer({ startId: 'a', kind: 'start', pressedAtMs: PRESSED }, () => t);
  const events: Array<[number, () => void]> = [
    [mic, () => { timer.micAttempted(1); timer.recording('user'); }],
    [system, () => timer.recording('prospect')],
    [session, () => timer.sessionCreated(t)],
    [connect, () => timer.connecting()],
    [user, () => timer.connected('user', attempts)],
    [prospect, () => timer.connected('prospect')],
  ];
  for (const [at, run] of events.toSorted((a, b) => a[0] - b[0])) {
    t = PRESSED + at;
    run();
  }
  t = PRESSED + end;
  return timer.finish('ok', null, { user: 1100, prospect: 1000 });
}

test('a normal start: recording and connecting overlap, both timed from the press', () => {
  const summary = replay();
  assert.deepEqual(summary.recordingMs, { user: 300, prospect: 400 });
  assert.deepEqual(summary.stepsMs, { session: 500, mic: 300, prepare: 20, connect: 900, system_audio: 100 });
  assert.equal(summary.totalMs, 1420);
  assert.deepEqual(summary.slow, []);
  assert.equal(
    formatCueStart(summary),
    'kind=start result=ok total_ms=1420 recording_user_ms=300 recording_prospect_ms=400 session_ms=500 prepare_ms=20 ' +
      'connect_ms=900 connect_user_ms=880 connect_prospect_ms=900 connect_attempts=1 mic_attempts=1 ' +
      'held_user_ms=1100 held_prospect_ms=1000',
  );
});

test('a stalled connection is slow, and does not delay the recording', () => {
  const summary = replay({ user: 2700, attempts: 2, end: 2700 });
  assert.deepEqual(summary.slow, ['connect']);
  assert.equal(summary.slowestStep, 'connect');
  assert.equal(summary.connectAttempts, 2);
  assert.equal(summary.recordingMs.user, 300);
});

test('both limits passed is still one summary', () => {
  assert.deepEqual(replay({ user: 18_500, end: 18_500 }).slow, ['connect', 'total']);
});

test('exactly at a limit is not slow', () => {
  assert.deepEqual(replay({ connect: 520, prospect: 2520, end: 2520 }).slow, []);
});

test('session creation failing stops at session, even though the mic was already on', () => {
  let t = 1000;
  const timer = createCueStartTimer({ startId: 'a', kind: 'reset', pressedAtMs: 1000 }, () => t);
  t = 1300;
  timer.micAttempted(1);
  timer.recording('user');
  t = 1800;
  const summary = timer.finish('failed', 'HTTP_402');
  assert.equal(summary.stoppedAt, 'session');
  assert.equal(summary.stepsMs.connect, undefined);
  assert.equal(summary.error, 'HTTP_402');
});

test('a mic that never came up stops at mic, whatever the server had done', () => {
  let t = 0;
  const timer = createCueStartTimer({ startId: 'a', kind: 'start', pressedAtMs: 0 }, () => t);
  t = 500;
  timer.sessionCreated(t);
  timer.connecting();
  timer.captureFailed();
  assert.equal(timer.finish('failed', 'engine_start_failed').stoppedAt, 'mic');
});

test('a failed or cancelled start is never slow: it is reported as an error, or not at all', () => {
  for (const result of ['failed', 'cancelled'] as const) {
    let t = 0;
    const timer = createCueStartTimer({ startId: 'a', kind: 'start', pressedAtMs: 0 }, () => t);
    t = 1000;
    timer.sessionCreated(t);
    timer.connecting();
    t = 31_000;
    const summary = timer.finish(result);
    assert.equal(summary.stoppedAt, 'connect');
    assert.equal(summary.stepsMs.connect, 30_000);
    assert.deepEqual(summary.slow, []);
  }
});

test('a reconnect later in the call does not change the connect time', () => {
  let t = 0;
  const timer = createCueStartTimer({ startId: 'a', kind: 'start', pressedAtMs: 0 }, () => t);
  timer.connecting();
  t = 200;
  timer.connected('user');
  t = 60_000;
  timer.connected('user');
  assert.equal(timer.finish('ok').connectedMs.user, 200);
});

test('error codes never include the message, which can quote a URL with the token', () => {
  assert.equal(cueStartErrorCode(new Error('permissions_denied')), 'permissions_denied');
  assert.equal(cueStartErrorCode({ micStartReason: 'engine_start_failed', code: 'X' }), 'engine_start_failed');
  assert.equal(cueStartErrorCode({ code: 'ETIMEDOUT' }), 'ETIMEDOUT');
  assert.equal(cueStartErrorCode(new Error('Unexpected server response: 503')), 'HTTP_503');
  assert.equal(cueStartErrorCode(new SyntaxError('Invalid URL: wss://x/?token=secret')), 'unknown');
});

test('a Stop while connecting or retrying the mic is a cancel', () => {
  assert.ok(isCueStartCancelled({ code: 'WS_DISCONNECTED' }));
  assert.ok(isCueStartCancelled(new Error('cue_start_cancelled')));
  assert.ok(!isCueStartCancelled({ code: 'ETIMEDOUT' }));
});
