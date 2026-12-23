// Where the coach window goes when its width changes (SAYSO-811). Import-free so
// test/ can load it directly.
//
// The widget keeps its left edge at every width, so the space between it and the
// side of the screen never changes, and grows and shrinks on the right
// (SAYSO-962). It only moves when a new width (a larger text size) would take it
// past the edge of the work area.
//
// previousWidth is the width last asked for, not the one getBounds() reads back:
// on a scaled Windows display that can come back a pixel off, and a height-only
// resize would then pull back a widget the user left partly off screen.

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

// The bar's in-call size at text size S, and the text steps it scales by. Must match
// .main-container.active and --cw-k in src/coachWindow/styles/CoachWindow.css
// (test/coachWindowAnchor.test.mts checks it).
const IN_CALL_WIDTH = 492;
const BAR_HEIGHT = 52;
const TEXT_SCALE: Record<string, number> = { s: 1, m: 1.2, l: 1.4 };

/**
 * The size the coach's renderer gives its window with nothing open under the bar.
 * The call prompt's window opens at it too, so turning into the coach resizes
 * nothing: a resize then waits for the mic to open, and the bar is cut off
 * meanwhile (SAYSO-962).
 */
export function coachRestingSize(fontSize: string | null | undefined): { width: number; height: number } {
    const scale = TEXT_SCALE[fontSize ?? 's'] ?? 1;
    return {
        width: Math.round(IN_CALL_WIDTH * scale),
        height: Math.ceil(BAR_HEIGHT * scale) + 2,
    };
}

/**
 * Where the window goes when a call starts. The bar then grows to fill a window
 * that was already this wide, so nothing resizes: a widget left against the right
 * side of the screen has to move left first, or Stop ends up off screen.
 */
export function coachXForCall(current: Rect, workArea: Rect): number {
    const maxX = workArea.x + workArea.width - current.width;
    return current.x > maxX ? Math.max(workArea.x, maxX) : current.x;
}

/** previousWidth: null for the window's first sizing. */
export function anchoredCoachX(current: Rect, previousWidth: number | null, width: number, workArea: Rect): number {
    if (previousWidth === null || width === previousWidth) return current.x;
    const minX = workArea.x;
    const maxX = workArea.x + workArea.width - width;
    return Math.min(Math.max(current.x, minX), Math.max(minX, maxX));
}
