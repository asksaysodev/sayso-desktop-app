// What the coach window knows about a Cue start that main doesn't (SAYSO-789): sent with
// `start-cue`, or with `cue-start-failed` when the start never reached main. Date.now() values;
// both processes share the machine's clock.
export interface CueStartRequestTiming {
  kind: 'start' | 'reset';
  /** When the user pressed Start. For a reset, when the previous session had finished stopping. */
  pressedAtMs: number;
  /** When the server answered with the new session. Missing while it hasn't. */
  sessionCreatedAtMs?: number;
}

/** A start that failed before `start-cue`: creating the session, or getting the token after it. */
export interface CueStartFailedReport {
  timing: CueStartRequestTiming;
  sessionId?: string;
  /** Status or code only, never a message or a token. */
  error: string;
}
