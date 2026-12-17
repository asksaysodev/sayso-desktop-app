// How long each step of a Cue start takes (SAYSO-789). Pure, no electron or Sentry, so
// test/cueStartTimer.test.mts can replay a start.
//
// Recording and connecting run at the same time (SAYSO-788), so the steps overlap and don't add up
// to the total.

import type { CueStartRequestTiming } from '../shared/cueStartTiming';

/** When Sentry hears about a start that worked but was slow. These are alerts, not the goal: a full
 *  start should take under 3 s. Lower the second one once there are real start times to go by. */
export const SLOW_CONNECT_MS = 2000;
export const SLOW_START_MS = 5000;

/**
 * - session: the server creates the session (a reset closes the old one first)
 * - prepare: from there until the audio connections start to open (the token)
 * - connect: both audio connections open
 * - mic: from the press until the first mic audio arrives, retries included
 * - system_audio: from there until the call's audio is being captured
 */
export type CueStartStep = 'session' | 'prepare' | 'connect' | 'mic' | 'system_audio';
export type CueStartResult = 'ok' | 'failed' | 'cancelled';
export type CueStream = 'user' | 'prospect';

export interface CueStartSummary {
  kind: CueStartRequestTiming['kind'];
  result: CueStartResult;
  /** Where a start that didn't work stopped. */
  stoppedAt: CueStartStep | null;
  error: string | null;
  totalMs: number;
  /** Only the steps that began; one still running when the start ended is partial. */
  stepsMs: Partial<Record<CueStartStep, number>>;
  /** From the press until each side was being recorded. Anything said before that is lost. */
  recordingMs: Partial<Record<CueStream, number>>;
  /** From the start of `connect` until each connection opened. */
  connectedMs: Partial<Record<CueStream, number>>;
  /** Audio recorded before each connection opened, sent once it did. */
  heldMs: Partial<Record<CueStream, number>>;
  /** 2 when a connection stalled and a second one was tried. */
  connectAttempts: number;
  micAttempts: number;
  slowestStep: CueStartStep;
  /** Which limits a start that worked went over. A failed start is already reported as an error. */
  slow: Array<'connect' | 'total'>;
}

export function createCueStartTimer(request: CueStartRequestTiming, now: () => number = Date.now) {
  const pressedAtMs = request.pressedAtMs;
  const connectedAtMs: Partial<Record<CueStream, number>> = {};
  const recordingAtMs: Partial<Record<CueStream, number>> = {};
  let sessionAtMs: number | null = null;
  let connectAtMs: number | null = null;
  let connectAttempts = 0;
  let micAttempts = 0;
  let captureFailed = false;

  // Clamped: the system clock can be corrected mid-start.
  const between = (fromMs: number, toMs: number) => Math.max(0, toMs - fromMs);

  function currentStep(): CueStartStep {
    const recordingStep = recordingAtMs.user === undefined ? 'mic' : 'system_audio';
    if (captureFailed) return recordingStep;
    if (sessionAtMs === null) return 'session';
    if (connectAtMs === null) return 'prepare';
    if (connectedAtMs.user === undefined || connectedAtMs.prospect === undefined) return 'connect';
    return recordingStep;
  }

  return {
    sessionCreated(atMs: number): void {
      sessionAtMs = atMs;
    },

    connecting(): void {
      connectAtMs = now();
    },

    /** First open only: a reconnect later in the call is not part of the start. */
    connected(stream: CueStream, attempts = 1): void {
      if (connectedAtMs[stream] !== undefined) return;
      connectedAtMs[stream] = now();
      connectAttempts = Math.max(connectAttempts, attempts);
    },

    /** This side is being recorded: mic audio arrived, or capture of the call's audio began. */
    recording(stream: CueStream): void {
      recordingAtMs[stream] ??= now();
    },

    micAttempted(attempts: number): void {
      micAttempts += attempts;
    },

    captureFailed(): void {
      captureFailed = true;
    },

    finish(result: CueStartResult, error: string | null = null, heldMs: CueStartSummary['heldMs'] = {}): CueStartSummary {
      const endedAtMs = now();
      const steps: CueStartSummary['stepsMs'] = {
        session: between(pressedAtMs, sessionAtMs ?? endedAtMs),
        mic: between(pressedAtMs, recordingAtMs.user ?? endedAtMs),
      };
      if (sessionAtMs !== null) steps.prepare = between(sessionAtMs, connectAtMs ?? endedAtMs);
      if (connectAtMs !== null) {
        steps.connect = between(connectAtMs, Math.max(connectedAtMs.user ?? endedAtMs, connectedAtMs.prospect ?? endedAtMs));
      }
      if (recordingAtMs.user !== undefined) steps.system_audio = between(recordingAtMs.user, recordingAtMs.prospect ?? endedAtMs);

      const totalMs = between(pressedAtMs, endedAtMs);
      const slow: CueStartSummary['slow'] = [];
      if (result === 'ok') {
        if ((steps.connect ?? 0) > SLOW_CONNECT_MS) slow.push('connect');
        if (totalMs > SLOW_START_MS) slow.push('total');
      }
      const slowestStep = (Object.keys(steps) as CueStartStep[])
        .reduce((slowest, name) => ((steps[name] ?? 0) > (steps[slowest] ?? 0) ? name : slowest));
      const sinceMs = (fromMs: number | null, marks: Partial<Record<CueStream, number>>) => Object.fromEntries(
        Object.entries(marks).map(([stream, atMs]) => [stream, between(fromMs ?? atMs, atMs)]),
      ) as Partial<Record<CueStream, number>>;

      return {
        kind: request.kind,
        result,
        stoppedAt: result === 'ok' ? null : currentStep(),
        error,
        totalMs,
        stepsMs: steps,
        recordingMs: sinceMs(pressedAtMs, recordingAtMs),
        connectedMs: sinceMs(connectAtMs, connectedAtMs),
        heldMs: { ...heldMs },
        connectAttempts,
        micAttempts,
        slowestStep,
        slow,
      };
    },
  };
}

