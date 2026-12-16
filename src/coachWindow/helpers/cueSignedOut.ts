import type { CoachError } from '@/types/store/coachWindowStore';

/**
 * Banner copy for "Cue can't start because the desktop app has no session":
 * signed out elsewhere, refresh token revoked, or expired.
 *
 * Shown for a 401 on session creation when the refresh says the session is gone,
 * and on `auth:session-expired`, so the two can't race each other into different
 * copy. SAYSO-792: the session-expired event set its banner first, then the
 * request's catch overwrote it with the raw server 401, and the user saw "No
 * token provided or invalid format".
 *
 * No runtime imports, so test/cueSignedOut.test.mts can load it directly.
 */
export const CUE_SIGNED_OUT_ERROR: CoachError = {
    message: "You're signed out of Sayso. Sign in to start Cue.",
    severity: 'warning',
    action: 'sign-in',
};

/** A 401 whose forced refresh hit a network blip: the session may well be fine. */
export const CUE_AUTH_RETRY_ERROR: CoachError = {
    message: "We couldn't verify your Sayso session. Please try again.",
};

/**
 * What the axios 401 handler's forced refresh said (src/config/axios.ts):
 * 'invalid_grant' = the session is gone for good, 'transient' = network blip,
 * 'refreshed' = a fresh token was still refused. Undefined: not a 401, or no
 * Electron context.
 */
type AuthRefreshOutcome = 'invalid_grant' | 'transient' | 'refreshed' | undefined;

interface MaybeAxiosError {
    response?: { status?: number };
    config?: { _authRefresh?: AuthRefreshOutcome };
}

/**
 * Banner for a 401 from session creation, or null to fall through to the other
 * mappers (and the server's own text, which is user-facing since SAYSO-792).
 *
 * Decided by the refresh's outcome, never by main's `isAuthenticated`: that is
 * false during an offline boot while the refresh token is still good, and would
 * send a signed-in user to the login window.
 */
export const cueUnauthorizedError = (error: unknown): CoachError | null => {
    const e = error as MaybeAxiosError | null | undefined;
    if (e?.response?.status !== 401) return null;
    switch (e.config?._authRefresh) {
        case 'invalid_grant': return CUE_SIGNED_OUT_ERROR;
        case 'transient': return CUE_AUTH_RETRY_ERROR;
        // A fresh token still refused: the server's reason (e.g. no account) is the useful one
        default: return null;
    }
};
