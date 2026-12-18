import { useSyncExternalStore } from 'react';
import { InsightOrder, parseInsightOrder } from '@/coachWindow/helpers/arrangeInsights';

// Where the newest insight goes in the Insights panel (SAYSO-812). Saved on this
// computer only. Every window shares the same localStorage (no session partitions),
// and a write in one window fires `storage` in the others, so the coach window
// follows a change made in Settings while it's open.
const STORAGE_KEY = 'sayso.insightOrder';

const sameWindowListeners = new Set<() => void>();

function read(): InsightOrder {
    try {
        return parseInsightOrder(localStorage.getItem(STORAGE_KEY));
    } catch {
        return parseInsightOrder(null);
    }
}

export function setInsightOrder(order: InsightOrder) {
    try {
        localStorage.setItem(STORAGE_KEY, order);
    } catch (err) {
        console.warn('[insightOrder] could not save', err);
    }
    // `storage` only fires in the other windows.
    sameWindowListeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
    const onStorage = (e: StorageEvent) => {
        if (e.key === STORAGE_KEY || e.key === null) listener();
    };
    window.addEventListener('storage', onStorage);
    sameWindowListeners.add(listener);
    return () => {
        window.removeEventListener('storage', onStorage);
        sameWindowListeners.delete(listener);
    };
}

export default function useInsightOrder(): InsightOrder {
    return useSyncExternalStore(subscribe, read);
}
