// Run: npm test
// Lives outside electron/ so tsconfig.electron.json never compiles it into the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendAppVersionReport, isRefusedReport } from '../electron/utils/appVersionReport.ts';

const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

function recorder(responses: Array<unknown>) {
  const calls: Array<{ url: string; body: unknown; auth: string }> = [];
  const put = async (url: string, body: unknown, config: { headers: Record<string, string> }) => {
    calls.push({ url, body, auth: config.headers.Authorization });
    const next = responses.shift();
    if (next instanceof Error) throw next;
  };
  return { put, calls };
}

test('sends { version, os } to the dedicated endpoint, without a client timestamp', async () => {
  const { put, calls } = recorder([undefined]);
  await sendAppVersionReport(put, 'https://api', 'tok', '1.3.12', 'macOS 15.6.1');
  assert.deepEqual(calls, [{ url: 'https://api/accounts/me/desktop-app', body: { version: '1.3.12', os: 'macOS 15.6.1' }, auth: 'Bearer tok' }]);
});

test('sends the machine hardware with the report when given (SAYSO-740)', async () => {
  const { put, calls } = recorder([undefined]);
  const hardware = { cpu: 'Intel(R) N50', cpuCores: 2, ramGb: 3.8, arch: 'x64' as const };
  await sendAppVersionReport(put, 'https://api', 'tok', '1.4.2', 'Windows 10.0.26300', hardware);
  assert.deepEqual(calls[0].body, { version: '1.4.2', os: 'Windows 10.0.26300', hardware });
});

test('the pre-711 fallback never carries hardware (that endpoint refuses unknown fields)', async () => {
  const { put, calls } = recorder([httpError(404), undefined]);
  await sendAppVersionReport(put, 'https://api', 'tok', '1.4.2', 'macOS 15.6.1', { cpu: 'Apple M2', cpuCores: 8, ramGb: 16, arch: 'arm64' });
  assert.deepEqual(calls[1].body, { updateData: { desktop_app_latest_version: '1.4.2', desktop_app_os: 'macOS 15.6.1' } });
});

test('falls back to update-account when the server has no endpoint yet (404)', async () => {
  const { put, calls } = recorder([httpError(404), undefined]);
  await sendAppVersionReport(put, 'https://api', 'tok', '1.3.12', 'Windows 10.0.26200');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    url: 'https://api/accounts/update-account',
    body: { updateData: { desktop_app_latest_version: '1.3.12', desktop_app_os: 'Windows 10.0.26200' } },
    auth: 'Bearer tok',
  });
});

for (const status of [400, 401, 429, 500]) {
  test(`does not fall back on ${status}`, async () => {
    const { put, calls } = recorder([httpError(status)]);
    await assert.rejects(sendAppVersionReport(put, 'https://api', 'tok', '1.3.12', 'macOS 15.6.1'));
    assert.equal(calls.length, 1);
  });
}

test('4xx refusals are not reported; 5xx and network errors are left to the caller', () => {
  for (const status of [400, 401, 404, 429]) assert.equal(isRefusedReport(httpError(status)), true);
  for (const err of [httpError(500), httpError(503), new Error('ECONNRESET'), null, undefined]) assert.equal(isRefusedReport(err), false);
});
