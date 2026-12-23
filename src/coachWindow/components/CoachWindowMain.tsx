import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useSessionExpiry } from '@/hooks/useSessionExpiry';
import { useNetworkState } from '@/hooks/useNetworkState';
import { useCoachWindowStore } from '../../store/coachWindowStore';
import CoachToolbar from './CoachToolbar';
import InsightsVerticalLayout from './InsightsVerticalLayout';
import CoachBanner from './CoachBanner';
import SessionStoppedDialog, { type SessionStoppedReason } from './SessionStoppedDialog';
import useFontSize from '../hooks/useFontSize';
import usePulseMarketProperty from '../hooks/usePulseMarketProperty';
import { useEnabledFeatures } from '@/hooks/useEnabledFeatures';
import ZipCodeDropdown from './ZipCodeDropdown';
import * as Sentry from "@sentry/electron/renderer";
import { reportCoachError } from '@/utils/errorReporting';
import { CUE_CONNECTIVITY_MESSAGE } from '../helpers/cueErrorMessage';
import { CUE_SIGNED_OUT_ERROR } from '../helpers/cueSignedOut';

// SAYSO-353: shared between the onMicRecoveryFailed setter and the onMicRecoverySucceeded
// guarded-clear below — a single source of truth avoids the two drifting out of sync.
const MIC_RECOVERY_FAILED_MESSAGE =
    "Sayso lost your microphone and couldn't reconnect it. Click Reset to start a new session.";

// Whether the user's last session had Pulse: their own setting can turn it off,
// and only a session reports that (see isPulseEnabled)
const LAST_SESSION_PULSE_KEY = 'sayso.lastSessionPulse';
const readLastSessionPulse = (): boolean | null => {
    try {
        const v = localStorage.getItem(LAST_SESSION_PULSE_KEY);
        return v === null ? null : v === 'true';
    } catch {
        return null;
    }
};
const writeLastSessionPulse = (on: boolean) => {
    try { localStorage.setItem(LAST_SESSION_PULSE_KEY, String(on)); } catch { /* storage full or blocked: fine */ }
};

// The toolbar scales with the text size (SAYSO-811): CoachWindow.css --cw-k
const TOOLBAR_SCALE = { s: 1, m: 1.2, l: 1.4 } as const;

// The bar itself sets the width (CoachWindow.css .main-container): these only bound it.
// BASE is the call prompt's width, the narrowest the bar ever is.
const WINDOW_WIDTH_SIZES = { BASE: 354, MAX_WIDTH: 900 };

// The 52px bar, scaled, plus 2
const toolbarWindowHeight = (fs: keyof typeof TOOLBAR_SCALE) => Math.ceil(52 * TOOLBAR_SCALE[fs]) + 2;

// The Insights panel's bottom row (.insights-footer): always shown since SAYSO-812,
// because it holds the order switch even when Smart Capture (LPMAMA) is off.
const INSIGHTS_FOOTER_HEIGHT = 36;

// After a call the bar keeps its in-call width this long before it shrinks. Its
// right edge moves, so shrinking at once would leave the second click of a
// double-click on Stop to the app behind (SAYSO-962).
const STOP_HOLD_MS = 500;


interface Props {
    /** Just turned from the prompt (SAYSO-566): the pill grows from the prompt's width. */
    fromPrompt?: boolean;
}

