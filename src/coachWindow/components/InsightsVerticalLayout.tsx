import { useState, useEffect, useLayoutEffect, useRef, useMemo, forwardRef } from 'react';
import { useCoachWindowStore, CUE_CONFIG } from '../../store/coachWindowStore';
import { LuX, LuPin, LuPinOff } from 'react-icons/lu';
import LpmamaRow from './LpmamaRow';
import InsightOrderSwitch from './InsightOrderSwitch';
import { arrangeInsights, InsightOrder } from '../helpers/arrangeInsights';
import useInsightOrder, { setInsightOrder } from '@/hooks/useInsightOrder';
import '../styles/InsightVerticalLayout.css';

const TIMING_CONFIG = {
    entranceAnimationDuration: 400,
    exitAnimationDuration: 250,
    reorderAnimationDuration: 380,
};

const MAX_UNPINNED = 5;

interface Props {
    onLpmamaTooltipHeightChange: (height: number) => void;
    maxListHeight?: number;
}

const InsightsVerticalLayout = forwardRef<HTMLDivElement, Props>(({ onLpmamaTooltipHeightChange, maxListHeight }, ref) => {
    const insightsQueue = useCoachWindowStore(state => state.cue.insightsQueue);
    const removeInsight = useCoachWindowStore(state => state.cue_removeInsight);
    const togglePinInsight = useCoachWindowStore(state => state.cue_togglePinInsight);
    const isSmartCaptureEnabled = useCoachWindowStore(state => state.cue.enabledFeatures.includes('smart_capture'));

    const [enteringItems, setEnteringItems] = useState(new Set());
    const [exitingItems, setExitingItems] = useState(new Set());
    const [hoveredPinId, setHoveredPinId] = useState<string | null>(null);
    const previousInsightsRef = useRef(new Map());
    const order = useInsightOrder();
    const listRef = useRef<HTMLUListElement | null>(null);
    // Where each insight was just before a flip from the panel switch, so it can slide to its new place.
    const positionsBeforeFlipRef = useRef<Map<string, number> | null>(null);

    const pinnedInsights = useMemo(() =>
        insightsQueue
            .filter(i => i.pinned)
            .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
            .slice(0, CUE_CONFIG.maxPinnedInsights),
        [insightsQueue]
    );

    const unpinnedInsights = useMemo(() =>
        insightsQueue
            .filter(i => !i.pinned)
            .slice(0, MAX_UNPINNED),
        [insightsQueue]
    );

    const allInsightsToDisplay = useMemo(() =>
        [...pinnedInsights, ...unpinnedInsights],
        [pinnedInsights, unpinnedInsights]
    );

    const isPinLimitReached = pinnedInsights.length >= CUE_CONFIG.maxPinnedInsights;

    const rows = useMemo(
        () => arrangeInsights(pinnedInsights, unpinnedInsights, order),
        [pinnedInsights, unpinnedInsights, order]
    );
    const newestUnpinnedId = unpinnedInsights[0]?.id;

    const handleOrderChange = (next: InsightOrder) => {
        const positions = new Map<string, number>();
        listRef.current?.querySelectorAll<HTMLElement>('[data-insight-id]').forEach(el => {
            positions.set(el.dataset.insightId!, el.getBoundingClientRect().top);
        });
        positionsBeforeFlipRef.current = positions;
        setInsightOrder(next);
    };

    // When the order flips: put the list on the newest first (the bottom end, or
    // back to the top), then slide each insight from where it was instead of
    // jumping, so the agent can follow the one they were reading. Measuring only
    // after the scroll is set keeps the slide's start where the insight really was.
    useLayoutEffect(() => {
        const before = positionsBeforeFlipRef.current;
        positionsBeforeFlipRef.current = null;
        const list = listRef.current;
        if (!list) return;
        list.scrollTop = order === 'bottom' ? list.scrollHeight : 0;
        if (!before) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        list.querySelectorAll<HTMLElement>('[data-insight-id]').forEach(el => {
            const top = before.get(el.dataset.insightId!);
            if (top === undefined) return;
            const delta = top - el.getBoundingClientRect().top;
            if (Math.abs(delta) < 1) return;
            el.animate(
                [{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
                { duration: TIMING_CONFIG.reorderAnimationDuration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
            );
        });
    }, [order]);

    // Newest at the bottom: keep the list on the newest when one arrives and when
    // the list's room changes (a flip is handled above). Newest at the top keeps
    // the behavior from before SAYSO-812.
    useLayoutEffect(() => {
        if (order !== 'bottom' || !listRef.current) return;
        listRef.current.scrollTop = listRef.current.scrollHeight;
        // `order` is left out on purpose: a flip is the effect above.
    }, [newestUnpinnedId, maxListHeight]);

    useEffect(() => {
        const currentInsights = new Map(allInsightsToDisplay.map(insight => [insight.id, insight]));
        const previousInsights = previousInsightsRef.current;

        const newInsightIds = new Set();
        currentInsights.forEach((insight, id) => {
            if (!previousInsights.has(id)) {
                newInsightIds.add(id);
            }
        });

        if (newInsightIds.size > 0) {
            setEnteringItems(newInsightIds);

            const timer = setTimeout(() => {
                setEnteringItems(new Set());
            }, TIMING_CONFIG.entranceAnimationDuration);

            previousInsightsRef.current = currentInsights;
            return () => clearTimeout(timer);
        }

        previousInsightsRef.current = currentInsights;
    }, [allInsightsToDisplay]);

    const handleRemoveInsight = (insightId: string) => {
        setExitingItems(prev => new Set(prev).add(insightId));

        setTimeout(() => {
            removeInsight(insightId);
            setExitingItems(prev => {
                const newSet = new Set(prev);
                newSet.delete(insightId);
                return newSet;
            });
        }, TIMING_CONFIG.exitAnimationDuration);
    };

    const renderInsight = (insight: typeof insightsQueue[0], section: 'pinned' | 'unpinned') => {
        const insightId = insight.id;
        // The newest unpinned insight is highlighted, at whichever end it sits.
        const isFirstUnpinned = section === 'unpinned' && insightId === newestUnpinnedId;
        // How many insights arrived after this one: older ones fade more.
        const age = section === 'unpinned' ? unpinnedInsights.indexOf(insight) : 0;
        const isEntering = enteringItems.has(insightId);
        const isExiting = exitingItems.has(insightId);
        const isPinned = !!insight.pinned;
        const isPinHovered = hoveredPinId === insightId;
        const isPinDisabled = !isPinned && isPinLimitReached;

        const stateClass = isPinned
            ? 'insights-vertical-layout-item--pinned'
            : isFirstUnpinned
                ? 'insights-vertical-layout-item--active'
                : 'insights-vertical-layout-item--queue';

        return (
            <li
                key={insightId}
                data-insight-id={insightId}
                data-age={section === 'unpinned' && !isFirstUnpinned ? age : undefined}
                className={`
                    insights-vertical-layout-item
                    ${stateClass}
                    ${isEntering ? 'insights-vertical-layout-item--entering' : ''}
                    ${isExiting ? 'insights-vertical-layout-item--exiting' : ''}
                `}
            >
                <button
                    className={`insights-vertical-layout-item__pin-button ${isPinned ? 'insights-vertical-layout-item__pin-button--active' : ''}`}
                    onClick={() => togglePinInsight(insightId)}
                    onMouseEnter={() => setHoveredPinId(insightId)}
                    onMouseLeave={() => setHoveredPinId(null)}
                    disabled={isPinDisabled || isExiting}
                    title={isPinned ? 'Unpin' : isPinDisabled ? 'Max 3 pins reached' : 'Pin'}
                >
                    {isPinned && isPinHovered ? <LuPinOff size={11}/> : <LuPin size={11}/>}
                </button>
                <button
                    className="insights-vertical-layout-item__close-button"
                    onClick={() => handleRemoveInsight(insightId)}
                    disabled={isExiting}
                >
                    <LuX size={12}/>
                </button>
                <div className="insights-vertical-layout-item__text">
                    {insight.message}
                </div>
            </li>
        );
    };

    const hasAny = allInsightsToDisplay.length > 0;

    return (
        <div ref={ref} className="insights-vertical-layout-container">
            {hasAny ? (
                <ul
                    ref={listRef}
                    className="insights-vertical-list"
                    style={maxListHeight ? { maxHeight: maxListHeight } : undefined}
                >
                    {rows.map(row => row.kind === 'divider'
                        ? <li key="divider" className="insights-vertical-layout-divider" aria-hidden="true" />
                        : renderInsight(row.insight, row.section))}
                </ul>
            ) : (
                <div className="no-insights-to-display-container">
                    <p>No insights to display</p>
                </div>
            )}

            {/* Always one row tall (CoachWindowMain reserves INSIGHTS_FOOTER_HEIGHT for it). */}
            <div className="insights-footer">
                {isSmartCaptureEnabled && <LpmamaRow onTooltipHeightChange={onLpmamaTooltipHeightChange} />}
                <InsightOrderSwitch value={order} onChange={handleOrderChange} />
            </div>
        </div>
    );
});

InsightsVerticalLayout.displayName = 'InsightsVerticalLayout';

export default InsightsVerticalLayout;
