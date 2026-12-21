// Run: npm test
// SAYSO-777: GH_TOKEN and SENTRY_AUTH_TOKEN shipped inside the Mac app's app.asar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import asar from '@electron/asar';
import shippedEnv from '../scripts/shipped-env.js';

const { SHIPPED_VARS, filterShippedEnv, writeShippedEnvFiles, findLeaks, findMissingVars, assertNoLeaks } = shippedEnv;

const ROOT = path.join(import.meta.dirname, '..');
// Built at runtime so no token-shaped string sits in the repo.
const FAKE_GH_TOKEN = `ghp_${'a1'.repeat(18)}`;
const FAKE_SENTRY_TOKEN = `sntryu_${'b2'.repeat(32)}`;
const PUBLIC_ENV = "VITE_BACKEND_BASE_URL='https://api.test'\nVITE_SUPABASE_URL='https://db.test'\nVITE_SUPABASE_PUBLISHABLE_KEY='sb_publishable_test'\n";
// SAYSO-815: a legacy Supabase anon key, shaped like the real ones (header + {"iss":"supabase",...}).
const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const LEGACY_ANON_KEY = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ iss: 'supabase', ref: 'test', role: 'anon' })}.signature`;

const inTempDir = async (run: (dir: string) => void | Promise<void>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-env-'));
  try {
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Packs `files` into an app.asar, puts `beside` next to it, and returns what the build guard finds. */
const leaksIn = async (files: Record<string, string>, beside: Record<string, string> = {}) => {
  let leaks: string[] = [];
  await inTempDir(async (dir) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, 'app', name)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'app', name), content);
    }
    const resources = path.join(dir, 'Resources');
    await asar.createPackageWithOptions(path.join(dir, 'app'), path.join(resources, 'app.asar'), { dot: true });
    for (const [name, content] of Object.entries(beside)) {
      fs.mkdirSync(path.dirname(path.join(resources, name)), { recursive: true });
      fs.writeFileSync(path.join(resources, name), content);
    }
    leaks = findLeaks(resources);
  });
  return leaks;
};

/** Packs `files` into <dir>/resources/app.asar and runs `run` with that layout's dir. */
const withPackage = async (files: Record<string, string>, run: (dir: string, resources: string) => void) =>
  inTempDir(async (dir) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, 'app', name)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'app', name), content);
    }
    const resources = path.join(dir, 'out', 'resources');
    await asar.createPackageWithOptions(path.join(dir, 'app'), path.join(resources, 'app.asar'), { dot: true });
    run(path.join(dir, 'out'), resources);
  });

test('only the allowlisted variables survive, comments included', () => {
  const { content, dropped } = filterShippedEnv(
    `${PUBLIC_ENV}GH_TOKEN=${FAKE_GH_TOKEN}\nexport SENTRY_AUTH_TOKEN=${FAKE_SENTRY_TOKEN}\n# GH_TOKEN=${FAKE_GH_TOKEN}\nVITE_ZOOM_SDK_SECRET=x\n`,
  );
  assert.equal(content, PUBLIC_ENV);
  assert.deepEqual(dropped, ['GH_TOKEN', 'SENTRY_AUTH_TOKEN', 'VITE_ZOOM_SDK_SECRET']);
});

test('a secret in a comment after an allowed value is dropped', () => {
  assert.equal(filterShippedEnv('VITE_SUPABASE_URL=https://db.test # SOME_SECRET=abc').content, "VITE_SUPABASE_URL='https://db.test'\n");
});

test('the build writes filtered env files into electron/', () =>
  inTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'electron'));
    fs.writeFileSync(path.join(dir, '.env.production'), `${PUBLIC_ENV}GH_TOKEN=${FAKE_GH_TOKEN}\n`);
    writeShippedEnvFiles(dir);
    assert.equal(fs.readFileSync(path.join(dir, 'electron', '.env.production'), 'utf8'), PUBLIC_ENV);
  }));

test('the build guard accepts a clean package', async () => {
  assert.deepEqual(await leaksIn({ 'electron/.env.production': PUBLIC_ENV, 'electron/main.js': 'process.env.GH_TOKEN' }), []);
});

test('the build guard names the variable, not the value', async () => {
  const leaks = await leaksIn({ '.env': `${PUBLIC_ENV}GH_TOKEN=${FAKE_GH_TOKEN}\n` });
  assert.equal(leaks.length, 2);
  assert.match(leaks[0], /^\.env contains GH_TOKEN$/);
  assert.ok(!leaks.join().includes(FAKE_GH_TOKEN));
});

test('the build guard finds a token baked into any other file', async () => {
  assert.equal((await leaksIn({ 'dist/assets/index.js': `const t="${FAKE_SENTRY_TOKEN}"` })).length, 1);
});

test('the build guard finds a token outside app.asar', async () => {
  const leaks = await leaksIn({ 'main.js': '' }, { 'app.asar.unpacked/electron/native-audio/debug.js': FAKE_GH_TOKEN });
  assert.deepEqual(leaks, [`a GitHub or Sentry token is inside ${path.join('app.asar.unpacked', 'electron', 'native-audio', 'debug.js')}`]);
});

