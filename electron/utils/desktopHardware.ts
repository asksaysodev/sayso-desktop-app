/**
 * The machine's hardware, sent with the launch version report (SAYSO-740) so support can spot a
 * weak PC (SAYSO-737: a 2-core Intel N50 with 4 GB RAM made echo cancellation choke).
 * No Electron imports, so it is unit-testable; main.ts passes in the raw values.
 *
 * Normalized exactly like the server's utils/desktopHardwareReport.js, so what we compare with
 * the account's stored values is what the server would store: an unchanged machine never
 * re-reports.
 */

export type DesktopArch = 'x64' | 'arm64' | 'x64-on-arm64';

export interface DesktopHardware {
  cpu: string | null;
  cpuCores: number | null;
  ramGb: number | null;
  arch: DesktopArch | null;
}

export interface RawHardware {
  cpuModels: string[];             // os.cpus().map(c => c.model)
  totalMemBytes: number;           // os.totalmem()
  processArch: string;             // process.arch
  runningUnderArm64Translation: boolean; // app.runningUnderARM64Translation
}

const CPU_MAX = 128;

function normalizeCpu(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cpu = raw.replace(/\s+/g, ' ').replace(/[^\x20-\x7E]/g, '').replace(/ {2,}/g, ' ').trim().slice(0, CPU_MAX).trim();
  return cpu || null;
}

function toArch(processArch: string, translated: boolean): DesktopArch | null {
  if (processArch === 'arm64') return 'arm64';
  if (processArch === 'x64') return translated ? 'x64-on-arm64' : 'x64';
  return null;
}

export function collectDesktopHardware(raw: RawHardware): DesktopHardware {
  const cores = raw.cpuModels.length;
  const ramGb = raw.totalMemBytes / 1024 ** 3;
  return {
    cpu: normalizeCpu(raw.cpuModels[0]),
    cpuCores: cores >= 1 && cores <= 1024 ? cores : null,
    ramGb: Number.isFinite(ramGb) && ramGb >= 0.5 && ramGb <= 4096 ? Math.round(ramGb * 10) / 10 : null,
    arch: toArch(raw.processArch, raw.runningUnderArm64Translation),
  };
}

/** True when the account's stored hardware (GET /accounts/:email `desktop_app_hardware`) matches. */
export function isSameHardware(current: DesktopHardware, stored: unknown): boolean {
  if (!stored || typeof stored !== 'object') return false;
  const s = stored as Partial<Record<keyof DesktopHardware, unknown>>;
  return s.cpu === current.cpu
    && s.cpuCores === current.cpuCores
    && s.ramGb === current.ramGb
    && s.arch === current.arch;
}
