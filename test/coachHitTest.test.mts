import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOverCoachUi, parseUiRects } from '../electron/utils/coachHitTest.ts';

// The idle widget at size S: a 492-wide window at (600, 100) whose bar is the
// right 442 px; an insights panel under it
const content = { x: 600, y: 100, width: 492, height: 300 };
const bar = { x: 50, y: 0, width: 442, height: 52 };
const panel = { x: 50, y: 58, width: 442, height: 120 };

test('the strip left of the idle bar is not UI, so its clicks go through (SAYSO-811)', () => {
    assert.equal(isOverCoachUi({ x: 620, y: 126 }, content, [bar, panel]), false);
});

test('the grip, the bar\'s leftmost part, is UI even though it is a drag area', () => {
    // the grip sits at bar x 11..35
    assert.equal(isOverCoachUi({ x: 600 + 50 + 15, y: 126 }, content, [bar, panel]), true);
});

test('a panel under the bar is UI, and the gap between them is not', () => {
    assert.equal(isOverCoachUi({ x: 800, y: 100 + 100 }, content, [bar, panel]), true);
    assert.equal(isOverCoachUi({ x: 800, y: 100 + 55 }, content, [bar, panel]), false);
});

test('edges: the right and bottom edges belong to what is next', () => {
    assert.equal(isOverCoachUi({ x: 650, y: 100 }, content, [bar]), true);
    assert.equal(isOverCoachUi({ x: 1092, y: 126 }, content, [bar]), false);
    assert.equal(isOverCoachUi({ x: 800, y: 152 }, content, [bar]), false);
});

test('with nothing reported, nothing is UI', () => {
    assert.equal(isOverCoachUi({ x: 800, y: 126 }, content, []), false);
});

test('only lists of finite rects are accepted from the renderer', () => {
    assert.deepEqual(parseUiRects([bar]), [bar]);
    assert.deepEqual(parseUiRects([]), []);
    assert.equal(parseUiRects('nope'), null);
    assert.equal(parseUiRects([{ x: 1, y: 2, width: 3 }]), null);
    assert.equal(parseUiRects([{ x: 1, y: 2, width: NaN, height: 4 }]), null);
    assert.equal(parseUiRects([null]), null);
});
