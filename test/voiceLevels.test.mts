import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceLevelMeter, voiceLevelFromDb, VOICE_FLOOR_DB, VOICE_FULL_DB } from '../electron/audio/voiceLevels.ts';

test('levels map the floor to 0 and full speech to 1, linearly in between (SAYSO-811)', () => {
    assert.equal(voiceLevelFromDb(-120), 0);
    assert.equal(voiceLevelFromDb(VOICE_FLOOR_DB), 0);
    assert.equal(voiceLevelFromDb(VOICE_FULL_DB), 1);
    assert.equal(voiceLevelFromDb(0), 1);
    assert.equal(voiceLevelFromDb((VOICE_FLOOR_DB + VOICE_FULL_DB) / 2), 0.5);
    assert.equal(voiceLevelFromDb(NaN), 0);
});

test('a tick with no audio from either side reports nothing, so the widget can stop the dots', () => {
    const meter = new VoiceLevelMeter();
    assert.equal(meter.take(), null);
});

test('silence that arrives is reported as zeros, not as nothing', () => {
    const meter = new VoiceLevelMeter();
    meter.note('user', -90);
    assert.deepEqual(meter.take(), { user: 0, prospect: 0 });
});

test('each side keeps its loudest block of the tick, and a take starts the next tick empty', () => {
    const meter = new VoiceLevelMeter();
    meter.note('user', -30);
    meter.note('user', VOICE_FULL_DB);
    meter.note('user', -45);
    meter.note('prospect', VOICE_FULL_DB);
    assert.deepEqual(meter.take(), { user: 1, prospect: 1 });
    assert.equal(meter.take(), null);
});

test('reset drops what was noted', () => {
    const meter = new VoiceLevelMeter();
    meter.note('prospect', -20);
    meter.reset();
    assert.equal(meter.take(), null);
});
