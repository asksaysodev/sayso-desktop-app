// Run: npm test
// SAYSO-713: the coach sends the computer's time zone on session start; it must never break the start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSystemTimeZone } from '../src/utils/systemTimeZone.ts';

test('returns the runtime zone by default', () => {
  assert.equal(getSystemTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test('passes a normal IANA name through', () => {
  assert.equal(getSystemTimeZone(() => 'America/Los_Angeles'), 'America/Los_Angeles');
});

test('missing, empty or oversized values are left out', () => {
  assert.equal(getSystemTimeZone(() => undefined), undefined);
  assert.equal(getSystemTimeZone(() => ''), undefined);
  assert.equal(getSystemTimeZone(() => 'x'.repeat(65)), undefined);
});

test('a runtime that throws never breaks the session start', () => {
  assert.equal(getSystemTimeZone(() => { throw new RangeError('no ICU'); }), undefined);
});
