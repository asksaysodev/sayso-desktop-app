import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as transientErrors from '../electron/utils/transientErrors.ts';

// AuthManager uses syntax Node can't strip and imports Sentry and the token store, so it is
// transpiled here and loaded with those two replaced.
const nodeRequire = createRequire(import.meta.url);
let saved: string | null = null;
const fakes: Record<string, unknown> = {
  '@sentry/electron/main': { setUser() {}, captureException() {} },
  '../utils/tokenStore': {
    loadRefreshToken: () => saved,
    saveRefreshToken: (token: string) => { saved = token; },
    clearRefreshToken: () => { saved = null; },
  },
  '../utils/transientErrors': transientErrors,
};
const source = readFileSync(new URL('../electron/auth/AuthManager.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
});
const loaded: any = {};
new Function('require', 'exports', outputText)((id: string) => fakes[id] ?? nodeRequire(id), loaded);

const jwt = (aal: string) => {
  const payload = { sub: 'u1', email: 'user@example.com', aal, exp: Math.floor(Date.now() / 1000) + 3600 };
  return `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
};
const tokens = (aal: string) => ({ access_token: jwt(aal), refresh_token: `refresh-${aal}` });
const TOTP = { id: 'f1', factor_type: 'totp', status: 'verified' };

let factors: unknown[];
let requests: string[];
/** Runs before the matching request answers. */
let during: { path: string; run: () => void } | null;
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved = null;
  factors = [TOTP];
  requests = [];
  during = null;
  globalThis.fetch = (async (input: string) => {
    const path = String(input);
    requests.push(path);
    if (during && path.includes(during.path)) during.run();
    if (path.includes('/verify')) return Response.json(tokens('aal2'));
    if (path.includes('/challenge')) return Response.json({ id: 'c1' });
    if (path.includes('/user')) return Response.json({ factors });
    return Response.json(tokens('aal1'));
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

function create() {
  const auth = new loaded.AuthManager();
  const events: string[] = [];
  for (const name of ['signed-in', 'signed-out', 'token-refreshed', 'session-expired']) auth.on(name, () => events.push(name));
  return { auth, events };
}

function assertNoSession(auth: any, events: string[]) {
  assert.equal(auth.hasSession(), false);
  assert.equal(auth.getState().isAuthenticated, false);
  assert.equal(auth.getState().accessToken, null);
  assert.equal(saved, null);
  assert.deepEqual(events, []);
}

test('a sign-in without MFA becomes the session', async () => {
  factors = [];
  const { auth, events } = create();
  assert.deepEqual(await auth.signIn('a', 'b'), { success: true });
  assert.equal(auth.hasSession(), true);
  assert.equal(saved, 'refresh-aal1');
  assert.deepEqual(events, ['signed-in']);
});

test('waiting for the MFA code is not a session, and the code completes it (SAYSO-802)', async () => {
  const { auth, events } = create();
  assert.equal((await auth.signIn('a', 'b')).mfaRequired, true);
  assertNoSession(auth, events);
  assert.deepEqual(await auth.verifyMFA('f1', '123456'), { success: true });
  assert.equal(auth.hasSession(), true);
  assert.equal(saved, 'refresh-aal2');
  assert.deepEqual(events, ['signed-in']);
});

test('an unlock or reconnect during the MFA step refreshes and saves nothing', async () => {
  const { auth, events } = create();
  await auth.signIn('a', 'b');
  const before = requests.length;
  assert.equal(await auth.forceRefresh(), null);
  assert.equal(await auth.getAccessToken(), null);
  assert.equal(requests.length, before);
  assertNoSession(auth, events);
});

test('no session is visible while the MFA lookup is in flight', async () => {
  const { auth, events } = create();
  let checked = false;
  during = { path: '/user', run: () => { assertNoSession(auth, events); checked = true; } };
  await auth.signIn('a', 'b');
  assert.equal(checked, true);
});

for (const path of ['grant_type=password', '/user']) {
  test(`closing the splash during ${path} drops the sign-in`, async () => {
    factors = [];
    const { auth, events } = create();
    during = { path, run: () => auth.cancelSignIn() };
    assert.equal((await auth.signIn('a', 'b')).success, false);
    assertNoSession(auth, events);
  });
}

test('closing the splash at the MFA step, or while the code is checked, drops the sign-in', async () => {
  const atStep = create();
  await atStep.auth.signIn('a', 'b');
  atStep.auth.cancelSignIn();
  assert.equal((await atStep.auth.verifyMFA('f1', '123456')).success, false);
  assertNoSession(atStep.auth, atStep.events);

  const inFlight = create();
  await inFlight.auth.signIn('a', 'b');
  during = { path: '/verify', run: () => inFlight.auth.cancelSignIn() };
  assert.equal((await inFlight.auth.verifyMFA('f1', '123456')).success, false);
  assertNoSession(inFlight.auth, inFlight.events);
});

test('closing the splash after a login keeps it, even with an earlier MFA step left unfinished', async () => {
  const { auth } = create();
  await auth.signIn('a', 'b');
  factors = [];
  await auth.signIn('c', 'd');
  auth.cancelSignIn();
  assert.equal(auth.hasSession(), true);
  assert.equal(auth.getState().isAuthenticated, true);
});
