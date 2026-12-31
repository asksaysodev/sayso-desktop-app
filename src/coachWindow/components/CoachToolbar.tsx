import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { BookOpen, LoaderCircle, RotateCcw, Search, Sparkles, X } from 'lucide-react';
import { useCoachWindowStore } from '../../store/coachWindowStore';
import { useNetworkState } from '@/hooks/useNetworkState';
import { usePlaybookWindow } from '@/hooks/usePlaybookWindow';
import { useEnabledFeatures } from '@/hooks/useEnabledFeatures';
import { reportCoachError } from '@/utils/errorReporting';
import { LeadTypeEnum } from '@/types/coach';
import VoiceBars from './VoiceBars';
import '../styles/CoachToolbar.css';

// The coach widget's toolbar (SAYSO-811). Every control is always mounted and
// placed absolutely, so switching between idle, in a call and saving is a CSS
// transition with nothing to load. Mockup and the reasoning behind each choice:
// https://claude.ai/artifact/3gUmQxjHPqVmJEd4B3myaX

const LEAD_START_BUTTONS = [
    { leadType: LeadTypeEnum.SELLER, label: 'Start for Seller' },
    { leadType: LeadTypeEnum.BUYER, label: 'Start for Buyer' },
];

/** After a Start press, clicks anywhere on the bar are ignored this long: the
 *  second click of a double-click would otherwise land on whatever grew under it. */
const START_CLICK_GUARD_MS = 500;
/** After a call ends, Close ignores clicks this long: it sits where Stop was until
 *  the bar shrinks (STOP_HOLD_MS in CoachWindowMain.tsx). */
const CLOSE_GUARD_MS = 600;
/** The controls come in one after the other this long after a start: past the
 *  last one in CoachToolbar.css (.cw-bar--opening). */
const OPENING_MS = 700;
/** How long the stars twinkle when a new insight arrives. */
const TWINKLE_MS = 900;

type Mode = 'idle' | 'live' | 'saving';

interface Props {
    onRequestStop: () => void;
    onRequestReset: () => void;
    isPulseEnabled: boolean;
    /** Just took the call prompt's place: nothing shows yet, so it can all come in. */
    isEntering: boolean;
    zipCodeValue: string;
    setZipCodeValue: Dispatch<SetStateAction<string>>;
    isZipDropdownOpen: boolean;
    setIsZipDropdownOpen: Dispatch<SetStateAction<boolean>>;
}

// The single click of a click: the second click of a double-click is ignored
const unlessDoubleClick = (action: () => void) => (event: React.MouseEvent) => {
    if (event.detail <= 1) action();
};

function StopIcon() {
    return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="2.5" fill="currentColor" stroke="none" />
        </svg>
    );
}

function GripIcon() {
    return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
            {[9, 15].flatMap(cx => [5, 12, 19].map(cy => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="0.6" />))}
        </svg>
    );
}

