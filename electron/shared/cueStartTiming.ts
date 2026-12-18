// What the coach window knows about a Cue start that main doesn't (SAYSO-789). Date.now() values;
// both processes share the machine's clock.

/** Sent with `record-cue`, as the user presses Start. */
export interface CueStartRequestTiming {
  /** Made by the coach window. Ties the later messages to this start, which has no session yet. */
  startId: string;
  kind: 'start' | 'reset';
  /** When the user pressed Start. For a reset, when the previous session had stopped recording. */
  pressedAtMs: number;
}

/** Sent with `start-cue`, once the server has created the session. */
export interface CueConnectRequest {
  startId: string;
  sessionId: string;
  token: string;
  sessionCreatedAtMs: number;
}

/** Sent with `cue-start-failed`: the start ended before `start-cue` (no session, or no token). */
export interface CueStartFailedReport {
  startId: string;
  /** A short code, never the raw message (see cueStartErrorCode). */
  error: string;
}
