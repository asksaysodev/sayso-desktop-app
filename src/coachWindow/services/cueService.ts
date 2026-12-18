import type { CueConnectRequest, CueStartRequestTiming } from '../../../electron/shared/cueStartTiming';
import { CueStartError } from '@/utils/errorReporting';

function getCueApi() {
    if (!window.electron?.cue) {
        throw new Error('Electron cue API not available');
    }
    return window.electron.cue;
}

/** Records from now on. The audio stays in this computer until cue_startStreaming connects, and a
    start that can't record comes back as that call's error (SAYSO-788). */
export const cue_startRecording = async (request: CueStartRequestTiming) => {
    await getCueApi().record(request);
}

export const cue_startStreaming = async (request: Omit<CueConnectRequest, 'token'>) => {
    try {
        const token: string | null = await window.electron?.ipcRenderer?.invoke('auth:get-token') ?? null;

        if (!token) {
            throw new Error('No session found');
        }

        const result = await getCueApi().start({ ...request, token });

        if(!result || !result.success) {
            throw new CueStartError(result?.error);
        }

        return result;

    } catch (error) {
        console.error('Error starting cue streaming:', error);
        throw error;
    }
}

/** Throws away what was recorded for a start that failed. Main ignores it if it already did. */
export const cue_discardRecording = async (startId: string, error: unknown) => {
    const { response, code } = (error ?? {}) as { response?: { status?: number }; code?: string };
    await getCueApi().startFailed({
        startId,
        error: response?.status ? `HTTP_${response.status}` : code ?? 'unknown',
    });
}

/** The start needs this window no more. Main keeps a window closed mid-start alive (hidden) until
    then, so its session can still be closed on the server. */
export const cue_startSettled = (startId: string) => {
    window.electron?.ipcRenderer?.send('cue-start-settled', startId);
}

export const cue_stopStreaming = async () => {
    try {
        await getCueApi().stop();

    } catch (error) {
        console.error('Error stopping cue streaming:', error);
        throw error;
    }
}
