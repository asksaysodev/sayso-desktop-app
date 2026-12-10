// SAYSO-734: Launch at Login is on by default for new installs, on both platforms.
// The default is decided once per install and recorded in a flag file, so a user who
// turns it off (in Settings > General, Login Items or Task Manager) stays off across
// relaunches and updates. Existing installs are recorded as decided without being
// changed. No Electron import, so test/ can run this against a temp folder.
import fs from 'node:fs';
import path from 'node:path';

export const LAUNCH_AT_LOGIN_DEFAULT_FLAG = 'launch-at-login-default-applied';

// Holds the number of registration attempts that threw. Written before each attempt
// and removed once the default is settled. It keeps a failed attempt retryable:
// without it, the debug-startup.log that setupLogging() writes right after would make
// the next launch read as an existing install and the default would never be applied.
export const LAUNCH_AT_LOGIN_DEFAULT_PENDING = 'launch-at-login-default-pending';

// A registration that keeps throwing is given up on after this many launches, so the
// app never re-registers on every launch forever.
export const MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS = 3;

// Files an earlier run of the app leaves in userData. Electron's own folders (Cache,
// GPUCache, Preferences…) are deliberately absent: Electron writes them before
// whenReady, so they would make a true first install look like an existing one.
// debug-startup.log is written by setupLogging() on every launch on both platforms,
// which is why the check must run before setupLogging().
const PRIOR_INSTALL_MARKERS = ['debug-startup.log', 'auth.json', 'logs'];

export type LaunchAtLoginDefaultDecision = 'already-decided' | 'existing-install' | 'retries-exhausted' | 'apply';

// Attempts recorded in the pending file, or null when there is none. An unreadable
// count counts as the limit, so a corrupt file can never cause unbounded retries.
function pendingAttempts(userDataPath: string): number | null {
  const file = path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_PENDING);
  if (!fs.existsSync(file)) return null;
  try {
    const n = Number(fs.readFileSync(file, 'utf-8').trim());
    return Number.isInteger(n) && n > 0 ? n : MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS;
  } catch {
    return MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS;
  }
}

export function decideLaunchAtLoginDefault(userDataPath: string): LaunchAtLoginDefaultDecision {
  if (fs.existsSync(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_FLAG))) return 'already-decided';
  const attempts = pendingAttempts(userDataPath);
  if (attempts !== null) return attempts >= MAX_LAUNCH_AT_LOGIN_DEFAULT_ATTEMPTS ? 'retries-exhausted' : 'apply';
  if (PRIOR_INSTALL_MARKERS.some(name => fs.existsSync(path.join(userDataPath, name)))) return 'existing-install';
  return 'apply';
}

// Counts one more attempt. Throws on write failure.
export function markLaunchAtLoginDefaultPending(userDataPath: string): void {
  const next = (pendingAttempts(userDataPath) ?? 0) + 1;
  fs.writeFileSync(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_PENDING), String(next));
}

// Records the default as settled (applied, skipped, given up on, or replaced by the
// user's own choice). The pending file is cleared even if the flag write throws: with
// neither file present, the next launch reads as an existing install (debug-startup.log)
// and settles without registering again. Throws if the flag write fails.
export function markLaunchAtLoginDefaultDecided(userDataPath: string): void {
  try {
    fs.writeFileSync(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_FLAG), new Date().toISOString());
  } finally {
    fs.rmSync(path.join(userDataPath, LAUNCH_AT_LOGIN_DEFAULT_PENDING), { force: true });
  }
}