export default function CoachToolbar({
    onRequestStop,
    onRequestReset,
    isPulseEnabled,
    isEntering,
    zipCodeValue,
    setZipCodeValue,
    isZipDropdownOpen,
    setIsZipDropdownOpen,
}: Props) {
    const isCoachActive = useCoachWindowStore(state => state.isCoachActive);
    const isCoachLoading = useCoachWindowStore(state => state.isCoachLoading);
    // Shown as in a call from the press, but the session isn't up yet (SAYSO-788).
    // The bars say ready once the server has the session, before the sockets connect.
    const isCoachStarting = useCoachWindowStore(state => state.isCoachStarting);
    const isCueSessionCreated = useCoachWindowStore(state => state.isCueSessionCreated);
    const isResetting = useCoachWindowStore(state => state.cue.isResettingCueSession);
    const insightsCount = useCoachWindowStore(state => state.cue.insightsQueue.length);
    const isInsightsOpen = useCoachWindowStore(state => state.cue.isInsightsLayoutOpen);
    const setIsInsightsOpen = useCoachWindowStore(state => state.cue_setIsInsightsLayoutOpen);
    const unseenInsightsCount = useCoachWindowStore(state => state.cue.unseenInsightsCount);
    const resetUnseenInsightsCount = useCoachWindowStore(state => state.cue_resetUnseenInsightsCount);
    const closeCoachWindow = useCoachWindowStore(state => state.closeCoachWindow);
    const { isReconnecting } = useNetworkState();
    const { isPlaybookWindowOpen, togglePlaybookWindow } = usePlaybookWindow();
    const { hasFeature } = useEnabledFeatures();

    // Stop turns isCoachActive off up front, so a stop in flight is "saving"
    const mode: Mode = isCoachActive ? 'live' : isCoachLoading ? 'saving' : 'idle';
    const busy = mode === 'saving' || isResetting;

    const startGuardUntil = useRef(0);
    const [closeGuard, setCloseGuard] = useState(false);
    const [isSearching, setIsSearching] = useState(false);
    const [twinkle, setTwinkle] = useState(false);
    const zipInputRef = useRef<HTMLInputElement | null>(null);

    // The start sequence's delays apply only while it plays: later in the call
    // the same controls move too (opening Maps), and that must not wait.
    const [hasOpened, setHasOpened] = useState(false);
    const isOpening = mode === 'live' && !hasOpened;
    useEffect(() => {
        if (mode !== 'live') {
            setHasOpened(false);
            return;
        }
        const timer = setTimeout(() => setHasOpened(true), OPENING_MS);
        return () => clearTimeout(timer);
    }, [mode]);

    // Coming back to idle from a call, Close sits where Stop was: give the
    // second click of a double-click on Stop nothing to land on.
    const previousMode = useRef(mode);
    useEffect(() => {
        const was = previousMode.current;
        previousMode.current = mode;
        // Leaving idle inside the guard (a new call right away) cancels its timer
        // below: clear it here, or Stop stays dimmed for the whole call
        if (mode !== 'idle') {
            setCloseGuard(false);
            return;
        }
        if (was === 'idle') return;
        setCloseGuard(true);
        const timer = setTimeout(() => setCloseGuard(false), CLOSE_GUARD_MS);
        return () => clearTimeout(timer);
    }, [mode]);

    // The stars twinkle once for each new insight
    const previousInsightsCount = useRef(insightsCount);
    useEffect(() => {
        const was = previousInsightsCount.current;
        previousInsightsCount.current = insightsCount;
        if (insightsCount <= was) return;
        setTwinkle(false);
        const start = requestAnimationFrame(() => setTwinkle(true));
        const stop = setTimeout(() => setTwinkle(false), TWINKLE_MS);
        return () => { cancelAnimationFrame(start); clearTimeout(stop); };
    }, [insightsCount]);

    // A call that ends, or a reset, closes the search
    useEffect(() => {
        if (mode !== 'live' || isResetting) setIsSearching(false);
    }, [mode, isResetting]);

    const handleStart = async (leadType: LeadTypeEnum) => {
        // Call-time read: the render-closure values can be stale under a fast
        // double-click, letting two starts through (SAYSO-355)
        const now = useCoachWindowStore.getState();
        if (now.isCoachLoading || now.isCoachActive || isReconnecting) return;
        startGuardUntil.current = performance.now() + START_CLICK_GUARD_MS;
        try {
            now.setLeadType(leadType);
            await now.cue_handleStartCue();
        } catch (error) {
            reportCoachError(error);
        }
    };

    const handleEnd = () => {
        if (mode === 'live') onRequestStop();
        else if (mode === 'idle' && !closeGuard) closeCoachWindow();
    };

    const handleInsights = () => {
        if (!isInsightsOpen) resetUnseenInsightsCount();
        setIsInsightsOpen(!isInsightsOpen);
    };

    const isZipComplete = zipCodeValue.length === 5;

    const openSearch = () => {
        setIsSearching(true);
        if (isZipComplete) setIsZipDropdownOpen(true);
        // After the input is enabled by this render
        requestAnimationFrame(() => {
            zipInputRef.current?.focus({ preventScroll: true });
            zipInputRef.current?.select();
        });
    };

    const handleZipChange = (value: string) => {
        const digits = value.replace(/\D/g, '').slice(0, 5);
        setZipCodeValue(digits);
        // Five digits: the results open (CoachWindowMain) and the search closes
        if (digits.length === 5) zipInputRef.current?.blur();
    };

    const handleClearZip = () => {
        if (zipCodeValue) {
            setZipCodeValue('');
            setIsZipDropdownOpen(false);
            zipInputRef.current?.focus({ preventScroll: true });
        } else {
            // Opened on its own, it may never have had focus, so blur alone wouldn't close it
            setIsSearching(false);
            zipInputRef.current?.blur();
        }
    };

    const barClasses = [
        'cw-bar',
        `cw-bar--${mode}`,
        isOpening && 'cw-bar--opening',
        isEntering && 'cw-bar--entering',
        isSearching && 'cw-bar--search',
        isPulseEnabled && isZipComplete && !isSearching && 'cw-bar--zip',
        !isPulseEnabled && 'cw-bar--no-maps',
        !hasFeature('playbooks') && 'cw-bar--no-book',
        closeGuard && 'cw-bar--guard',
        unseenInsightsCount > 0 && !isInsightsOpen && 'cw-bar--fresh',
        insightsCount > 0 && 'cw-bar--lit',
        twinkle && 'cw-bar--twinkle',
    ].filter(Boolean).join(' ');

    const endLabel = mode === 'live' ? 'Stop' : mode === 'saving' ? 'Saving' : 'Close widget';

    return (
        <div
            className={barClasses}
            // Right after a Start press, the second click of a double-click can
            // land on any control that just grew under it (Maps sits under Start
            // for Seller): drop it before it reaches one.
            onClickCapture={(event) => {
                if (performance.now() < startGuardUntil.current) {
                    event.stopPropagation();
                    event.preventDefault();
                }
            }}
        >
            <div className="cw-grip" aria-hidden="true"><GripIcon /></div>

            {isPulseEnabled && (
                <div className={`cw-maps${isZipDropdownOpen && isZipComplete ? ' cw-on' : ''}`}>
                    <button
                        type="button"
                        className="cw-maps__go"
                        title="Search market data"
                        onClick={openSearch}
                        disabled={mode !== 'live' || busy}
                        tabIndex={mode === 'live' && !isSearching ? 0 : -1}
                    >
                        <span className="cw-maps__label">{isZipComplete ? zipCodeValue : 'Maps'}</span>
                    </button>
                    <span className="cw-maps__icon" aria-hidden="true"><Search /></span>
                    <input
                        ref={zipInputRef}
                        className="cw-maps__input"
                        aria-label="Search Zip Code"
                        placeholder="Search Zip Code"
                        inputMode="numeric"
                        maxLength={5}
                        autoComplete="off"
                        value={zipCodeValue}
                        onChange={(e) => handleZipChange(e.target.value)}
                        onBlur={() => setIsSearching(false)}
                        onKeyDown={(e) => { if (e.key === 'Escape') zipInputRef.current?.blur(); }}
                        disabled={!isSearching}
                        tabIndex={isSearching ? 0 : -1}
                    />
                    <button
                        type="button"
                        className="cw-maps__clear"
                        aria-label="Clear search"
                        // Keep the input focused, so the search stays open
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleClearZip}
                        tabIndex={isSearching ? 0 : -1}
                    >
                        <X />
                    </button>
                </div>
            )}

            {hasFeature('playbooks') && (
                <button
                    type="button"
                    className={`cw-tool cw-book${isPlaybookWindowOpen ? ' cw-on' : ''}`}
                    aria-label="Playbooks"
                    aria-pressed={isPlaybookWindowOpen}
                    title="Playbooks"
                    onClick={togglePlaybookWindow}
                    disabled={busy}
                    tabIndex={mode === 'live' ? 0 : -1}
                >
                    <BookOpen />
                </button>
            )}

            <button
                type="button"
                className={`cw-tool cw-ins${isInsightsOpen ? ' cw-on' : ''}`}
                aria-label="Insights"
                aria-pressed={isInsightsOpen}
                title="Insights"
                onClick={handleInsights}
                disabled={busy}
                tabIndex={mode === 'live' ? 0 : -1}
            >
                <Sparkles />
                <span className="cw-ins__dot" />
            </button>

            <div className="cw-voice">
                <VoiceBars live={mode === 'live'} loading={(isCoachStarting || isResetting) && !isCueSessionCreated} />
            </div>

            {/* Before a call everything is one group. While saving, a status takes the
                buttons' place: both stay mounted, so the status fades out and the buttons
                rise back in, rather than popping in when the save is done. */}
            <div className="cw-leads">
                <span className="cw-leads__status" aria-hidden={mode !== 'saving'}>
                    <span>Saving conversation</span>
                </span>
                {LEAD_START_BUTTONS.map(({ leadType, label }) => (
                    <button
                        key={leadType}
                        type="button"
                        onClick={() => { void handleStart(leadType); }}
                        disabled={mode !== 'idle' || isReconnecting || isCoachLoading}
                        tabIndex={mode === 'idle' ? 0 : -1}
                    >
                        {label}
                    </button>
                ))}
            </div>

            {/* Reset sits next to Stop, and is the only strong color in a call */}
            <button
                type="button"
                className="cw-cta"
                aria-label={isResetting ? 'Resetting' : 'Reset'}
                onClick={unlessDoubleClick(onRequestReset)}
                disabled={mode !== 'live' || busy || isCoachLoading}
                tabIndex={mode === 'live' ? 0 : -1}
            >
                {isResetting
                    ? <span className="cw-spin"><LoaderCircle /></span>
                    : <span className="cw-cta__label"><RotateCcw />Reset</span>}
            </button>

            {/* Stop in a call, Close before and after it: the same spot */}
            <button
                type="button"
                className={`cw-end${mode === 'saving' ? ' cw-spin' : ''}`}
                aria-label={endLabel}
                title={endLabel}
                onClick={unlessDoubleClick(handleEnd)}
                disabled={busy}
            >
                {/* Keyed, so each icon plays its own entrance */}
                <span key={mode} className="cw-end__icon">
                    {mode === 'live' ? <StopIcon /> : mode === 'saving' ? <LoaderCircle /> : <X />}
                </span>
            </button>
        </div>
    );
}
