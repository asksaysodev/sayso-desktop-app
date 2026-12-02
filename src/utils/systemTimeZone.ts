/**
 * The computer's IANA time zone (e.g. `America/Los_Angeles`), sent with POST /cue/session/new so the
 * server can turn appointments spoken in local time ("Thursday at 3") into UTC (SAYSO-713).
 *
 * Returns undefined when the runtime can't tell; the field is then left out and the server stores
 * no zone. Never throws: a session start must not depend on it.
 */
export function getSystemTimeZone(resolve: () => string | undefined = () => Intl.DateTimeFormat().resolvedOptions().timeZone): string | undefined {
    try {
        const zone = resolve();
        return typeof zone === 'string' && zone.length > 0 && zone.length <= 64 ? zone : undefined;
    } catch {
        return undefined;
    }
}
