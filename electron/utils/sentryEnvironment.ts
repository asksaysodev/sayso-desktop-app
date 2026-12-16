// Sentry `environment` for the main process (renderer events inherit it). Kept free of
// Electron imports so test/sentryEnvironment.test.mts can import it directly.
//
// Packaged builds: the packaged package.json's `build_env` (build.staging.js sets 'staging'),
// else 'production'. Unpackaged runs (`npm run dev`, `dev:hestabit`) report 'development', so
// local sessions stop landing in production (SAYSO-APP-DV).
export function resolveSentryEnvironment(buildEnv: string | undefined, isPackaged: boolean): string {
  if (!isPackaged) return 'development';
  return buildEnv || 'production';
}
