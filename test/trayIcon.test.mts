// Run: npm test
// Lives outside electron/ so tsconfig.electron.json never compiles it into the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  EMBEDDED_TRAY_ICONS,
  createOncePerKey,
  resolveTrayIcon,
  trayIconFileName,
} from '../electron/utils/trayIcon.ts';

const ASSETS_DIR = path.join(import.meta.dirname, '..', 'public', 'assets');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BOOLS = [false, true];

test('every tray glyph name has an embedded copy identical to the PNG on disk', () => {
  for (const isStaging of BOOLS) {
    for (const isWindows of BOOLS) {
      for (const useWhiteGlyph of BOOLS) {
        const name = trayIconFileName(isStaging, isWindows, useWhiteGlyph);
        const base64 = EMBEDDED_TRAY_ICONS[name];
        assert.ok(base64, `no embedded copy of ${name}`);
        const embedded = Buffer.from(base64, 'base64');
        assert.ok(embedded.subarray(0, 8).equals(PNG_SIGNATURE), `${name} is not a PNG`);
        assert.ok(embedded.equals(fs.readFileSync(path.join(ASSETS_DIR, name))), `${name} drifted from public/assets`);
      }
    }
  }
});

test('macOS always gets the template glyph, Windows the white one when asked', () => {
  assert.equal(trayIconFileName(false, false, true), 'tray-icon44Template.png');
  assert.equal(trayIconFileName(true, false, true), 'staging-tray-icon44Template.png');
  assert.equal(trayIconFileName(false, true, true), 'tray-icon44-white.png');
  assert.equal(trayIconFileName(false, true, false), 'tray-icon44Template.png');
});

function loaders(disk: string | null, embedded: string | null) {
  const calls = { embedded: 0, fallback: 0 };
  return {
    calls,
    loadDisk: () => disk,
    loadEmbedded: () => { calls.embedded += 1; return embedded; },
    onFallback: () => { calls.fallback += 1; },
  };
}

test('disk glyph loads: embedded copy is never touched', () => {
  const l = loaders('disk', 'embedded');
  assert.deepEqual(resolveTrayIcon(l), { icon: 'disk', source: 'disk' });
  assert.equal(l.calls.embedded, 0);
  assert.equal(l.calls.fallback, 0);
});

test('disk glyph empty: embedded copy is used and the fallback reported', () => {
  const l = loaders(null, 'embedded');
  assert.deepEqual(resolveTrayIcon(l), { icon: 'embedded', source: 'embedded' });
  assert.equal(l.calls.fallback, 1);
});

test('disk and embedded both empty: no icon, no fallback report', () => {
  const l = loaders(null, null);
  assert.equal(resolveTrayIcon(l), null);
  assert.equal(l.calls.fallback, 0);
});

test('fallback warning reports once per glyph file', () => {
  const once = createOncePerKey();
  const reported: string[] = [];
  for (const name of ['white.png', 'white.png', 'template.png', 'white.png', 'template.png']) {
    resolveTrayIcon({
      loadDisk: () => null,
      loadEmbedded: () => 'embedded',
      onFallback: () => { if (once(name)) reported.push(name); },
    });
  }
  assert.deepEqual(reported, ['white.png', 'template.png']);
});
