// Whether a Cue session runs echo cancellation (SAYSO-739). No Electron imports, so it is
// unit-testable.
//
// Two switches, and both must be on:
// - the build's: `echo_cancellation_on` in the packaged package.json (electron-builder
//   extraMetadata). The ECHO_CANCELLATION_ON env var (1 / 0) replaces it, which is how a dev run
//   (`npm run dev`, no extraMetadata) turns it on.
// - the user's: Settings > Audio "Echo cancellation" (`coach_settings.echo_cancellation_enabled`,
//   on by default). A user on a weak PC turns it off when it makes their calls choppy (SAYSO-737).
export function isBuildEchoCancellationOn(env: string | undefined, packagedFlag: unknown): boolean {
  if (env === '1') return true;
  if (env === '0') return false;
  return packagedFlag === true;
}

export function shouldRunEchoCancellation(buildOn: boolean, userEnabled: unknown): boolean {
  // Anything but an explicit false is the default, on.
  return buildOn && userEnabled !== false;
}
