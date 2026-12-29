import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cueStartCodeMessage, CUE_CONNECTIVITY_MESSAGE, CUE_NO_MIC_MESSAGE, CUE_MIC_BUSY_MESSAGE } from '../src/coachWindow/helpers/cueStartCopy.ts';

test('no microphone at all says so instead of "please try again"', () => {
  assert.equal(cueStartCodeMessage('mic_start_failed reason=no_input_node'), CUE_NO_MIC_MESSAGE);
});

test('other typed mic start failures get the microphone copy', () => {
  for (const reason of ['tap_install_failed', 'engine_start_failed', 'no_tap_buffers']) {
    assert.equal(cueStartCodeMessage(`mic_start_failed reason=${reason}`), CUE_MIC_BUSY_MESSAGE, reason);
  }
});

test('internal mic start failures do not blame another app', () => {
  for (const reason of ['already_active', 'callback_empty']) {
    assert.equal(cueStartCodeMessage(`mic_start_failed reason=${reason}`), null, reason);
  }
});

test('the untyped mic failure keeps its copy', () => {
  assert.equal(cueStartCodeMessage('Failed to start microphone capture'), CUE_MIC_BUSY_MESSAGE);
});

test('network failures keep the connectivity copy, unknown codes get none', () => {
  assert.equal(cueStartCodeMessage('getaddrinfo ENOTFOUND api.asksayso.com'), CUE_CONNECTIVITY_MESSAGE);
  assert.equal(cueStartCodeMessage('something else'), null);
});
