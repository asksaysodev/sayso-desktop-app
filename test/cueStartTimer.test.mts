import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCueStartTimer, cueStartErrorCode, formatCueStart, isCueStartCancelled } from '../electron/audio/cueStartTimer.ts';

/** A start with the given step lengths; main picks it up 100 ms after the session exists. */
function replay({ session = 1500, user = 300, prospect = 320, mic = 400, attempts = 1, system = 300 } = {}) {
  let t = 1_000_000;
  const timer = createCueStartTimer({ kind: 'start', pressedAtMs: t, sessionCreatedAtMs: t + session }, () => t);
  t += session + 100;
  timer.begin('connect');
  const connectAt = t;
  for (const [stream, ms] of ([['user', user], ['prospect', prospect]] as const).toSorted((a, b) => a[1] - b[1])) {
    t = connectAt + ms;
    timer.connected(stream);
  }
  timer.begin('mic');
  t += mic;
  timer.micAttempted(attempts);
  timer.begin('system_audio');
  t += system;
  return timer.finish('ok');
}

test('a normal start: every step timed from the press, nothing slow', () => {
  const summary = replay();
  assert.deepEqual(summary.stepsMs, { session: 1500, prepare: 100, connect: 320, mic: 400, system_audio: 300 });
  assert.deepEqual(summary.connectedMs, { user: 300, prospect: 320 });
  assert.equal(summary.totalMs, 2620);
  assert.equal(summary.stoppedAt, null);
  assert.deepEqual(summary.slow, []);
  assert.equal(
    formatCueStart(summary),
    'kind=start result=ok total_ms=2620 session_ms=1500 prepare_ms=100 connect_ms=320 connect_user_ms=300 ' +
      'connect_prospect_ms=320 mic_ms=400 mic_attempts=1 system_audio_ms=300',
  );
});

test('one stalled connection is slow even when the full start is under its limit', () => {
  const summary = replay({ session: 1000, prospect: 2500 });
  assert.ok(summary.totalMs < 5000);
  assert.deepEqual(summary.slow, ['connect']);
  assert.equal(summary.slowestStep, 'connect');
});

test('mic retries alone can make the full start slow', () => {
  const summary = replay({ mic: 12_000, attempts: 3 });
  assert.deepEqual(summary.slow, ['total']);
  assert.equal(summary.slowestStep, 'mic');
  assert.equal(summary.micAttempts, 3);
});

test('both limits passed is still one summary', () => {
  assert.deepEqual(replay({ user: 18_500 }).slow, ['connect', 'total']);
});

test('exactly at a limit is not slow', () => {
  assert.deepEqual(replay({ session: 1000, prospect: 2000 }).slow, []);
});

test('session creation failing stops at session, with no later steps', () => {
  const timer = createCueStartTimer({ kind: 'reset', pressedAtMs: 1000 }, () => 1800);
  const line = formatCueStart(timer.finish('failed', 'HTTP_402'));
  assert.equal(line, 'kind=reset result=failed stopped_at=session total_ms=800 session_ms=800 mic_attempts=0 error="HTTP_402"');
});

test('a failed or cancelled start is never slow: it is reported as an error, or not at all', () => {
  for (const result of ['failed', 'cancelled'] as const) {
    let t = 0;
    const timer = createCueStartTimer({ kind: 'start', pressedAtMs: 0, sessionCreatedAtMs: 1000 }, () => t);
    t = 1000;
    timer.begin('connect');
    t = 31_000;
    const summary = timer.finish(result);
    assert.equal(summary.stoppedAt, 'connect');
    assert.equal(summary.stepsMs.connect, 30_000);
    assert.deepEqual(summary.slow, []);
  }
});

test('a reconnect later in the call does not change the connect time', () => {
  let t = 0;
  const timer = createCueStartTimer(undefined, () => t);
  timer.begin('connect');
  t = 200;
  timer.connected('user');
  t = 60_000;
  timer.connected('user');
  assert.equal(timer.finish('ok').connectedMs.user, 200);
});

test('error codes never include the message, which can quote a URL with the token', () => {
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
