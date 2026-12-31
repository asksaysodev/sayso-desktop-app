import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCoachLaunch, resolveAfterSplash } from '../electron/utils/coachLaunch.ts';

const running = { bootDone: true, hasSession: true, splashUnfinished: false };

test('signed in: the launch link opens the coach', () => {
  assert.equal(resolveCoachLaunch(running), 'open-coach');
});

test('signed out: the launch link opens the login window, not the coach (SAYSO-802)', () => {
  for (const splashUnfinished of [true, false]) {
    assert.equal(resolveCoachLaunch({ ...running, hasSession: false, splashUnfinished }), 'splash-first');
  }
});

test('during boot the link waits, whatever the session looks like so far', () => {
  for (const hasSession of [true, false]) {
    assert.equal(resolveCoachLaunch({ ...running, bootDone: false, hasSession }), 'defer');
  }
});

test('signed in but still on the permissions screen: permissions come first', () => {
  assert.equal(resolveCoachLaunch({ ...running, splashUnfinished: true }), 'splash-first');
});

const afterLogin = { openOnboarding: false, launchPending: false, launchCoachPressed: false };

test('after a login that came from the launch link, the coach opens as web_app', () => {
  assert.equal(resolveAfterSplash({ ...afterLogin, launchPending: true }), 'web_app');
});

test('a normal login opens nothing', () => {
  assert.equal(resolveAfterSplash(afterLogin), null);
});

test('"Launch Coach" alone stays other, and keeps web_app when the link started it', () => {
  assert.equal(resolveAfterSplash({ ...afterLogin, launchCoachPressed: true }), 'other');
  assert.equal(resolveAfterSplash({ ...afterLogin, launchCoachPressed: true, launchPending: true }), 'web_app');
});

test('a due onboarding tour comes first', () => {
  assert.equal(resolveAfterSplash({ openOnboarding: true, launchPending: true, launchCoachPressed: true }), 'onboarding');
});
