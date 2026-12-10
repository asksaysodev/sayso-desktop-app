// SAYSO-734: Launch at Login is on by default for new installs, on both platforms.
// The default is decided once per install and recorded in a flag file, so a user who
// turns it off (in Settings > General, Login Items or Task Manager) stays off across
// relaunches and updates. Existing installs are recorded as decided without being
// changed. No Electron import, so test/ can run this against a temp folder.
import fs from 'node:fs';
import path from 'node:path';

export const LAUNCH_AT_LOGIN_DEFAULT_FLAG = 'launch-at-login-default-applied';

// Files an earlier run of the app leaves in userData. Electron's own folders (Cache,
// GPUCache, Preferences…) are deliberately absent: Electron writes them before
// whenReady, so they would make a true first install look like an existing one.
// debug-startup.log is written by setupLogging() on every launch on both platforms,
// which is why the check must run before setupLogging().
const PRIOR_INSTALL_MARKERS = ['debug-startup.log', 'auth.json', 'logs'];

export type LaunchAtLoginDefaultDecision = 'already-decided' | 'existing-install' | 'apply';

export function decideLaunchAtLoginDefault(
  userDataPath: string,
  exists: (p: string) => boolean = fs.existsSync,
): LaunchAtLoginDefaultDecision {
  if (exists(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_FLAG))) return 'already-decided';
  if (PRIOR_INSTALL_MARKERS.some(name => exists(path.join(userDataPath, name)))) return 'existing-install';
  return 'apply';
}

// Throws on write failure. Callers can ignore that: on the next launch
// debug-startup.log exists, so the install reads as existing and is never re-applied.
export function markLaunchAtLoginDefaultDecided(userDataPath: string): void {
  fs.writeFileSync(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_FLAG), new Date().toISOString());
}
