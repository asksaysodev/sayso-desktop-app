// Whether the cursor is over the coach widget's UI (SAYSO-811). Import-free so
// test/ can load it directly.
//
// The coach window is wider than its bar before and after a call, and on macOS
// clicks on that transparent part go through to the app behind. Main decides by
// checking the cursor against the rects the renderer reports (the bar and the
// panels under it), not from page mouse events: the bar is a drag area, and a
// drag area hides the pointer from the page.

export interface UiRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** cursor in screen coordinates; content: the window's content bounds on screen;
 *  rects: relative to the content, as the renderer measured them. */
export function isOverCoachUi(cursor: { x: number; y: number }, content: UiRect, rects: readonly UiRect[]): boolean {
    const x = cursor.x - content.x;
    const y = cursor.y - content.y;
    return rects.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
}

/** The renderer's rects, or null if the payload isn't a list of finite rects. */
export function parseUiRects(raw: unknown): UiRect[] | null {
    if (!Array.isArray(raw)) return null;
    const rects: UiRect[] = [];
    for (const r of raw) {
        if (!r || typeof r !== 'object') return null;
        const { x, y, width, height } = r as Record<string, unknown>;
        if (![x, y, width, height].every(v => typeof v === 'number' && Number.isFinite(v))) return null;
        rects.push({ x: x as number, y: y as number, width: width as number, height: height as number });
    }
    return rects;
}
