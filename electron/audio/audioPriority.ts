// Whether a Cue session raises its audio threads' priority (SAYSO-737). No Electron imports, so it
// is unit-testable.
//
// We don't know yet whether it reduces lost audio, so half of the sessions run with it, picked by
// session id: the same PC gets calls both ways, and each call's audio stats say which one it was.
// AUDIO_PRIORITY_ON (1 / 0) replaces the split in a dev run.
export function shouldRaiseAudioPriority(env: string | undefined, sessionId: string): boolean {
  if (env === '1') return true;
  if (env === '0') return false;
  return parseInt(sessionId.slice(-1), 16) % 2 === 0;
}