export type CueStartTimer = ReturnType<typeof createCueStartTimer>;

/** Short reason for the log line and Sentry. Never the message: a socket error can quote its URL,
 *  which carries the token. The full error is logged where it's caught. */
export function cueStartErrorCode(error: any): string {
  if (error?.message === 'permissions_denied') return error.message;
  if (error?.micStartReason) return String(error.micStartReason);
  if (error?.code) return String(error.code);
  const status = /Unexpected server response:\s*(\d{3})/.exec(error?.message ?? '')?.[1];
  return status ? `HTTP_${status}` : 'unknown';
}

/** The user stopped, reset or closed the coach while it was still starting. */
export function isCueStartCancelled(error: any): boolean {
  return error?.message === 'cue_start_cancelled' || error?.code === 'WS_DISCONNECTED';
}

/** Flat numbers for the log line and Sentry. A step that never ran is left out. */
export function cueStartNumbers(summary: CueStartSummary): Record<string, number> {
  const { stepsMs, connectedMs, recordingMs, heldMs } = summary;
  const numbers: Record<string, number | undefined> = {
    total_ms: summary.totalMs,
    recording_user_ms: recordingMs.user,
    recording_prospect_ms: recordingMs.prospect,
    session_ms: stepsMs.session,
    prepare_ms: stepsMs.prepare,
    connect_ms: stepsMs.connect,
    connect_user_ms: connectedMs.user,
    connect_prospect_ms: connectedMs.prospect,
    connect_attempts: summary.connectAttempts,
    mic_attempts: summary.micAttempts,
    held_user_ms: heldMs.user,
    held_prospect_ms: heldMs.prospect,
  };
  return Object.fromEntries(Object.entries(numbers).filter((entry): entry is [string, number] => entry[1] !== undefined));
}

export function formatCueStart(summary: CueStartSummary): string {
  const parts = [`kind=${summary.kind}`, `result=${summary.result}`];
  if (summary.stoppedAt) parts.push(`stopped_at=${summary.stoppedAt}`);
  for (const [name, value] of Object.entries(cueStartNumbers(summary))) parts.push(`${name}=${value}`);
  if (summary.slow.length > 0) parts.push(`slow=${summary.slow.join('+')}`);
  if (summary.error) parts.push(`error="${summary.error}"`);
  return parts.join(' ');
}
