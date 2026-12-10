// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectDesktopHardware, isSameHardware } from '../electron/utils/desktopHardware.ts';

const GB = 1024 ** 3;

test('the SAYSO-737 Windows PC: 2-core Intel N50 with 4 GB', () => {
  assert.deepEqual(
    collectDesktopHardware({ cpuModels: ['Intel(R) N50', 'Intel(R) N50'], totalMemBytes: 3.8 * GB, processArch: 'x64', runningUnderArm64Translation: false }),
    { cpu: 'Intel(R) N50', cpuCores: 2, ramGb: 3.8, arch: 'x64' },
  );
});

test('arch: arm64, x64, and x64 emulated on Windows ARM', () => {
  const base = { cpuModels: ['Apple M2'], totalMemBytes: 16 * GB };
  assert.equal(collectDesktopHardware({ ...base, processArch: 'arm64', runningUnderArm64Translation: false }).arch, 'arm64');
  assert.equal(collectDesktopHardware({ ...base, processArch: 'x64', runningUnderArm64Translation: false }).arch, 'x64');
  assert.equal(collectDesktopHardware({ ...base, processArch: 'x64', runningUnderArm64Translation: true }).arch, 'x64-on-arm64');
  assert.equal(collectDesktopHardware({ ...base, processArch: 'ia32', runningUnderArm64Translation: false }).arch, null);
});

test('cleans the CPU string the way the server does', () => {
  const hw = collectDesktopHardware({ cpuModels: ['  Intel®  Core™ i5-8250U\tCPU @ 1.60GHz  '], totalMemBytes: 8 * GB, processArch: 'x64', runningUnderArm64Translation: false });
  assert.equal(hw.cpu, 'Intel Core i5-8250U CPU @ 1.60GHz');
});

test('no CPU list reads as unknown, not as 0 cores', () => {
  const hw = collectDesktopHardware({ cpuModels: [], totalMemBytes: 8 * GB, processArch: 'arm64', runningUnderArm64Translation: false });
  assert.equal(hw.cpu, null);
  assert.equal(hw.cpuCores, null);
});

test('an unchanged machine matches what the server stored; any change, or nothing stored, does not', () => {
  const current = { cpu: 'Intel(R) N50', cpuCores: 2, ramGb: 3.8, arch: 'x64' as const };
  assert.equal(isSameHardware(current, { ...current }), true);
  assert.equal(isSameHardware(current, { ...current, ramGb: 7.8 }), false);
  assert.equal(isSameHardware(current, { cpu: null, cpuCores: null, ramGb: null, arch: null }), false);
  assert.equal(isSameHardware(current, undefined), false);
  assert.equal(isSameHardware(current, null), false);
});
