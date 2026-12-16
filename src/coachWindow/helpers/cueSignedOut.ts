import type { CoachError } from '@/types/store/coachWindowStore';

/**
 * Banner copy for "Cue can't start because the desktop app has no session":
 * signed out elsewhere, refresh token revoked, or expired.
 *
 * Shown for a 401 on session creation and on `auth:session-expired`, so the two
 * can't race each other into different copy. SAYSO-792: the session-expired
 * event set its banner first, then the request's catch overwrote it with the raw
 * server 401, and the user saw "No token provided or invalid format".
 *
 * No runtime imports, so test/cueSignedOut.test.mts can load it directly.
 */
export const CUE_SIGNED_OUT_ERROR: CoachError = {
    message: "You're signed out of Sayso. Sign in to start Cue.",
    severity: 'warning',
    action: 'sign-in',
};

/** A 401 that survived the interceptor's refresh-and-retry while main still holds a session. */
export const CUE_AUTH_RETRY_ERROR: CoachError = {
    message: "We couldn't verify your Sayso session. Please try again.",
};

export const isUnauthorizedError = (error: unknown): boolean => (
    (error as { response?: { status?: number } } | null | undefined)?.response?.status === 401
);

/**
 * Banner for a 401 from session creation, or null for any other failure.
 * `isSignedIn` is main's auth state read after the interceptor's forced refresh:
 * false = the session is gone for good; true = the refresh hit a network blip,
 * and sending the user to sign in would be wrong.
 */
export const cueUnauthorizedError = (error: unknown, isSignedIn: boolean): CoachError | null => {
    if (!isUnauthorizedError(error)) return null;
    return isSignedIn ? CUE_AUTH_RETRY_ERROR : CUE_SIGNED_OUT_ERROR;
};
