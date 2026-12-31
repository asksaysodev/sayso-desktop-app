// SAYSO-568: remembers a GPU process crash across launches. When Chromium runs out of
// GPU fallbacks it kills the whole app before Sentry can send anything, so the crash is
// written synchronously to userData: the next launch of the same version starts in safe
// GPU mode and reports it. Nothing here throws: a marker problem must never break startup
// or the crash handler.
// No Electron import, so test/ can run this against a temp folder.
import fs from 'node:fs';
import path from 'node:path';

export const GPU_CRASH_MARKER = 'gpu-crash.json';

export interface GpuCrashMarker {
  reason: string;
  exitCode: number;
  at: string;
  appVersion: string;
  count: number; // crashes seen on appVersion
  reported: boolean; // Sentry delivery confirmed; the marker outlives the report
}

const markerPath = (userDataPath: string) => path.join(userDataPath, GPU_CRASH_MARKER);

// Null when missing, unreadable or malformed: all of them mean a normal startup.
export function readGpuCrashMarker(userDataPath: string): GpuCrashMarker | null {
  try {
    const m = JSON.parse(fs.readFileSync(markerPath(userDataPath), 'utf-8'));
    if (
      typeof m?.reason !== 'string' ||
      typeof m.exitCode !== 'number' ||
      typeof m.at !== 'string' ||
      typeof m.appVersion !== 'string' ||
      !Number.isInteger(m.count) ||
      m.count < 1
    ) return null;
    return {
      reason: m.reason,
      exitCode: m.exitCode,
      at: m.at,
      appVersion: m.appVersion,
      count: m.count,
      reported: m.reported === true,
    };
  } catch {
    return null;
  }
}

function writeMarker(userDataPath: string, marker: GpuCrashMarker): void {
  try {
    fs.writeFileSync(markerPath(userDataPath), JSON.stringify(marker));
  } catch (err) {
    console.warn('[GPU] Could not write the crash marker:', err);
  }
}

// isShuttingDown covers the app quitting and Windows ending the session: a GPU process
// killed on the way out must not put a healthy machine in safe mode.
export function shouldRecordGpuCrash(
  gone: { type: string; reason: string },
  context: { isWindows: boolean; isShuttingDown: boolean },
): boolean {
  return context.isWindows && !context.isShuttingDown && gone.type === 'GPU' && gone.reason !== 'clean-exit';
}

export function recordGpuCrash(
  userDataPath: string,
  crash: Pick<GpuCrashMarker, 'reason' | 'exitCode' | 'appVersion'>,
): void {
  const previous = readGpuCrashMarker(userDataPath);
  writeMarker(userDataPath, {
    reason: crash.reason,
    exitCode: crash.exitCode,
    at: new Date().toISOString(),
    appVersion: crash.appVersion,
    count: previous?.appVersion === crash.appVersion ? previous.count + 1 : 1,
    reported: false,
  });
}

// Scoped to the version that crashed: each release gets a clean try at the GPU.
export function isGpuSafeMode(marker: GpuCrashMarker | null, appVersion: string): boolean {
  return marker?.appVersion === appVersion;
}

// Only the primary instance reports. A marker from another version counts too: the app may
// have updated between the crash and this launch.
export function shouldReportGpuCrash(
  marker: GpuCrashMarker | null,
  isPrimaryInstance: boolean,
): marker is GpuCrashMarker {
  return isPrimaryInstance && marker !== null && !marker.reported;
}

// Delivery is confirmed some time after launch, so a newer crash may have replaced the
// marker by then. That one is still unreported and is left alone.
export function markGpuCrashReported(userDataPath: string, marker: GpuCrashMarker): void {
  const current = readGpuCrashMarker(userDataPath);
  if (current?.at !== marker.at || current.count !== marker.count) return;
  writeMarker(userDataPath, { ...marker, reported: true });
}
