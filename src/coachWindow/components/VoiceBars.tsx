import { useEffect, useRef, useState } from 'react';
import { easeVoiceLevel, voiceBarsFrame, VOICE_BAR_COUNT, VOICE_REST_THRESHOLD } from '../helpers/voiceBars';

// How long after the last level message audio still counts as arriving. Main
// sends about 15 a second while it arrives, and none when it doesn't.
const ARRIVING_MS = 500;

const MID = (VOICE_BAR_COUNT - 1) / 2;
// The resting dots beat from the middle out
const BEAT_DELAYS = Array.from({ length: VOICE_BAR_COUNT }, (_, n) => Math.abs(n - MID) * 1.6);

// The "ready" sequence, CoachToolbar.css: the middle dot's green pulse, then the
// wave out to the last bar (its delay is WAVE_DELAY_MS + RING_STEP_MS per bar from
// the middle, and it runs WAVE_MS). Keep these in step with the CSS.
const WAVE_DELAY_MS = 200;
const RING_STEP_MS = 40;
const WAVE_MS = 340;
const READY_MS = WAVE_DELAY_MS + MID * RING_STEP_MS + WAVE_MS;

/**
 * - loading: the session is starting (also on Reset): one orange dot, beating
 * - ready: it's up: the dot pulses green, then a wave spreads out into the bars,
 *   green fading to their white
 * - running: the bars follow the voices
 */
type Phase = 'off' | 'loading' | 'ready' | 'running';

const prefersCalm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Both voices on the same bars, in place of the call timer (SAYSO-811). Painted
 *  straight to the DOM every frame, so a level update never re-renders React.
 *  Starting, they also say when the call is ready. */
export default function VoiceBars({ live, loading }: { live: boolean; loading: boolean }) {
    const waveRef = useRef<HTMLDivElement | null>(null);
    const [phase, setPhase] = useState<Phase>('off');

    useEffect(() => {
        if (!live) setPhase('off');
        else if (loading) setPhase('loading');
        // Only a start that was seen loading says "ready"
        else setPhase(p => (p === 'loading' ? 'ready' : p === 'off' ? 'running' : p));
    }, [live, loading]);

    useEffect(() => {
        if (phase !== 'ready') return;
        const timer = setTimeout(() => setPhase('running'), prefersCalm() ? 0 : READY_MS);
        return () => clearTimeout(timer);
    }, [phase]);

    const running = phase === 'running';

    useEffect(() => {
        const wave = waveRef.current;
        if (!running || !wave) return;

        const target = { you: 0, prospect: 0 };
        let lastLevelsAt = -Infinity;
        const unsubscribe = window.electron?.cue?.onAudioLevels?.((levels) => {
            target.you = levels.user;
            target.prospect = levels.prospect;
            lastLevelsAt = performance.now();
        });

        const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
        const you = Array.from(wave.querySelectorAll<HTMLElement>('.cw-wave__you'));
        const prospect = Array.from(wave.querySelectorAll<HTMLElement>('.cw-wave__prospect'));
        let shownYou = 0;
        let shownProspect = 0;
        let previous = performance.now();
        let raf = 0;

        const paint = (now: number) => {
            const arriving = now - lastLevelsAt < ARRIVING_MS;
            const still = calm.matches;
            const frameMs = now - previous;
            previous = now;
            shownYou = still ? (arriving ? target.you : 0) : easeVoiceLevel(shownYou, arriving ? target.you : 0, frameMs);
            shownProspect = still ? (arriving ? target.prospect : 0) : easeVoiceLevel(shownProspect, arriving ? target.prospect : 0, frameMs);

            const frame = voiceBarsFrame(shownYou, shownProspect, still ? 0 : now);
            for (let n = 0; n < VOICE_BAR_COUNT; n++) {
                const y = frame.you[n];
                const p = frame.prospect[n];
                you[n].style.height = `calc(${y.toFixed(1)} * var(--cw-u))`;
                prospect[n].style.height = `calc(${p.toFixed(1)} * var(--cw-u))`;
                // The shorter one sits on top, so both stay visible
                you[n].style.zIndex = y < p ? '1' : '0';
                prospect[n].style.zIndex = y < p ? '0' : '1';
                you[n].style.opacity = String(frame.youOpacity);
                prospect[n].style.opacity = String(frame.prospectOpacity);
            }
            // The dots beat only while audio is really arriving
            wave.classList.toggle('cw-wave--rest', arriving && shownYou + shownProspect < VOICE_REST_THRESHOLD);
            raf = requestAnimationFrame(paint);
        };
        raf = requestAnimationFrame(paint);

        return () => {
            cancelAnimationFrame(raf);
            unsubscribe?.();
            wave.classList.remove('cw-wave--rest');
            // Back to the stylesheet, which draws the loading and ready phases
            for (const bar of [...you, ...prospect]) {
                bar.style.removeProperty('height');
                bar.style.removeProperty('z-index');
                bar.style.removeProperty('opacity');
            }
        };
    }, [running]);

    return (
        <div
            className={`cw-wave${phase === 'loading' || phase === 'ready' ? ` cw-wave--${phase}` : ''}`}
            ref={waveRef}
            role="status"
            aria-label={phase === 'loading' ? 'Connecting' : phase === 'off' ? undefined : 'Ready'}
        >
            {BEAT_DELAYS.map((delay, n) => (
                <i
                    key={n}
                    className={n === MID ? 'cw-wave__mid' : undefined}
                    style={{ '--d': delay, '--r': Math.abs(n - MID) } as React.CSSProperties}
                >
                    <b className="cw-wave__prospect" />
                    <b className="cw-wave__you" />
                </i>
            ))}
        </div>
    );
}