export default function CoachWindowMain({ fromPrompt = false }: Props) {
    //REFS
    const containerRef = useRef<HTMLDivElement | null>(null);
    const mainContainerRef = useRef<HTMLDivElement | null>(null);
    // The width the pill is heading to (same rules, no transition): see getWidthByCurrentState
    const widthProbeRef = useRef<HTMLDivElement | null>(null);
    const insightsLayoutRef = useRef<HTMLDivElement | null>(null);
    const zipCodeDropdownRef = useRef<HTMLDivElement | null>(null);
    const errorContainerRef = useRef<HTMLDivElement | null>(null);
    const sessionStoppedDialogRef = useRef<HTMLDivElement | null>(null);
    // Mirror of insightsListMaxHeight state as a ref so getHeightByCurrentState()
    // can read the latest computed value synchronously without waiting for a React re-render.
    const insightsListMaxHeightRef = useRef<number | undefined>(undefined);
    // Absolute bottom of the work area (screen coords) from the main process.
    // Populated on mount via IPC; falls back to screen.availHeight (conservative by ~menuBarHeight).
    const workAreaBottomRef = useRef<number | null>(null);
    //STATE
    const [showSessionAutoStopped, setShowSessionAutoStopped] = useState(false);
    const [sessionStoppedReason, setSessionStoppedReason] = useState<SessionStoppedReason>('inactivity');
    const [isOpeningSubscription, setIsOpeningSubscription] = useState(false);
    const [lpmamaTooltipHeight, setLpmamaTooltipHeight] = useState(0);
    // Held for one painted frame so the width transition has a start point
    const [isGrowingFromPrompt, setIsGrowingFromPrompt] = useState(fromPrompt);
    //CONTEXT / HOOKS
    const sessionData = useCoachWindowStore(state => state.sessionData);
    const isCoachActive = useCoachWindowStore(state => state.isCoachActive);
    const [isHeldWide, setIsHeldWide] = useState(isCoachActive);
    const isBarWide = isCoachActive || isHeldWide;
    useEffect(() => {
        if (isCoachActive) {
            setIsHeldWide(true);
            return;
        }
        const timer = setTimeout(() => setIsHeldWide(false), STOP_HOLD_MS);
        return () => clearTimeout(timer);
    }, [isCoachActive]);
    const coachFeature = useCoachWindowStore(state => state.coachFeature);
    const leadType = useCoachWindowStore(state => state.cue.leadType);
    const currentInsight = useCoachWindowStore(state => state.cue.currentInsight);
    const insightsQueue = useCoachWindowStore(state => state.cue.insightsQueue);
    const isInsightsLayoutOpen = useCoachWindowStore(state => state.cue.isInsightsLayoutOpen);
    const setIsInsightsLayoutOpen = useCoachWindowStore(state => state.cue_setIsInsightsLayoutOpen);
    const coachWindowError = useCoachWindowStore(state => state.error);
    const clearError = useCoachWindowStore(state => state.clearError);
    const hasReceivedFirstInsight = useCoachWindowStore(state => state.cue.hasReceivedFirstInsight);
    const setHasReceivedFirstInsight = useCoachWindowStore(state => state.cue_setHasReceivedFirstInsight);
    const incrementUnseenInsightsCount = useCoachWindowStore(state => state.cue_incrementUnseenInsightsCount);
    const handleStopCue = useCoachWindowStore(state => state.cue_handleStopCue);
    const onPressResetSession = useCoachWindowStore(state => state.cue_onPressResetSession);
    const isSmartCaptureEnabled = useCoachWindowStore(state => state.cue.enabledFeatures.includes('smart_capture'));
    // The session's features only arrive once it's created, seconds after the Start
    // press, while the toolbar expands at the press (SAYSO-788/811). Until then: the
    // company's features, known before the start, and the user's own Pulse setting as
    // the last session reported it. The session's answer wins once it's here.
    const sessionHasPulse = useCoachWindowStore(state => state.cue.enabledFeatures.includes('pulse'));
    const { hasFeature } = useEnabledFeatures();
    const isPulseEnabled = sessionData
        ? sessionHasPulse
        : hasFeature('pulse') && readLastSessionPulse() !== false;
    useEffect(() => {
        if (sessionData) writeLastSessionPulse(sessionHasPulse);
    }, [sessionData, sessionHasPulse]);
    const isResettingCueSession = useCoachWindowStore(state => state.cue.isResettingCueSession);
    const currentfs = useFontSize();
    const { isReconnecting } = useNetworkState();
    const [zipCodeValue, setZipCodeValue] = useState<string>("")
    const [isZipDropdownOpen, setIsZipDropdownOpen] = useState<boolean>(false);
    const [insightsListMaxHeight, setInsightsListMaxHeight] = useState<number | undefined>(undefined);

    const isZipCodeValid = useMemo(()=> {
        return /^\d{5}$/.test(zipCodeValue);
    },[zipCodeValue])

    const {
        allResults,
        pulseError,
        isPending: isPulsePending,
        retry: retryPulse,
    } = usePulseMarketProperty(zipCodeValue, sessionData?.sessionId ?? '');

    useEffect(() => {
        if (isZipCodeValid) setIsZipDropdownOpen(true);
    }, [isZipCodeValid]);

    // The window is wider than the bar before and after a call: on macOS, main lets
    // clicks on the transparent part through to the app behind, checking the cursor
    // against where the UI is (coach-window:ui-rects). Reported whenever that
    // changes: a size change (each frame of the bar's grow and shrink too) or a
    // panel coming or going. Sent only when different.
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        let lastSent = '';
        const report = () => {
            const rects = Array.from(container.children)
                .filter(el => !el.classList.contains('coach-width-probe'))
                .map(el => el.getBoundingClientRect())
                .filter(r => r.width > 0 && r.height > 0)
                .map(r => ({ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }));
            const key = JSON.stringify(rects);
            if (key === lastSent) return;
            lastSent = key;
            window.electron?.ipcRenderer?.send('coach-window:ui-rects', rects);
        };
        const sizes = new ResizeObserver(report);
        const watch = () => {
            sizes.disconnect();
            sizes.observe(container);
            Array.from(container.children).forEach(el => sizes.observe(el));
            report();
        };
        const panels = new MutationObserver(watch);
        panels.observe(container, { childList: true });
        watch();
        return () => {
            sizes.disconnect();
            panels.disconnect();
        };
    }, []);

    // Fetch the absolute bottom of the work area from the main process so we can
    // accurately constrain the insights list without relying on availTop (Firefox-only).
    useEffect(() => {
        window.electronAPI?.getCoachWorkAreaBottom()?.then(v => { workAreaBottomRef.current = v; });
    }, []);

    const handleZipClose = useCallback(() => setIsZipDropdownOpen(false), []);

    // Compute the max height for the scrollable insights list by measuring the
    // list's actual viewport position after DOM layout. This avoids stale-ref issues
    // that occur when reading offsetHeight during the render phase.
    const updateInsightsMaxListHeight = useCallback(() => {
        if (!isInsightsLayoutOpen || !insightsLayoutRef.current) {
            insightsListMaxHeightRef.current = undefined;
            setInsightsListMaxHeight(undefined);
            return;
        }
        const listEl = insightsLayoutRef.current.querySelector<HTMLElement>('ul.insights-vertical-list');
        if (!listEl) return;
        const listTop = listEl.getBoundingClientRect().top;
        if (listTop <= 0) return; // not yet in viewport
        // Reserve: footer row (36px) + container bottom padding (9px) + gap after container (6px)
        const FOOTER_RESERVE = INSIGHTS_FOOTER_HEIGHT + 15;
        const BOTTOM_MARGIN = 20;
        // Use IPC-provided workAreaBottom (accurate). Falls back to screen.availHeight,
        // which is conservative by ~menuBarHeight but safe.
        const screenBottom = workAreaBottomRef.current ?? window.screen.availHeight;
        const available = screenBottom - window.screenY - listTop - FOOTER_RESERVE - BOTTOM_MARGIN;
        const newMax = Math.max(150, Math.round(available));
        // Update the ref synchronously so getHeightByCurrentState() can use it immediately
        // in the same call stack, before React re-renders with the new state.
        insightsListMaxHeightRef.current = newMax;
        setInsightsListMaxHeight(prev => prev !== newMax ? newMax : prev);
    }, [isInsightsLayoutOpen]);
    
    // By the time this fires the credentials are already gone, so POST /cue/session/stop
    // could only 401 — persisting the session is main's job now, before it tears auth
    // down (stopAndPersistCueSession in electron/main.ts). Here we only release
    // local resources. Reads the store directly so a stale closure can't skip the
    // teardown. SAYSO-335.
    const handleSessionExpired = useCallback(() => {
        useCoachWindowStore.setState({ error: CUE_SIGNED_OUT_ERROR });
        useCoachWindowStore.getState().cue_handleLocalTeardown().catch(reportCoachError);
    }, []);
    useSessionExpiry(handleSessionExpired);

    // On transition from offline → online, clear any stale error left over from
    // the outage (e.g. an "expired token" or failed API call that fired while the
    // network was down). Only fires on the actual transition, not on mount.
    const wasReconnecting = useRef(false);
    useEffect(() => {
        if (wasReconnecting.current && !isReconnecting) {
            useCoachWindowStore.getState().clearError();
        }
        wasReconnecting.current = isReconnecting;
    }, [isReconnecting]);

    const runCueAction = useCallback((action: () => Promise<unknown>) => {
        action().catch(reportCoachError);
    }, []);

    // Can take a few seconds (main fetches the handoff token first), hence the in-flight flag
    const handleOpenSubscription = async () => {
        if (isOpeningSubscription) return;
        setIsOpeningSubscription(true);
        try {
            await window.electron?.openWebApp('subscription');
        } catch (error) {
            reportCoachError(error);
        } finally {
            setIsOpeningSubscription(false);
        }
    };

    // Main opens the login window and closes this one, so the always-on-top coach
    // can't cover it. There's no session to keep: Cue never started (SAYSO-792).
    const handleSignIn = () => {
        window.electron?.ipcRenderer?.send('coach:open-sign-in');
    };

    const handleRequestStop = useCallback(() => {
        runCueAction(handleStopCue);
    }, [runCueAction, handleStopCue]);

    const handleRequestReset = useCallback(() => {
        runCueAction(onPressResetSession);
    }, [runCueAction, onPressResetSession]);


    function getTotalHeightWithRef(ref: any) {
        if (!ref || !ref?.current) return 0;

        const actualHeight = ref.current?.offsetHeight ?? 0;
        const totalHeight = toolbarWindowHeight(currentfs) + actualHeight + 6;
        return totalHeight;
    }

    // The bar animates between its prompt / idle / active widths, and the
    // window can't animate with it. So the window takes the larger of where the
    // bar is and where it's heading: growing, it's at the target right away;
    // shrinking, it follows the bar down (ResizeObserver) and lands on the
    // target when the transition ends. Transparent, so the slack never shows.
    // The bar sits at the window's left edge, and main keeps that edge in place.
    function getWidthByCurrentState() {
        const natural = Math.max(
            mainContainerRef.current?.offsetWidth ?? WINDOW_WIDTH_SIZES.BASE,
            widthProbeRef.current?.offsetWidth ?? 0,
        );
        return Math.min(WINDOW_WIDTH_SIZES.MAX_WIDTH, Math.max(WINDOW_WIDTH_SIZES.BASE, natural));
    }

    function getHeightByCurrentState() {
        // The banner stacks above whatever else is open, so it adds to its height
        const bannerHeight = errorContainerRef.current ? errorContainerRef.current.offsetHeight + 6 : 0;
        const toolbarHeight = toolbarWindowHeight(currentfs);

        if (showSessionAutoStopped) {
            return (getTotalHeightWithRef(sessionStoppedDialogRef) || toolbarHeight) + bannerHeight;
        }

        let height = toolbarHeight + bannerHeight;

        const showZipDropdown = isZipDropdownOpen && isZipCodeValid && isCoachActive && isPulseEnabled;
        if (showZipDropdown && zipCodeDropdownRef.current) {
            height += zipCodeDropdownRef.current.offsetHeight + 6;
        }

        if (isInsightsLayoutOpen) {
            if (insightsLayoutRef.current) {
                const listEl = insightsLayoutRef.current.querySelector<HTMLElement>('ul.insights-vertical-list');
                if (listEl) {
                    // Compute height mathematically using scrollHeight (natural size ignoring
                    // max-height) capped by the ref, which is set synchronously by
                    // updateInsightsMaxListHeight before this function is called.
                    const naturalH = listEl.scrollHeight;
                    const maxH = insightsListMaxHeightRef.current;
                    const listH = maxH !== undefined ? Math.min(naturalH, maxH) : naturalH;
                    height += (18 + listH + INSIGHTS_FOOTER_HEIGHT) + 6 + lpmamaTooltipHeight;
                } else {
                    height += insightsLayoutRef.current.offsetHeight + 6 + lpmamaTooltipHeight;
                }
            } else {
                const queueLength = insightsQueue.length;
                let estimatedInsightsHeight = 280;
                if (queueLength === 1) estimatedInsightsHeight = 140;
                else if (queueLength === 2) estimatedInsightsHeight = 210;
                else if (queueLength === 3) estimatedInsightsHeight = 280;
                else if (queueLength >= 4) estimatedInsightsHeight = 350;
                height += estimatedInsightsHeight - toolbarHeight;
            }
        }

        return height;
    }

    useEffect(() => {
        let isResizing = false;

        // force: skip the throttle, for the last size after a width transition
        const updateWindowSize = (force = false) => {
            if (containerRef.current && window.electronAPI && (force || !isResizing)) {
                isResizing = true;
                const windowWidth = getWidthByCurrentState();
                const windowHeight = getHeightByCurrentState();
                window.electronAPI.resizeWindow(windowWidth, windowHeight);

                setTimeout(() => {
                    isResizing = false;
                }, 100);
            }
        };

        // When currentInsight becomes null, add a small delay to ensure DOM has updated
        // When it appears, update immediately
        const delay = currentInsight === null ? 50 : 0;

        let rafId: number | null = null;
        const timeoutId = setTimeout(() => {
            rafId = requestAnimationFrame(() => {
                // First: compute the constraint from DOM (updates ref synchronously).
                updateInsightsMaxListHeight();
                requestAnimationFrame(() => {
                    // Second: resize the window using the now-accurate ref value.
                    updateWindowSize();
                });
            });
        }, delay);

        // ResizeObserver: call both in the same RAF so the ref is already set when
        // updateWindowSize reads it — no second render cycle needed for correct sizing.
        const resizeObserver = new ResizeObserver(() => {
            requestAnimationFrame(() => {
                updateInsightsMaxListHeight(); // sets ref synchronously
                updateWindowSize();            // reads ref → correct height immediately
            });
        });
        if (containerRef.current) {
            resizeObserver.observe(containerRef.current);
        }
        if (mainContainerRef.current) {
            resizeObserver.observe(mainContainerRef.current);
        }
        // Its text re-wraps as the pill's width changes
        if (errorContainerRef.current) {
            resizeObserver.observe(errorContainerRef.current);
        }
        if (zipCodeDropdownRef.current) {
            resizeObserver.observe(zipCodeDropdownRef.current);
        }
        if (insightsLayoutRef.current) {
            resizeObserver.observe(insightsLayoutRef.current);
        }

        // The throttle can swallow the observer's last call of a shrink
        const mainContainer = mainContainerRef.current;
        const handleWidthTransitionEnd = (event: TransitionEvent) => {
            if (event.target === mainContainer && event.propertyName === 'width') updateWindowSize(true);
        };
        mainContainer?.addEventListener('transitionend', handleWidthTransitionEnd);

        return () => {
            clearTimeout(timeoutId);
            if (rafId) cancelAnimationFrame(rafId);
            resizeObserver.disconnect();
            mainContainer?.removeEventListener('transitionend', handleWidthTransitionEnd);
        };
    }, [currentInsight, leadType, insightsQueue, isCoachActive, coachFeature, isInsightsLayoutOpen, coachWindowError, isReconnecting, showSessionAutoStopped, currentfs, lpmamaTooltipHeight, isZipCodeValid, isZipDropdownOpen, isPulseEnabled, allResults, pulseError, isPulsePending, updateInsightsMaxListHeight]);

    /**
     * Handling auto opening of insights layout and unseen insights count for the notification dot
     */
    const handleLayoutVisibility = () => {
        if (!hasReceivedFirstInsight) {
            setHasReceivedFirstInsight(true);
            if (!isInsightsLayoutOpen) {
                setIsInsightsLayoutOpen(true);
            }
        } else {
            if (!isInsightsLayoutOpen) {
                incrementUnseenInsightsCount();
            }
        }
    }

	useEffect(() => {
		// Only set up listener when Cue is active
		if (!isCoachActive || coachFeature !== 'cue') return;

		if (!window.electron?.cue?.onInsight) {
			console.warn('⚠️ [CoachWindowMain] Electron cue.onInsight not available');
			return;
		}

		const unsubscribe = window.electron.cue.onInsight((insightData) => {
			const addInsight = useCoachWindowStore.getState().cue_addInsight;

			addInsight({
				message: insightData.message,
				priority: insightData.priority,
				appointmentBooked: insightData.appointmentBooked || false,
                id: insightData.id,
			});

            handleLayoutVisibility();
		});

		return () => {
			unsubscribe();
		};
    }, [isCoachActive, coachFeature, isInsightsLayoutOpen, hasReceivedFirstInsight]);

    useEffect(() => {
        if (!isCoachActive || coachFeature !== 'cue') return;
        if (!isSmartCaptureEnabled) return;
        if (!window.electron?.cue?.onSmartCapture) return;

        const unsubscribe = window.electron.cue.onSmartCapture((data) => {
            const updateSmartCapture = useCoachWindowStore.getState().cue_updateSmartCapture;
            updateSmartCapture(data);
            handleLayoutVisibility();
        });

        return () => { unsubscribe(); };
    }, [isCoachActive, coachFeature, isSmartCaptureEnabled, isInsightsLayoutOpen, hasReceivedFirstInsight]);

    useEffect(() => {
        if (!isCoachActive || coachFeature !== 'cue') return;
        if (!window.electron?.cue?.onLowUserAudio) return;

        const unsubscribe = window.electron.cue.onLowUserAudio(() => {
            useCoachWindowStore.setState({
                error: {
                    message:
                        "Sayso isn't receiving microphone audio yet. Check your input device, or wait a few seconds after stopping before starting again.",
                    severity: 'warning',
                },
            });
        });

        return () => {
            unsubscribe();
        };
    }, [isCoachActive, coachFeature]);

    /**
     * SAYSO-353: consumes the two halves of the mic-recovery state machine together (combined
     * after review: two near-identical effects for one state machine are easy to let drift out of
     * sync with each other).
     *
     * `cue-mic-recovery-failed` — the native mic route lost the microphone mid-session (e.g.
     * AirPods removed) and exhausted its ~30s backoff without recovering. Distinct from
     * onLowUserAudio above: that one is a session that never got audio and can plausibly fix
     * itself by waiting; this one already retried for ~30s and gave up, so the copy points at
     * Reset instead of suggesting the user wait. Deliberately unconditional (unlike the succeeded
     * clear below) — silent total audio loss is the one case that should always win over whatever
     * else is currently showing, even a more specific unrelated error.
     *
     * `cue-mic-recovery-succeeded` — native can self-heal on a later device change *after* the
     * banner above was already shown. Only clears `error` when it's still exactly the
     * mic-recovery-failed message, so this can't clobber a different, newer error that arrived in
     * between (e.g. a real connectivity failure from onError below).
     */
    useEffect(() => {
        if (!isCoachActive || coachFeature !== 'cue') return;

        const unsubscribeFns: Array<() => void> = [];

        if (window.electron?.cue?.onMicRecoveryFailed) {
            unsubscribeFns.push(window.electron.cue.onMicRecoveryFailed(() => {
                useCoachWindowStore.setState({ error: { message: MIC_RECOVERY_FAILED_MESSAGE } });
            }));
        }

        if (window.electron?.cue?.onMicRecoverySucceeded) {
            unsubscribeFns.push(window.electron.cue.onMicRecoverySucceeded(() => {
                if (useCoachWindowStore.getState().error?.message === MIC_RECOVERY_FAILED_MESSAGE) {
                    useCoachWindowStore.setState({ error: null });
                }
            }));
        }

        return () => {
            unsubscribeFns.forEach((unsubscribe) => unsubscribe());
        };
    }, [isCoachActive, coachFeature]);

    /**
     * Consumes `cue-error` (audioManager.ts:380). Until now nothing did, so a streaming
     * socket that died mid-session was silent (SAYSO-346).
     *
     * Scoped to a live session on purpose. A socket failure *at start* rejects
     * audioStreamer.start() as well, so the start itself already surfaces it — without
     * the isCoachStarting check the same failure would arrive twice.
     *
     * The every-attempt firing is why `notified` exists: websocketClient re-emits on each
     * reconnect, and the closure resets per session because this effect re-subscribes
     * when isCoachActive flips.
     */
    useEffect(() => {
        if (!isCoachActive || coachFeature !== 'cue') return;
        if (!window.electron?.cue?.onError) return;

        let notified = false;
        const unsubscribe = window.electron.cue.onError(() => {
            if (notified || useCoachWindowStore.getState().isCoachStarting) return;
            notified = true;
            // The only producer is a WebSocket failure, so the reason is always
            // connectivity — and the raw payload is an ENOTFOUND-class string that
            // means nothing to the user.
            useCoachWindowStore.setState({ error: { message: CUE_CONNECTIVITY_MESSAGE } });
        });

        return () => {
            unsubscribe();
        };
    }, [isCoachActive, coachFeature]);

    // Main hid this window because it was closed mid-start, and closes it once the start settles
    useEffect(() => {
        return window.electron?.ipcRenderer?.on('cue-cancel-start', () => {
            const { isCoachStarting, cue_handleStopCue } = useCoachWindowStore.getState();
            if (isCoachStarting) cue_handleStopCue().catch(reportCoachError);
        });
    }, []);

    useEffect(() => {
        if (!window.electron?.cue?.onAutoStop) {
            console.warn('⚠️ [CoachWindowMain] Electron cue.onAutoStop not available');
            return;
        }

        const unsubscribe = window.electron.cue.onAutoStop(async () => {
            setIsInsightsLayoutOpen(false);
            setSessionStoppedReason('inactivity');
            try {
                await handleStopCue();
            } catch (error) {
                reportCoachError(error);
            } finally {
                setShowSessionAutoStopped(true);
            }
        });

        return () => {
            unsubscribe();
        };
    }, [])

    useEffect(() => {
        if (!window.electron?.cue?.onSessionExpired) return;

        // The server only sends session_expired once the Redis session is gone, so
        // POST /cue/session/stop could only 404 — handleStopCue would surface
        // CUE_STOP_MESSAGE and a Sentry event for an expected close. Local teardown
        // releases capture without that call.
        const unsubscribe = window.electron.cue.onSessionExpired(async () => {
            Sentry.addBreadcrumb({
                category: 'cue.session',
                message: 'Server expired cue session',
                level: 'info',
                data: { sessionId: useCoachWindowStore.getState().sessionData?.sessionId },
            });
            setIsInsightsLayoutOpen(false);
            setSessionStoppedReason('expired');
            try {
                await useCoachWindowStore.getState().cue_handleLocalTeardown();
            } catch (error) {
                reportCoachError(error);
            } finally {
                setShowSessionAutoStopped(true);
            }
        });

        return () => {
            unsubscribe();
        };
    }, [])

    useEffect(() => {
        if (leadType && isCoachActive) {
            setShowSessionAutoStopped(false);
        }
    }, [isCoachActive, leadType]);

    // The market panel belongs to the session being reset; the input stays, disabled
    useEffect(() => {
        if (isResettingCueSession) setIsZipDropdownOpen(false);
    }, [isResettingCueSession]);

    useEffect(() => {
        if (!isGrowingFromPrompt) return;
        // Two frames: the prompt width has to be painted before it can transition
        let second = 0;
        const first = requestAnimationFrame(() => {
            second = requestAnimationFrame(() => setIsGrowingFromPrompt(false));
        });
        return () => {
            cancelAnimationFrame(first);
            cancelAnimationFrame(second);
        };
    }, [isGrowingFromPrompt]);
    
    useEffect(() => {
        if (!sessionData) {
            setZipCodeValue('');
            setIsZipDropdownOpen(false);
        }
    }, [sessionData])
    
    return (
        <div className={`coach-window${isBarWide ? ' coach-window--active' : ''}`} ref={containerRef}>
            {/* Always the in-call width: the window stays that wide before, during and
                after a call, and the bar grows and shrinks inside it, from its left edge.
                Resizing the window on a start waits for the mic to open, and cuts the
                bar off meanwhile (SAYSO-962). */}
            <div
                className="main-container active coach-width-probe"
                ref={widthProbeRef}
                aria-hidden="true"
            />
            <div
                className={[
                    'main-container coach-box-bubble',
                    isBarWide && 'active',
                    fromPrompt && 'was-prompt',
                    isGrowingFromPrompt && 'from-prompt',
                ].filter(Boolean).join(' ')}
                ref={mainContainerRef}
            >
                <CoachToolbar
                    onRequestStop={handleRequestStop}
                    onRequestReset={handleRequestReset}
                    isPulseEnabled={isPulseEnabled}
                    isEntering={isGrowingFromPrompt}
                    zipCodeValue={zipCodeValue}
                    setZipCodeValue={setZipCodeValue}
                    isZipDropdownOpen={isZipDropdownOpen}
                    setIsZipDropdownOpen={setIsZipDropdownOpen}
                />
            </div>

            {isReconnecting && coachFeature === 'cue' && leadType && (
                <CoachBanner
                    ref={errorContainerRef}
                    severity='warning'
                    icon='offline'
                    message="No internet connection — we'll reconnect automatically."
                />
            )}

            {!isReconnecting && coachWindowError && coachFeature === 'cue' && leadType && (
                <CoachBanner
                    ref={errorContainerRef}
                    title={coachWindowError.title}
                    message={coachWindowError.message}
                    severity={coachWindowError.severity}
                    icon={coachWindowError.icon}
                    action={coachWindowError.action === 'open-subscription' ? {
                        label: isOpeningSubscription ? 'Opening…' : 'Manage',
                        onClick: handleOpenSubscription,
                        disabled: isOpeningSubscription,
                    } : coachWindowError.action === 'sign-in' ? {
                        label: 'Sign in',
                        onClick: handleSignIn,
                    } : undefined}
                    onDismiss={clearError}
                />
            )}

            {isZipDropdownOpen && isZipCodeValid && isCoachActive && isPulseEnabled && (
                <ZipCodeDropdown
                    ref={zipCodeDropdownRef}
                    onClose={handleZipClose}
                    zipCodeValue={zipCodeValue}
                    allResults={allResults}
                    pulseError={pulseError}
                    isPending={isPulsePending}
                    onRetry={retryPulse}
                />
            )}
            
            {isInsightsLayoutOpen && isCoachActive && (
                <InsightsVerticalLayout
                    ref={insightsLayoutRef}
                    onLpmamaTooltipHeightChange={setLpmamaTooltipHeight}
                    maxListHeight={insightsListMaxHeight}
                />
            )}

            {showSessionAutoStopped && leadType && (
                <SessionStoppedDialog
                    setShowSessionAutoStopped={setShowSessionAutoStopped}
                    reason={sessionStoppedReason}
                    ref={sessionStoppedDialogRef}
                />
            )}
        </div>
    );
}
