import type { CoachOpener } from '../shared/cueLaunchSource';

// What the web app's launch link and a finished splash should open (SAYSO-802).
// Decisions only, no Electron imports, so test/coachLaunch.test.mts can cover them.

export type CoachLaunchAction = 'defer' | 'splash-first' | 'open-coach';

interface CoachLaunchState {
  /** Boot has restored the session (or failed to) and routed the first window. */
  bootDone: boolean;
  /** authManager.hasSession(), not isAuthenticated: that one is false on an offline start. */
  hasSession: boolean;
  /** The splash is open and still owes something: permissions, or an earlier launch link. */
  splashUnfinished: boolean;
}

/** What to do with a `sayso://launch-coach` link. */
export function resolveCoachLaunch({ bootDone, hasSession, splashUnfinished }: CoachLaunchState): CoachLaunchAction {
  // Until boot is done, "no session" may only mean "not restored yet".
  if (!bootDone) return 'defer';
  // Login and permissions come first; the coach opens when the splash is done.
  if (!hasSession || splashUnfinished) return 'splash-first';
  return 'open-coach';
}

interface AfterSplashState {
  openOnboarding: boolean;
  launchPending: boolean;
  /** The permissions screen's "Launch Coach" button. */
  launchCoachPressed: boolean;
}

/** What opens once the splash is done: the tour, the coach (with its opener) or nothing. */
export function resolveAfterSplash({ openOnboarding, launchPending, launchCoachPressed }: AfterSplashState): 'onboarding' | CoachOpener | null {
  // The tour leads to the coach itself; both at once would overlap.
  if (openOnboarding) return 'onboarding';
  if (launchPending) return 'web_app';
  if (launchCoachPressed) return 'other';
  return null;
}
