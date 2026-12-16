// How long each step of a Cue start takes (SAYSO-789). Pure, no electron or Sentry, so
// test/cueStartTimer.test.mts can replay a start. audioManager.ts logs and reports the result.

import type { CueStartRequestTiming } from '../shared/cueStartTiming';

/** When Sentry hears about a start that worked but was slow. These are alerts, not the goal: a full
 *  start should take under 3 s. Lower the second one once there are real start times to go by. */
export const SLOW_CONNECT_MS = 2000;
export const SLOW_START_MS = 5000;

/**
 * In order, each ending where the next begins:
 * - session: the server creates the session
 * - prepare: token, permission check, cleanup of a previous capture
 * - connect: both audio connections open
 * - mic: retries included, until the first mic audio arrives (or we stop waiting for it)
 * - system_audio: until capture starts, not until someone speaks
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
  /** Only the steps that ran; the last one is partial when the start didn't work. */
  stepsMs: Partial<Record<CueStartStep, number>>;
  /** From the start of `connect` until each connection opened. */
  connectedMs: Partial<Record<CueStream, number>>;
  micAttempts: number;
  slowestStep: CueStartStep;
  /** Which limits a start that worked went over. A failed start is already reported as an error. */
  slow: Array<'connect' | 'total'>;
}

export function createCueStartTimer(request: CueStartRequestTiming | undefined, now: () => number = Date.now) {
  const startedAtMs = request?.pressedAtMs ?? now();
  const stepsMs: CueStartSummary['stepsMs'] = {};
  const connectedMs: CueStartSummary['connectedMs'] = {};
  let step: CueStartStep = request ? 'session' : 'prepare';
  let stepStartedAtMs = startedAtMs;
  let micAttempts = 0;

  // Clamped: the system clock can be corrected mid-start.
  const since = (fromMs: number, atMs: number) => Math.max(0, atMs - fromMs);

  function begin(next: CueStartStep, atMs = now()): void {
    stepsMs[step] = since(stepStartedAtMs, atMs);
    step = next;
    stepStartedAtMs = atMs;
  }

  if (request?.sessionCreatedAtMs !== undefined) begin('prepare', request.sessionCreatedAtMs);

  return {
    /** Ends the current step and starts the next one. */
    begin: (next: CueStartStep) => begin(next),

    /** First open only: a reconnect later in the call is not part of the start. */
    connected(stream: CueStream): void {
      connectedMs[stream] ??= since(stepStartedAtMs, now());
    },

    micAttempted(attempts: number): void {
      micAttempts += attempts;
    },

    finish(result: CueStartResult, error: string | null = null): CueStartSummary {
      const endedAtMs = now();
      const steps = { ...stepsMs, [step]: since(stepStartedAtMs, endedAtMs) };
      const totalMs = since(startedAtMs, endedAtMs);
      const slow: CueStartSummary['slow'] = [];
      if (result === 'ok') {
        if ((steps.connect ?? 0) > SLOW_CONNECT_MS) slow.push('connect');
        if (totalMs > SLOW_START_MS) slow.push('total');
      }
      const slowestStep = (Object.keys(steps) as CueStartStep[])
        .reduce((slowest, name) => ((steps[name] ?? 0) > (steps[slowest] ?? 0) ? name : slowest));

      return {
        kind: request?.kind ?? 'start',
        result,
        stoppedAt: result === 'ok' ? null : step,
        error,
        totalMs,
        stepsMs: steps,
        connectedMs: { ...connectedMs },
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
  const { stepsMs, connectedMs } = summary;
  const numbers: Record<string, number | undefined> = {
    total_ms: summary.totalMs,
    session_ms: stepsMs.session,
    prepare_ms: stepsMs.prepare,
    connect_ms: stepsMs.connect,
    connect_user_ms: connectedMs.user,
    connect_prospect_ms: connectedMs.prospect,
    mic_ms: stepsMs.mic,
    mic_attempts: summary.micAttempts,
    system_audio_ms: stepsMs.system_audio,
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