test('the build guard rejects a .sentryclirc and a hand-copied env file', async () => {
  assert.deepEqual(await leaksIn({ '.sentryclirc': 'token=x' }), ['.sentryclirc is packaged']);
  assert.deepEqual(await leaksIn({ '.env': '# SOME_SECRET=abc' }), ['.env was not written by shipped-env.js']);
});

// SAYSO-815: Supabase retires the legacy keys, and an app that ships one can't sign in after the cutover.
test('the legacy anon key variable is no longer shipped', async () => {
  const legacy = `VITE_SUPABASE_ANON_KEY='${LEGACY_ANON_KEY}'\n`;
  assert.deepEqual(filterShippedEnv(`${PUBLIC_ENV}${legacy}`), { content: PUBLIC_ENV, dropped: ['VITE_SUPABASE_ANON_KEY'] });
  const leaks = await leaksIn({ 'electron/.env.production': `${PUBLIC_ENV}${legacy}` });
  assert.ok(leaks.includes('electron/.env.production contains VITE_SUPABASE_ANON_KEY'), leaks.join('\n'));
});

test('the build guard rejects a publishable key that is not an sb_publishable_ key', async () => {
  const leaks = await leaksIn({
    'electron/.env.production': "VITE_SUPABASE_PUBLISHABLE_KEY='sb_secret_abc'\n",
  });
  assert.deepEqual(leaks, ['electron/.env.production: VITE_SUPABASE_PUBLISHABLE_KEY is not an sb_publishable_ key']);
});

test('the build guard finds a legacy Supabase key anywhere in the package', async () => {
  assert.deepEqual(await leaksIn({ 'dist/assets/index.js': `const k="${LEGACY_ANON_KEY}"` }), ['a legacy Supabase key is inside app.asar']);
  assert.deepEqual(
    await leaksIn({ 'main.js': '' }, { 'app.asar.unpacked/debug.js': LEGACY_ANON_KEY }),
    [`a legacy Supabase key is inside ${path.join('app.asar.unpacked', 'debug.js')}`],
  );
});

// SAYSO-815: a CI secret that was not updated must not ship an app that can't sign in.
test('the build guard reports a shipped variable no packaged env file sets', () =>
  withPackage(
    { 'electron/.env.production': "VITE_BACKEND_BASE_URL='https://api.test'\nVITE_SUPABASE_URL='https://db.test'\n" },
    (_dir, resources) => assert.deepEqual(findMissingVars(resources), ['no packaged env file sets VITE_SUPABASE_PUBLISHABLE_KEY']),
  ));

test('variables split across packaged env files count as set', () =>
  withPackage(
    {
      'electron/.env': "VITE_SUPABASE_URL='https://db.test'\nVITE_SUPABASE_PUBLISHABLE_KEY='sb_publishable_test'\n",
      'electron/.env.staging': "VITE_BACKEND_BASE_URL='https://api.test'\n",
    },
    (_dir, resources) => assert.deepEqual(findMissingVars(resources), []),
  ));

test('an empty value counts as missing', () =>
  withPackage(
    { 'electron/.env': "VITE_BACKEND_BASE_URL='https://api.test'\nVITE_SUPABASE_URL='https://db.test'\nVITE_SUPABASE_PUBLISHABLE_KEY=''\n" },
    (_dir, resources) => assert.deepEqual(findMissingVars(resources), ['no packaged env file sets VITE_SUPABASE_PUBLISHABLE_KEY']),
  ));

test('a package with no env files lists every variable, joined', () =>
  withPackage({ 'main.js': '' }, (_dir, resources) =>
    assert.deepEqual(findMissingVars(resources), [`no packaged env file sets ${SHIPPED_VARS.join(', ')}`])));

test('afterPack throws on a missing variable, naming it and no value', () =>
  withPackage(
    { 'electron/.env': "VITE_BACKEND_BASE_URL='https://api.test'\nVITE_SUPABASE_URL='https://db.test'\nVITE_SUPABASE_ANON_KEY='old-secret-value'\n" },
    (dir) => {
      const fake = { appOutDir: dir, packager: { appInfo: { productFilename: 'Sayso' } }, electronPlatformName: 'win32' };
      assert.throws(
        () => assertNoLeaks(fake),
        (error: Error) =>
          error.message.includes('no packaged env file sets VITE_SUPABASE_PUBLISHABLE_KEY') &&
          error.message.includes('VITE_SUPABASE_ANON_KEY') &&
          !error.message.includes('old-secret-value'),
      );
    },
  ));

// A variable main.ts reads but the allowlist lacks would be missing only in packaged builds.
test('every VITE_ variable the main process reads is shipped', () => {
  const read = new Set<string>();
  for (const file of fs.readdirSync(path.join(ROOT, 'electron'), { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file.includes('node_modules')) continue;
    for (const [, name] of fs.readFileSync(path.join(ROOT, 'electron', file), 'utf8').matchAll(/process\.env\.(VITE_\w+)/g)) read.add(name);
  }
  assert.deepEqual([...read].sort(), [...SHIPPED_VARS].sort());
});
