// What is allowed to leave this machine inside the app (SAYSO-777).
//
// main.ts reads electron/.env* at runtime, so those files are packed into app.asar, and anyone
// who downloads the app can open it. Only the variables below are written there. Everything else
// in a local .env (GH_TOKEN, SENTRY_AUTH_TOKEN, ...) stays here.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

// Every env var the packaged main process reads. Add a name here when main.ts starts reading a
// new one, and only if it is fine for it to be public.
const SHIPPED_VARS = ['VITE_BACKEND_BASE_URL', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY'];

const SHIPPED_ENV_FILES = ['.env', '.env.production', '.env.staging'];

// Formats of the tokens that have leaked or could: GitHub (classic, fine-grained) and Sentry.
const TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_[A-Za-z0-9_]{50}|\bsntry[su]_[A-Za-z0-9+/=_-]{40}/;

// A legacy Supabase API key (anon or service_role): a JWT whose payload starts with {"iss":"supabase",
// Supabase retires them, and an app that ships one can't sign in after the cutover (SAYSO-815).
const LEGACY_SUPABASE_KEY_PATTERN = /\beyJ[A-Za-z0-9_-]+\.eyJpc3MiOiJzdXBhYmFzZSIs/;
const PUBLISHABLE_KEY_PREFIX = 'sb_publishable_';

/** Rewrites the file with only the SHIPPED_VARS. Comments go too: a commented-out token is still a token. */
function filterShippedEnv(content) {
  const vars = dotenv.parse(content);
  const kept = SHIPPED_VARS.filter((name) => name in vars);
  return {
    content: kept.map((name) => `${name}='${vars[name]}'\n`).join(''),
    dropped: Object.keys(vars).filter((name) => !SHIPPED_VARS.includes(name)),
  };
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

/** Problems that must stop an app from shipping, given its Resources folder. Never includes a value. */
function findLeaks(resourcesDir) {
  const asar = require('@electron/asar');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const leaks = [];

  for (const entry of asar.listPackage(asarPath)) {
    const file = entry.replace(/^[\\/]/, '');
    const name = path.basename(file);
    if (name === '.sentryclirc') leaks.push(`${file} is packaged`);
    if (!name.startsWith('.env') || /(^|[\\/])node_modules[\\/]/.test(file)) continue;
    if (asar.statFile(asarPath, file).files) continue; // a folder
    const content = asar.extractFile(asarPath, file).toString('utf8');
    const filtered = filterShippedEnv(content);
    if (filtered.dropped.length) leaks.push(`${file} contains ${filtered.dropped.join(', ')}`);
    else if (filtered.content !== content) leaks.push(`${file} was not written by shipped-env.js`);
    const key = dotenv.parse(content).VITE_SUPABASE_PUBLISHABLE_KEY;
    if (key !== undefined && !key.startsWith(PUBLISHABLE_KEY_PREFIX)) {
      leaks.push(`${file}: VITE_SUPABASE_PUBLISHABLE_KEY is not an ${PUBLISHABLE_KEY_PREFIX} key`);
    }
  }

  // asar is uncompressed, so this also reads every file packed in it, bundled JS included.
  // app.asar.unpacked and extraResources sit next to it.
  for (const entry of fs.readdirSync(resourcesDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const content = fs.readFileSync(file, 'latin1');
    if (TOKEN_PATTERN.test(content)) {
      leaks.push(`a GitHub or Sentry token is inside ${path.relative(resourcesDir, file)}`);
    }
    if (LEGACY_SUPABASE_KEY_PATTERN.test(content)) {
      leaks.push(`a legacy Supabase key is inside ${path.relative(resourcesDir, file)}`);
    }
  }
  return leaks;
}

/**
 * SHIPPED_VARS that no packaged env file sets to a non-empty value (SAYSO-815). Files are taken
 * together: a Mac build packs .env, .env.production and .env.staging, CI packs one. Never includes a value.
 */
function findMissingVars(resourcesDir) {
  const asar = require('@electron/asar');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const set = new Set();

  for (const entry of asar.listPackage(asarPath)) {
    const file = entry.replace(/^[\\/]/, '');
    if (!path.basename(file).startsWith('.env') || /(^|[\\/])node_modules[\\/]/.test(file)) continue;
    if (asar.statFile(asarPath, file).files) continue; // a folder
    const vars = dotenv.parse(asar.extractFile(asarPath, file).toString('utf8'));
    for (const name of SHIPPED_VARS) if (vars[name]) set.add(name);
  }

  const missing = SHIPPED_VARS.filter((name) => !set.has(name));
  return missing.length ? [`no packaged env file sets ${missing.join(', ')}`] : [];
}

function throwOnLeaks(resourcesDir, label) {
  const leaks = [...findLeaks(resourcesDir), ...findMissingVars(resourcesDir)];
  if (leaks.length) {
    throw new Error(`Refusing to ship credentials in ${label} (SAYSO-777, SAYSO-815):\n  - ${leaks.join('\n  - ')}`);
  }
  console.log(`✅ No credentials in ${label}`);
}

/** afterPack: stops the build, on every platform, before anything is signed or uploaded. */
function assertNoLeaks({ appOutDir, packager, electronPlatformName }) {
  const resourcesDir = electronPlatformName === 'darwin'
    ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  throwOnLeaks(resourcesDir, path.basename(appOutDir));
}

/** For scripts that upload a Mac zip built earlier, maybe before the afterPack check existed. */
function assertZipHasNoLeaks(zipPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sayso-zip-check-'));
  try {
    execFileSync('unzip', ['-q', zipPath, '*.app/Contents/Resources/*', '-d', dir]);
    const app = fs.readdirSync(dir).find((name) => name.endsWith('.app'));
    throwOnLeaks(path.join(dir, app, 'Contents', 'Resources'), path.basename(zipPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { SHIPPED_VARS, filterShippedEnv, writeShippedEnvFiles, findLeaks, findMissingVars, assertNoLeaks, assertZipHasNoLeaks };

// node scripts/shipped-env.js <app.zip>...
if (require.main === module) {
  try {
    process.argv.slice(2).forEach(assertZipHasNoLeaks);
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}
