import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceBarsFrame, easeVoiceLevel, VOICE_BAR_COUNT, VOICE_BAR_WIDTH, VOICE_BOX_HEIGHT } from '../src/coachWindow/helpers/voiceBars.ts';

test('nobody talking: every bar rests as a dot, and only your white shows (SAYSO-811)', () => {
    const frame = voiceBarsFrame(0, 0, 1234);
    assert.equal(frame.you.length, VOICE_BAR_COUNT);
    assert.ok(frame.you.every(h => h === VOICE_BAR_WIDTH));
    assert.ok(frame.prospect.every(h => h === VOICE_BAR_WIDTH));
    assert.equal(frame.youOpacity, 0.9);
    assert.equal(frame.prospectOpacity, 0);
});

test('only the prospect talking: their bars rise and your white fades out', () => {
    const frame = voiceBarsFrame(0, 1, 1234);
    assert.ok(Math.max(...frame.prospect) > VOICE_BAR_WIDTH * 2);
    assert.ok(frame.you.every(h => h === VOICE_BAR_WIDTH));
    assert.equal(frame.youOpacity, 0);
    assert.equal(frame.prospectOpacity, 0.65);
});

test('both talking: both show, and no bar leaves the box', () => {
    for (const t of [0, 500, 4321, 98765]) {
        const frame = voiceBarsFrame(1, 1, t);
        assert.equal(frame.youOpacity, 0.9);
        assert.equal(frame.prospectOpacity, 0.65);
        for (const h of [...frame.you, ...frame.prospect]) {
            assert.ok(h >= VOICE_BAR_WIDTH && h <= VOICE_BOX_HEIGHT, `height ${h} at t=${t}`);
        }
    }
});

test('louder speech makes taller bars', () => {
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    assert.ok(sum(voiceBarsFrame(1, 0, 800).you) > sum(voiceBarsFrame(0.4, 0, 800).you));
});

test('levels rise quickly and fall more slowly', () => {
    const up = easeVoiceLevel(0, 1, 16.7);
    const down = 1 - easeVoiceLevel(1, 0, 16.7);
    assert.ok(up > down);
    assert.equal(easeVoiceLevel(0.5, 0.5, 16.7), 0.5);
    // A longer frame moves further, so a slow machine doesn't make the bars lag
    assert.ok(easeVoiceLevel(0, 1, 50) > up);
});
