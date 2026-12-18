import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrangeInsights, parseInsightOrder } from '../src/coachWindow/helpers/arrangeInsights.ts';

// Both lists come in newest first, as the store keeps them.
const pinned = ['pin-new', 'pin-old'];
const unpinned = ['new', 'mid', 'old'];

const labels = (rows: ReturnType<typeof arrangeInsights<string>>) =>
    rows.map(r => (r.kind === 'divider' ? '---' : r.insight));

test('top order is unchanged: pins, divider, then newest first (SAYSO-812)', () => {
    assert.deepEqual(labels(arrangeInsights(pinned, unpinned, 'top')),
        ['pin-new', 'pin-old', '---', 'new', 'mid', 'old']);
});

test('bottom order mirrors top: oldest first, divider, then pins with the newest pin last', () => {
    assert.deepEqual(labels(arrangeInsights(pinned, unpinned, 'bottom')),
        ['old', 'mid', 'new', '---', 'pin-old', 'pin-new']);
});

test('sections are kept, so the newest unpinned can still be found for the highlight', () => {
    const rows = arrangeInsights(pinned, unpinned, 'bottom');
    assert.deepEqual(rows.map(r => (r.kind === 'insight' ? r.section : 'divider')),
        ['unpinned', 'unpinned', 'unpinned', 'divider', 'pinned', 'pinned']);
});

test('no divider when either group is empty', () => {
    assert.deepEqual(labels(arrangeInsights([], unpinned, 'bottom')), ['old', 'mid', 'new']);
    assert.deepEqual(labels(arrangeInsights(pinned, [], 'bottom')), ['pin-old', 'pin-new']);
    assert.deepEqual(labels(arrangeInsights([], [], 'top')), []);
});

test('does not reorder the arrays it was given', () => {
    const p = [...pinned], u = [...unpinned];
    arrangeInsights(p, u, 'bottom');
    assert.deepEqual(p, pinned);
    assert.deepEqual(u, unpinned);
});

test('unknown stored values fall back to the default, top', () => {
    assert.equal(parseInsightOrder('bottom'), 'bottom');
    assert.equal(parseInsightOrder('top'), 'top');
    assert.equal(parseInsightOrder(null), 'top');
    assert.equal(parseInsightOrder('sideways'), 'top');
});
