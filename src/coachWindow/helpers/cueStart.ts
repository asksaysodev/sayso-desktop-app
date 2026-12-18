/** One press of Start (or Reset). Stop cancels it through this: it may have no session yet. */
export interface CueStartAttempt {
    id: string;
    cancelled: boolean;
}

interface CueStartSteps<Session extends { sessionId: string }> {
    /** Starts recording. The audio is kept in this computer until `connect`. */
    record: () => Promise<void>;
    createSession: () => Promise<Session | null>;
    /** Sends the recorded audio, and the rest of the call after it. */
    connect: (sessionId: string, sessionCreatedAtMs: number) => Promise<unknown>;
    /** Throws the recorded audio away. */
    discard: (error: unknown) => Promise<void>;
    stopSession: (sessionId: string) => Promise<unknown>;
}

/**
 * Records while the server creates the session, then connects (SAYSO-788). Null when cancelled on
 * the way. However it ends short of connected, no session stays open on the server (SAYSO-355).
 * No imports, so test/cueStart.test.mts can run it.
 */
export async function runCueStart<Session extends { sessionId: string }>(
    attempt: CueStartAttempt,
    steps: CueStartSteps<Session>,
): Promise<Session | null> {
    let sessionId: string | undefined;

    try {
        const recording = steps.record();
        // Awaited below; until then a failure must not count as unhandled
        recording.catch(() => {});

        const session = await steps.createSession();
        sessionId = session?.sessionId;
        if (!session || !sessionId) throw new Error('Failed to create new cue session');

        if (!attempt.cancelled) {
            await recording;
            await steps.connect(sessionId, Date.now());
        }
        if (!attempt.cancelled) return session;
    } catch (error) {
        if (!attempt.cancelled) {
            // The start's own error is the one worth showing
            await steps.discard(error).catch(() => {});
            if (sessionId) await steps.stopSession(sessionId).catch(() => {});
            throw error;
        }
    }

    // Whoever cancelled it already stopped the recording
    if (sessionId) await steps.stopSession(sessionId).catch(() => {});
    return null;
}
