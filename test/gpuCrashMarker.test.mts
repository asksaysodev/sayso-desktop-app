// Run: npm test
// SAYSO-568: a GPU crash puts the next launch of the same version in safe GPU mode and
// is reported once. A bad marker always means a normal startup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GPU_CRASH_MARKER,
  isGpuSafeMode,
  markGpuCrashReported,
  readGpuCrashMarker,
  recordGpuCrash,
  shouldRecordGpuCrash,
  shouldReportGpuCrash,
} from '../electron/utils/gpuCrashMarker.ts';

const tempUserData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sayso-568-'));
const crash = { reason: 'crashed', exitCode: -1073741819, appVersion: '1.5.0' };

test('no marker: normal startup', () => {
  const marker = readGpuCrashMarker(tempUserData());
  assert.equal(marker, null);
  assert.equal(isGpuSafeMode(marker, '1.5.0'), false);
});

test('a crash is recorded and turns on safe mode for that version only', () => {
  const dir = tempUserData();
  recordGpuCrash(dir, crash);
  const marker = readGpuCrashMarker(dir);
  assert.ok(marker);
  const { at, ...rest } = marker;
  assert.deepEqual(rest, { ...crash, count: 1, reported: false });
  assert.ok(!Number.isNaN(Date.parse(at)));
  assert.equal(isGpuSafeMode(marker, '1.5.0'), true);
  assert.equal(isGpuSafeMode(marker, '1.5.1'), false);
});

test('count grows within a version and restarts on a new one', () => {
  const dir = tempUserData();
  recordGpuCrash(dir, crash);
  recordGpuCrash(dir, { ...crash, reason: 'oom' });
  assert.equal(readGpuCrashMarker(dir)?.count, 2);
  assert.equal(readGpuCrashMarker(dir)?.reason, 'oom');
  recordGpuCrash(dir, { ...crash, appVersion: '1.5.1' });
  assert.equal(readGpuCrashMarker(dir)?.count, 1);
});

test('reported sticks, keeps safe mode on, and a new crash clears it', () => {
  const dir = tempUserData();
  recordGpuCrash(dir, crash);
  markGpuCrashReported(dir, readGpuCrashMarker(dir)!);
  const marker = readGpuCrashMarker(dir);
  assert.equal(marker?.reported, true);
  assert.equal(isGpuSafeMode(marker, '1.5.0'), true);
  recordGpuCrash(dir, crash);
  assert.equal(readGpuCrashMarker(dir)?.reported, false);
  assert.equal(readGpuCrashMarker(dir)?.count, 2);
});

for (const junk of ['', 'not json', 'null', '[]', '"x"', '{}', '{"appVersion":"1.5.0"}',
  JSON.stringify({ ...crash, at: 'x', count: 'many' }),
  JSON.stringify({ ...crash, at: 'x', count: 0 }),
  JSON.stringify({ ...crash, at: 'x', count: 1.5 }),
  JSON.stringify({ ...crash, at: 'x', count: 1, exitCode: '1' })]) {
  test(`junk marker ${JSON.stringify(junk)} is ignored, and a crash replaces it`, () => {
    const dir = tempUserData();
    fs.writeFileSync(path.join(dir, GPU_CRASH_MARKER), junk);
    assert.equal(readGpuCrashMarker(dir), null);
    recordGpuCrash(dir, crash);
    assert.equal(readGpuCrashMarker(dir)?.count, 1);
  });
}

test('confirming an old report leaves a newer crash unreported', () => {
  const dir = tempUserData();
  recordGpuCrash(dir, crash);
  const old = readGpuCrashMarker(dir)!;
  recordGpuCrash(dir, crash);
  markGpuCrashReported(dir, old);
  assert.equal(readGpuCrashMarker(dir)?.count, 2);
  assert.equal(readGpuCrashMarker(dir)?.reported, false);
});

test('only a GPU crash on a running Windows app is recorded', () => {
  const gpu = { type: 'GPU', reason: 'crashed' };
  const running = { isWindows: true, isShuttingDown: false };
  assert.equal(shouldRecordGpuCrash(gpu, running), true);
  assert.equal(shouldRecordGpuCrash({ ...gpu, reason: 'killed' }, running), true);
  assert.equal(shouldRecordGpuCrash({ ...gpu, reason: 'clean-exit' }, running), false);
  assert.equal(shouldRecordGpuCrash({ ...gpu, type: 'Utility' }, running), false);
  assert.equal(shouldRecordGpuCrash(gpu, { ...running, isWindows: false }), false);
  assert.equal(shouldRecordGpuCrash(gpu, { ...running, isShuttingDown: true }), false);
});

test('only the primary instance reports, and only an unreported crash', () => {
  const marker = { ...crash, at: 'x', count: 1, reported: false };
  assert.equal(shouldReportGpuCrash(marker, true), true);
  assert.equal(shouldReportGpuCrash(marker, false), false);
  assert.equal(shouldReportGpuCrash({ ...marker, reported: true }, true), false);
  assert.equal(shouldReportGpuCrash(null, true), false);
});

test('an unreadable or unwritable marker never throws', () => {
  const dir = tempUserData();
  fs.mkdirSync(path.join(dir, GPU_CRASH_MARKER)); // a folder in its place fails both
  assert.equal(readGpuCrashMarker(dir), null);
  assert.doesNotThrow(() => recordGpuCrash(dir, crash));
  assert.doesNotThrow(() => recordGpuCrash(path.join(dir, 'missing'), crash));
});
