// Decides the on-screen order of the Insights panel (SAYSO-812). The store keeps
// insights newest first and is never reordered: this only arranges them for display.
// Import-free so test/ can load it directly.
//
// 'top' (default, the order before SAYSO-812): pins, divider, then the rest newest first.
// 'bottom' mirrors it: the rest oldest first, divider, then the pins. In both orders the
// pins sit at the end where new insights appear, on the far side of the divider, so a new
// insight never moves them, and on a short screen the list (which stays on the newest)
// keeps them in view.

export type InsightOrder = 'top' | 'bottom';

export const DEFAULT_INSIGHT_ORDER: InsightOrder = 'top';

// Anything stored that isn't a known value falls back to the default.
export function parseInsightOrder(value: unknown): InsightOrder {
    return value === 'bottom' ? 'bottom' : DEFAULT_INSIGHT_ORDER;
}

export type ArrangedInsightRow<T> =
    | { kind: 'insight'; insight: T; section: 'pinned' | 'unpinned' }
    | { kind: 'divider' };

// `pinned` and `unpinned` both come in newest first.
export function arrangeInsights<T>(pinned: readonly T[], unpinned: readonly T[], order: InsightOrder): ArrangedInsightRow<T>[] {
    const pins = pinned.map(insight => ({ kind: 'insight' as const, insight, section: 'pinned' as const }));
    const rest = unpinned.map(insight => ({ kind: 'insight' as const, insight, section: 'unpinned' as const }));
    const divider: ArrangedInsightRow<T>[] = pins.length > 0 && rest.length > 0 ? [{ kind: 'divider' }] : [];

    if (order === 'bottom') return [...rest.reverse(), ...divider, ...pins.reverse()];
    return [...pins, ...divider, ...rest];
}
