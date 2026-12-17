import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCueStart } from '../src/coachWindow/helpers/cueStart.ts';

const SESSION = { sessionId: 's1' };

/** Runs a start and records the order things happened in. */
function start(overrides: Partial<Parameters<typeof runCueStart<typeof SESSION>>[1]> = {}) {
  const calls: string[] = [];
  const attempt = { id: 'a1', cancelled: false };
  const log = (name: string) => async () => { calls.push(name); };
  const run = () => runCueStart(attempt, {
    record: log('record'),
    createSession: async () => { calls.push('create'); return SESSION; },
    connect: log('connect'),
    discard: log('discard'),
    stopSession: log('stopSession'),
    ...overrides,
  });
  return { calls, attempt, run };
}

test('records before asking the server for a session', async () => {
  const { calls, run } = start();
  assert.equal(await run(), SESSION);
  assert.deepEqual(calls, ['record', 'create', 'connect']);
});

test('a refused start throws the recording away and shows the server\'s reason', async () => {
  const refusal = new Error('402');
  const { calls, run } = start({ createSession: async () => { throw refusal; } });
  await assert.rejects(run(), refusal);
  assert.deepEqual(calls, ['record', 'discard']);
});

test('a start that cannot connect closes its session', async () => {
  const failure = new Error('ETIMEDOUT');
  const { calls, run } = start({ connect: async () => { throw failure; } });
  await assert.rejects(run(), failure);
  assert.deepEqual(calls, ['record', 'create', 'discard', 'stopSession']);
});

test('Stop before the session exists: never connects, and closes the session when it arrives', async () => {
  let arrive!: (session: typeof SESSION) => void;
  const { calls, attempt, run } = start({ createSession: () => new Promise((resolve) => { arrive = resolve; }) });
  const result = run();
  attempt.cancelled = true;
  arrive(SESSION);
  assert.equal(await result, null);
  assert.deepEqual(calls, ['record', 'stopSession']);
});

test('Stop while connecting is not a failure, and closes the session', async () => {
  const { calls, attempt, run } = start({
    connect: async () => { attempt.cancelled = true; throw new Error('cue_start_cancelled'); },
  });
  assert.equal(await run(), null);
  assert.deepEqual(calls, ['record', 'create', 'stopSession']);
});

test('a start the server refuses after Stop stays silent', async () => {
  const { calls, attempt, run } = start({
    createSession: async () => { attempt.cancelled = true; throw new Error('402'); },
  });
  assert.equal(await run(), null);
  assert.deepEqual(calls, ['record']);
});
