// Where the coach window goes when its width changes (SAYSO-811). Import-free so
// test/ can load it directly.
//
// The widget grows and shrinks toward its right edge, so Close lands exactly
// where Stop was and a double-click on Stop can't reach anything else. Its first
// sizing keeps the left edge (the window opens at a fixed spot from the left),
// and it never moves past the edges of the work area.

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export function anchoredCoachX(current: Rect, width: number, workArea: Rect, firstSizing: boolean): number {
    if (firstSizing || width === current.width) return current.x;
    const x = current.x + current.width - width;
    const minX = workArea.x;
    const maxX = workArea.x + workArea.width - width;
    return Math.min(Math.max(x, minX), Math.max(minX, maxX));
}
