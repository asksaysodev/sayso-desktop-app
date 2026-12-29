/**
 * Banner copy for a cue start failure, keyed by `CueStartError.code`. No imports, so
 * test/cueStartCopy.test.mts can run it (cueErrorMessage.ts pulls in Sentry).
 *
 * The code is mostly free-form: main returns `error.message` verbatim (electron/audio/audioManager.ts),
 * so everything except `permissions_denied` and typed mic failures arrives as English or a raw Node
 * error string. A typed mic failure is `mic_start_failed reason=<reason>` (electron/recorder.ts), with
 * the reasons from electron/audio/IAudioProvider.ts. Order matters: first match wins.
 */
export const CUE_NO_MIC_MESSAGE =
    "Sayso can't find a microphone. Connect one or check your sound settings, then try again.";

export const CUE_CONNECTIVITY_MESSAGE =
    "Couldn't connect to Sayso. Check your network and try again.";

export const CUE_MIC_BUSY_MESSAGE =
    "Sayso couldn't access your microphone. Another app may be using it.";

const MESSAGE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
    // No capture device at all (Windows: no default input endpoint; macOS: no input node)
    [/mic_start_failed reason=no_input_node/i, CUE_NO_MIC_MESSAGE],
    // already_active and callback_empty are Sayso's own faults, not the mic's: they keep the generic copy
    [/mic_start_failed(?! reason=(?:already_active|callback_empty))|failed to start microphone capture|startmicrophonecapture/i, CUE_MIC_BUSY_MESSAGE],
    [
        /native audio module not loaded|native module not found|startprospectstreaming method not available|native module may need to be rebuilt/i,
        "Sayso's audio engine isn't ready. Restart the app and try again.",
    ],
    [
        /enotfound|eai_again|econnrefused|etimedout|econnreset|connection timeout|socket hang up|getaddrinfo|network|fetch failed/i,
        CUE_CONNECTIVITY_MESSAGE,
    ],
];

/** The copy for a start failure code, or null when no pattern knows it (the caller shows generic copy). */
export const cueStartCodeMessage = (code: string): string | null => {
    const match = MESSAGE_PATTERNS.find(([pattern]) => pattern.test(code));
    return match ? match[1] : null;
};
