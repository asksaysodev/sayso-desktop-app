// Run: npm test
// Lives outside electron/ so tsconfig.electron.json never compiles it into the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSentryEnvironment } from '../electron/utils/sentryEnvironment.ts';

test('unpackaged (npm run dev) reports development, not production', () => {
  assert.equal(resolveSentryEnvironment(undefined, false), 'development');
});

test('unpackaged reports development even if build_env is set', () => {
  assert.equal(resolveSentryEnvironment('staging', false), 'development');
});

test('packaged production build reports production', () => {
  assert.equal(resolveSentryEnvironment(undefined, true), 'production');
});

test('packaged staging build reports staging', () => {
  assert.equal(resolveSentryEnvironment('staging', true), 'staging');
});
