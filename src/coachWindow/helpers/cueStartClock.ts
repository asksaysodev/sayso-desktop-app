import type { CueStartRequestTiming, CueStartFailedReport } from '../../../electron/shared/cueStartTiming';

/**
 * The coach window's half of a start's timing (SAYSO-789). Main times the rest and writes the one
 * log line per start; a start that fails before reaching main is sent there with `failed`.
 */
export function startCueClock(kind: CueStartRequestTiming['kind']) {
    const timing: CueStartRequestTiming = { kind, pressedAtMs: Date.now() };
    let sessionId: string | undefined;
    let mainHasIt = false;

    return {
        sessionCreated(id: string): void {
            sessionId = id;
            timing.sessionCreatedAtMs = Date.now();
        },

        /** The timing to send with `start-cue`. From here on, main reports this start. */
        handToMain(): CueStartRequestTiming {
            mainHasIt = true;
            return timing;
        },

        failed(error: unknown): void {
            if (mainHasIt) return;
            const { response, code } = (error ?? {}) as { response?: { status?: number }; code?: string };
            const report: CueStartFailedReport = {
                timing,
                sessionId,
                error: response?.status ? `HTTP_${response.status}` : code ?? 'unknown',
            };
            window.electron?.ipcRenderer?.send('cue-start-failed', report);
        },
    };
}

export type CueStartClock = ReturnType<typeof startCueClock>;
