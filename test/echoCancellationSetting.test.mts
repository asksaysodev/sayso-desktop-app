// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBuildEchoCancellationOn, shouldRunEchoCancellation } from '../electron/audio/echoCancellationSetting.ts';

test('the build switch: the env var wins, else only an explicit packaged true', () => {
  assert.equal(isBuildEchoCancellationOn('1', false), true);
  assert.equal(isBuildEchoCancellationOn('0', true), false);
  assert.equal(isBuildEchoCancellationOn(undefined, true), true);
  assert.equal(isBuildEchoCancellationOn(undefined, false), false);
  assert.equal(isBuildEchoCancellationOn(undefined, undefined), false);
  assert.equal(isBuildEchoCancellationOn('yes', 'true'), false);
});

test('runs only when the build switch and the user setting are both on (SAYSO-739)', () => {
  assert.equal(shouldRunEchoCancellation(true, true), true);
  assert.equal(shouldRunEchoCancellation(true, false), false);
  assert.equal(shouldRunEchoCancellation(false, true), false);
  assert.equal(shouldRunEchoCancellation(false, false), false);
});

test('a user setting that is not known yet counts as on (the default)', () => {
  assert.equal(shouldRunEchoCancellation(true, undefined), true);
  assert.equal(shouldRunEchoCancellation(true, null), true);
  assert.equal(shouldRunEchoCancellation(false, undefined), false);
});
