// What is allowed to leave this machine inside the app (SAYSO-777).
//
// main.ts reads electron/.env* at runtime, so those files are packed into app.asar, and anyone
// who downloads the app can open it. Only the variables below are written there. Everything else
// in a local .env (GH_TOKEN, SENTRY_AUTH_TOKEN, ...) stays here.

const fs = require('fs');
const path = require('path');

// Every env var the packaged main process reads. Add a name here when main.ts starts reading a
// new one, and only if it is fine for it to be public.
const SHIPPED_VARS = ['VITE_BACKEND_BASE_URL', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'];

const SHIPPED_ENV_FILES = ['.env', '.env.production', '.env.staging'];

// Formats of the tokens that have leaked or could: GitHub (classic, fine-grained) and Sentry.
const TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_[A-Za-z0-9_]{50}|\bsntry[su]_[A-Za-z0-9+/=_-]{40}/;

const variableName = (line) => line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];

/** Keeps only the SHIPPED_VARS lines. Comments go too: a commented-out token is still a token. */
function filterShippedEnv(content) {
  const kept = [];
  const dropped = [];
  for (const line of content.split(/\r?\n/)) {
    const name = variableName(line);
    if (!name) continue;
    if (SHIPPED_VARS.includes(name)) kept.push(line);
    else dropped.push(name);
  }
  return { content: kept.length ? `${kept.join('\n')}\n` : '', dropped };
}

/** Writes the filtered copy of each root .env file into electron/. */
function writeShippedEnvFiles(rootDir) {
  for (const file of SHIPPED_ENV_FILES) {
    const source = path.join(rootDir, file);
    if (!fs.existsSync(source)) {
      console.log(`⚠️  ${file} not found, skipping...`);
      continue;
    }
    const { content, dropped } = filterShippedEnv(fs.readFileSync(source, 'utf8'));
    fs.writeFileSync(path.join(rootDir, 'electron', file), content);
    console.log(`📁 Wrote electron/${file}${dropped.length ? ` (left out: ${dropped.join(', ')})` : ''}`);
  }
}

/** Problems that must stop a packaged app.asar from shipping. Never includes a value. */
function findLeaks(asarPath) {
  const asar = require('@electron/asar');
  const leaks = [];

  for (const entry of asar.listPackage(asarPath)) {
    const file = entry.replace(/^[\\/]/, '');
    if (!/^\.env/.test(path.basename(file)) || /(^|[\\/])node_modules[\\/]/.test(file)) continue;
    if (asar.statFile(asarPath, file).files) continue; // a folder
    const { dropped } = filterShippedEnv(asar.extractFile(asarPath, file).toString('utf8'));
    if (dropped.length) leaks.push(`${file} contains ${dropped.join(', ')}`);
  }

  // asar is uncompressed, so this covers every packed file, bundled JS included.
  if (TOKEN_PATTERN.test(fs.readFileSync(asarPath, 'latin1'))) {
    leaks.push('a GitHub or Sentry token is somewhere in the package');
  }
  return leaks;
}

/** afterPack: stops the build, on every platform, before anything is signed or uploaded. */
function assertNoLeaks({ appOutDir, packager, electronPlatformName }) {
  const resources = electronPlatformName === 'darwin'
    ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  const leaks = findLeaks(path.join(resources, 'app.asar'));
  if (leaks.length) {
    throw new Error(`[AFTER_PACK] Refusing to ship credentials (SAYSO-777):\n  - ${leaks.join('\n  - ')}`);
  }
  console.log('[AFTER_PACK] No credentials in app.asar');
}

module.exports = { SHIPPED_VARS, filterShippedEnv, writeShippedEnvFiles, findLeaks, assertNoLeaks };
