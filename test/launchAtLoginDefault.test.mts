// Run: npm test
// SAYSO-734: Launch at Login is turned on once for new installs; existing installs and
// users who already decided are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decideLaunchAtLoginDefault,
  markLaunchAtLoginDefaultDecided,
  markLaunchAtLoginDefaultPending,
  LAUNCH_AT_LOGIN_DEFAULT_FLAG,
  LAUNCH_AT_LOGIN_DEFAULT_PENDING,
  MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS,
} from '../electron/utils/launchAtLoginDefault.ts';

function tempUserData(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sayso-734-'));
}

test('a fresh userData folder is a new install: apply the default', () => {
  assert.equal(decideLaunchAtLoginDefault(tempUserData()), 'apply');
});

test("Electron's own folders do not make a new install look existing", () => {
  const dir = tempUserData();
  for (const name of ['Cache', 'GPUCache', 'Preferences', 'Local Storage']) fs.mkdirSync(path.join(dir, name));
  assert.equal(decideLaunchAtLoginDefault(dir), 'apply');
});

for (const marker of ['debug-startup.log', 'auth.json']) {
  test(`${marker} from an earlier run means an existing install: leave it alone`, () => {
    const dir = tempUserData();
    fs.writeFileSync(path.join(dir, marker), '');
    assert.equal(decideLaunchAtLoginDefault(dir), 'existing-install');
  });
}

test('a logs folder from an earlier run means an existing install', () => {
  const dir = tempUserData();
  fs.mkdirSync(path.join(dir, 'logs'));
  assert.equal(decideLaunchAtLoginDefault(dir), 'existing-install');
});

test('once recorded, the default is never applied again (an opt-out sticks)', () => {
  const dir = tempUserData();
  markLaunchAtLoginDefaultDecided(dir);
  assert.ok(fs.existsSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_FLAG)));
  assert.equal(decideLaunchAtLoginDefault(dir), 'already-decided');
});

test('the flag wins over prior-install markers', () => {
  const dir = tempUserData();
  fs.writeFileSync(path.join(dir, 'debug-startup.log'), '');
  markLaunchAtLoginDefaultDecided(dir);
  assert.equal(decideLaunchAtLoginDefault(dir), 'already-decided');
});

test('a failed first attempt is retried even after setupLogging has written its log', () => {
  const dir = tempUserData();
  markLaunchAtLoginDefaultPending(dir);
  fs.writeFileSync(path.join(dir, 'debug-startup.log'), '');
  assert.equal(decideLaunchAtLoginDefault(dir), 'apply');
});

test('settling the default clears the pending retry', () => {
  const dir = tempUserData();
  markLaunchAtLoginDefaultPending(dir);
  markLaunchAtLoginDefaultDecided(dir);
  assert.equal(fs.existsSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_PENDING)), false);
  assert.equal(decideLaunchAtLoginDefault(dir), 'already-decided');
});

test('each attempt is counted, and retries stop at the limit', () => {
  const dir = tempUserData();
  fs.writeFileSync(path.join(dir, 'debug-startup.log'), '');
  for (let i = 1; i < MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS; i++) {
    markLaunchAtLoginDefaultPending(dir);
    assert.equal(decideLaunchAtLoginDefault(dir), 'apply', `after attempt ${i}`);
  }
  markLaunchAtLoginDefaultPending(dir);
  assert.equal(fs.readFileSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_PENDING), 'utf-8'), String(MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS));
  assert.equal(decideLaunchAtLoginDefault(dir), 'retries-exhausted');
});

test('an unreadable attempt count never causes unbounded retries', () => {
  const dir = tempUserData();
  fs.writeFileSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_PENDING), 'garbage');
  assert.equal(decideLaunchAtLoginDefault(dir), 'retries-exhausted');
});

test('the pending retry is cleared even when the flag write fails', () => {
  const dir = tempUserData();
  fs.writeFileSync(path.join(dir, 'debug-startup.log'), '');
  markLaunchAtLoginDefaultPending(dir);
  // A directory where the flag file should go makes the write throw (EISDIR).
  fs.mkdirSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_FLAG));
  assert.throws(() => markLaunchAtLoginDefaultDecided(dir));
  assert.equal(fs.existsSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_PENDING)), false);
  // Without the flag, the next launch reads as an existing install: settled, never re-registered.
  fs.rmdirSync(path.join(dir, LAUNCH_AT_LOGIN_DEFAULT_FLAG));
  assert.equal(decideLaunchAtLoginDefault(dir), 'existing-install');
});
