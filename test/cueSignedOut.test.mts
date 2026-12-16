import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CUE_AUTH_RETRY_ERROR,
    CUE_SIGNED_OUT_ERROR,
    cueUnauthorizedError,
} from '../src/coachWindow/helpers/cueSignedOut.ts';

// What axios rejects with when POST /cue/session/new goes out with no token.
const missingToken = { response: { status: 401, data: { error: 'No token provided or invalid format' } } };

test('a 401 while signed out asks the user to sign in, never shows the server text (SAYSO-792)', () => {
    const banner = cueUnauthorizedError(missingToken, false);
    assert.deepEqual(banner, CUE_SIGNED_OUT_ERROR);
    assert.equal(banner?.action, 'sign-in');
    assert.doesNotMatch(banner!.message, /token/i);
});

test('a 401 while main still holds a session says try again, without a sign-in button', () => {
    const banner = cueUnauthorizedError(missingToken, true);
    assert.deepEqual(banner, CUE_AUTH_RETRY_ERROR);
    assert.equal(banner?.action, undefined);
});

test('other failures are left to the other mappers', () => {
    assert.equal(cueUnauthorizedError({ response: { status: 402, data: { code: 'NO_MINUTES_REMAINING' } } }, false), null);
    assert.equal(cueUnauthorizedError(new Error('Network Error'), false), null);
    assert.equal(cueUnauthorizedError(undefined, false), null);
});
