/**
 * The launch version report (SAYSO-711). Sent when the running version differs from the
 * account's stored `desktop_app_latest_version`, or the machine from its stored
 * `desktop_app_hardware` (SAYSO-740). No Electron imports, so it is unit-testable;
 * main.ts passes in axios.put and the values.
 */

import type { DesktopHardware } from './desktopHardware';

type HttpError = { response?: { status?: number } };
type Put = (url: string, body: unknown, config: { headers: Record<string, string>; timeout: number }) => Promise<unknown>;

function statusOf(err: unknown): number | undefined {
  return (err as HttpError | null)?.response?.status;
}

export async function sendAppVersionReport(
  put: Put,
  baseUrl: string,
  accessToken: string,
  version: string,
  os: string,
  hardware?: DesktopHardware,
): Promise<void> {
  const config = { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 5000 };
  try {
    // Dedicated endpoint; the server stamps desktop_app_updated_at. `hardware` (SAYSO-740) is
    // ignored by servers before it, so either can ship first.
    await put(`${baseUrl}/accounts/me/desktop-app`, hardware ? { version, os, hardware } : { version, os }, config);
  } catch (err) {
    // A server without the endpoint yet (404): use the pre-711 path, so this build and the
    // server can ship in either order. Remove once every server environment has the endpoint.
    if (statusOf(err) !== 404) throw err;
    await put(
      `${baseUrl}/accounts/update-account`,
      { updateData: { desktop_app_latest_version: version, desktop_app_os: os } },
      config,
    );
  }
}

/**
 * Best-effort telemetry: a 4xx is the server refusing this report (it reports that to Sentry
 * on its side), and the app retries on the next launch, so only other failures are reported.
 */
export function isRefusedReport(err: unknown): boolean {
  const status = statusOf(err);
  return status !== undefined && status >= 400 && status < 500;
}
