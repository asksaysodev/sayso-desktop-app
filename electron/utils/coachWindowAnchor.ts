// Where the coach window goes when its width changes (SAYSO-811). Import-free so
// test/ can load it directly.
//
// The widget grows and shrinks toward its right edge, so Close lands exactly
// where Stop was and a double-click on Stop can't reach anything else. Its first
// sizing keeps the left edge (the window opens at a fixed spot from the left),
// and it never moves past the edges of the work area.
//
// previousWidth is the width last asked for, not the one getBounds() reads back:
// on a scaled Windows display that can come back a pixel off, and comparing
// against it would move the window a pixel on every height-only resize.

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** previousWidth: null for the window's first sizing. */
export function anchoredCoachX(current: Rect, previousWidth: number | null, width: number, workArea: Rect): number {
    if (previousWidth === null || width === previousWidth) return current.x;
    const x = current.x + previousWidth - width;
    const minX = workArea.x;
    const maxX = workArea.x + workArea.width - width;
    return Math.min(Math.max(x, minX), Math.max(minX, maxX));
}
