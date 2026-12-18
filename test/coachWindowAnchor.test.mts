import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchoredCoachX } from '../electron/utils/coachWindowAnchor.ts';

const workArea = { x: 0, y: 25, width: 1440, height: 875 };
const at = (x: number, width: number) => ({ x, y: 105, width, height: 54 });

test('growing for a call keeps the right edge, so Close lands where Stop was (SAYSO-811)', () => {
    // idle 442 → in a call 492: the right edge stays at 1000
    assert.equal(anchoredCoachX(at(558, 442), 442, 492, workArea), 508);
});

test('shrinking after a call keeps the right edge too', () => {
    assert.equal(anchoredCoachX(at(508, 492), 492, 442, workArea), 558);
});

test('the first sizing keeps the left edge, where the window was opened', () => {
    assert.equal(anchoredCoachX(at(40, 285), null, 442, workArea), 40);
});

test('a promoted call prompt grows out of its own right edge, not from its left', () => {
    // the prompt at 40..394, 354 wide, becomes the coach at 492: right edge stays at 394
    assert.equal(anchoredCoachX(at(40, 354), 354, 492, { ...workArea, x: -200, width: 1640 }), -98);
    assert.equal(anchoredCoachX(at(600, 354), 354, 492, workArea), 462);
});

test('a height-only change does not move the window', () => {
    assert.equal(anchoredCoachX(at(300, 492), 492, 492, workArea), 300);
});

test('a width read back a pixel off (scaled Windows displays) does not move it either', () => {
    // asked for 492, getBounds() says 491 or 493: still the same width as last time
    assert.equal(anchoredCoachX(at(300, 491), 492, 492, workArea), 300);
    assert.equal(anchoredCoachX(at(300, 493), 492, 492, workArea), 300);
});

test('never pushed past the left edge of the screen', () => {
    // at the default spot, 40px from the left: growing by 50 would go to -10
    assert.equal(anchoredCoachX(at(40, 442), 442, 492, workArea), 0);
});

test('never pushed past the right edge of the screen', () => {
    assert.equal(anchoredCoachX(at(1400, 442), 442, 492, workArea), 1440 - 492);
});

test('respects a work area that does not start at 0, like a second display', () => {
    const second = { x: 1440, y: 0, width: 1920, height: 1080 };
    assert.equal(anchoredCoachX(at(1450, 442), 442, 492, second), 1440);
    assert.equal(anchoredCoachX(at(2000, 442), 442, 492, second), 1950);
});
