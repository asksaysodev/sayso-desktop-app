import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CUE_AUTH_RETRY_ERROR,
    CUE_SIGNED_OUT_ERROR,
    cueUnauthorizedError,
} from '../src/coachWindow/helpers/cueSignedOut.ts';

// What axios rejects with when POST /cue/session/new answers 401, after the
// interceptor's forced refresh tagged the request with its outcome.
const unauthorized = (authRefresh?: string, error = 'No token provided or invalid format') => ({
    response: { status: 401, data: { error } },
    config: authRefresh ? { _authRefresh: authRefresh } : {},
});

test('a 401 whose refresh says the session is gone asks the user to sign in (SAYSO-792)', () => {
    const banner = cueUnauthorizedError(unauthorized('invalid_grant'));
    assert.deepEqual(banner, CUE_SIGNED_OUT_ERROR);
    assert.equal(banner?.action, 'sign-in');
    assert.doesNotMatch(banner!.message, /token/i);
});

test('a 401 whose refresh hit a network blip says try again, without a sign-in button', () => {
    // e.g. an offline boot: main has no access token yet, but the session is fine
    const banner = cueUnauthorizedError(unauthorized('transient'));
    assert.deepEqual(banner, CUE_AUTH_RETRY_ERROR);
    assert.equal(banner?.action, undefined);
});

test("a 401 that survives a fresh token falls through to the server's reason", () => {
    assert.equal(cueUnauthorizedError(unauthorized('refreshed', 'Company not found')), null);
});

test('a 401 with no refresh outcome (no Electron context) falls through', () => {
    assert.equal(cueUnauthorizedError(unauthorized()), null);
});

test('other failures are left to the other mappers', () => {
    assert.equal(cueUnauthorizedError({ response: { status: 402, data: { code: 'NO_MINUTES_REMAINING' } } }), null);
    assert.equal(cueUnauthorizedError(new Error('Network Error')), null);
    assert.equal(cueUnauthorizedError(undefined), null);
});
