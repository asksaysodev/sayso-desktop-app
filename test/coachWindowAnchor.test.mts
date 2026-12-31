import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { anchoredCoachX, coachRestingSize, coachXForCall } from '../electron/utils/coachWindowAnchor.ts';

const workArea = { x: 0, y: 25, width: 1440, height: 875 };
const at = (x: number, width: number) => ({ x, y: 105, width, height: 54 });

test('growing and shrinking keep the left edge, so the space to the side of the screen is constant (SAYSO-962)', () => {
    assert.equal(anchoredCoachX(at(40, 354), 354, 492, workArea), 40);
    assert.equal(anchoredCoachX(at(40, 492), 492, 689, workArea), 40);
    assert.equal(anchoredCoachX(at(508, 492), 492, 442, workArea), 508);
});

test('the first sizing keeps the left edge, where the window was opened', () => {
    assert.equal(anchoredCoachX(at(40, 285), null, 442, workArea), 40);
});

test('the call prompt opens at the size the coach will ask for, so its first sizing moves nothing (SAYSO-962)', () => {
    const css = readFileSync(new URL('../src/coachWindow/styles/CoachWindow.css', import.meta.url), 'utf8');
    const active = Number(css.match(/\.main-container\.active \{\s*width: calc\((\d+) \*/)?.[1]);
    const height = Number(css.match(/\.main-container \{[^}]*?\n\s*height: calc\((\d+) \*/)?.[1]);
    const scale = (selector: string) => Number(css.split(selector)[1]?.match(/--cw-k: ([\d.]+)/)?.[1]);
    const scales = { s: 1, m: scale('data-font-size="m"'), l: scale('data-font-size="l"') };

    for (const [fontSize, k] of Object.entries(scales)) {
        const size = coachRestingSize(fontSize);
        assert.equal(size.width, Math.round(active * k), `width at ${fontSize}`);
        assert.equal(size.height, Math.ceil(height * k) + 2, `height at ${fontSize}`);
        assert.equal(anchoredCoachX(at(40, size.width), size.width, Math.round(active * k), workArea), 40);
    }
});

test('a call started against the right side of the screen moves left just enough to show Stop', () => {
    // the idle bar (442) touching the edge: 50px of the 492px window hangs past it
    assert.equal(coachXForCall(at(998, 492), workArea), 1440 - 492);
});

test('starting a call moves nothing when the bar already fits, or is off the left side', () => {
    assert.equal(coachXForCall(at(40, 492), workArea), 40);
    assert.equal(coachXForCall(at(948, 492), workArea), 948);
    assert.equal(coachXForCall(at(-30, 492), workArea), -30);
});

test('an unknown text size opens at S', () => {
    assert.deepEqual(coachRestingSize(null), coachRestingSize('s'));
    assert.deepEqual(coachRestingSize('xl'), coachRestingSize('s'));
});

test('a height-only change does not move the window', () => {
    assert.equal(anchoredCoachX(at(300, 492), 492, 492, workArea), 300);
});

test('a width read back a pixel off (scaled Windows displays) does not move it either', () => {
    // asked for 492, getBounds() says 491 or 493: still the same width as last time
    assert.equal(anchoredCoachX(at(300, 491), 492, 492, workArea), 300);
    assert.equal(anchoredCoachX(at(300, 493), 492, 492, workArea), 300);
});

test('a new width brings back a widget left past the left edge of the screen', () => {
    assert.equal(anchoredCoachX(at(-30, 442), 442, 492, workArea), 0);
});

test('never pushed past the right edge of the screen', () => {
    assert.equal(anchoredCoachX(at(1400, 442), 442, 492, workArea), 1440 - 492);
});

test('respects a work area that does not start at 0, like a second display', () => {
    const second = { x: 1440, y: 0, width: 1920, height: 1080 };
    assert.equal(anchoredCoachX(at(1480, 442), 442, 492, second), 1480);
    assert.equal(anchoredCoachX(at(3300, 442), 442, 492, second), 3360 - 492);
});
