// The voice bars that replace the call timer (SAYSO-811): Regular weight (9 bars,
// 4px wide, in a 64 × 26px box) with the Natural movement, as picked in the
// mockup. Both voices share the same bars: you in white at 0.9, the prospect in
// white at 0.65. In silence the bars rest as dots. Import-free so test/ can
// load it directly.

export const VOICE_BAR_COUNT = 9;
export const VOICE_BAR_WIDTH = 4;
export const VOICE_BOX_HEIGHT = 26;

const YOU_OPACITY = 0.9;
const PROSPECT_OPACITY = 0.65;

/** Below this, summed over both sides, the bars count as resting dots. */
export const VOICE_REST_THRESHOLD = 0.08;

/** 0 to 1: a loose hill that wanders around the middle, while each bar still
 *  moves a little on its own. n is the bar, x its place from -1 to 1, side 0 is
 *  you and 1 the prospect, t the time in ms. The sine speeds don't divide into
 *  each other, so the pattern doesn't visibly repeat. */
export function naturalShape(n: number, x: number, side: number, t: number): number {
    const p = 0.3 * Math.sin(t / 690 + side * 2) + 0.2 * Math.sin(t / 410 + side);
    return Math.exp(-1.1 * (x - p) ** 2)
        * (0.66 + 0.2 * Math.sin(t / 190 - Math.abs(x - p) * 2.4 + side) + 0.26 * Math.sin(t / 121 + n * 1.9 + side * 2) + 0.14 * Math.sin(t / 67 + n * 3.1))
        * (0.9 + 0.16 * Math.sin(t / 530 + side * 3));
}

export interface VoiceBarsFrame {
    /** Height of each bar, in px at size S, for you and for the prospect. */
    you: number[];
    prospect: number[];
    youOpacity: number;
    prospectOpacity: number;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** One frame of the bars for the two levels (you, prospect), each 0 to 1. */
export function voiceBarsFrame(youLevel: number, prospectLevel: number, t: number): VoiceBarsFrame {
    // Whoever isn't talking fades out. With nobody talking, your white dots stay.
    const prospectShown = Math.min(1, prospectLevel * 3);
    const youTalking = Math.min(1, youLevel * 3);
    const youShown = Math.max(youTalking, (1 - prospectShown) * (1 - youTalking));
    const mid = (VOICE_BAR_COUNT - 1) / 2;
    const you: number[] = [];
    const prospect: number[] = [];
    for (let n = 0; n < VOICE_BAR_COUNT; n++) {
        const x = (n - mid) / mid;
        you.push(Math.max(VOICE_BAR_WIDTH, VOICE_BOX_HEIGHT * youLevel * clamp01(naturalShape(n, x, 0, t))));
        prospect.push(Math.max(VOICE_BAR_WIDTH, VOICE_BOX_HEIGHT * prospectLevel * clamp01(naturalShape(n, x, 1, t))));
    }
    return { you, prospect, youOpacity: youShown * YOU_OPACITY, prospectOpacity: prospectShown * PROSPECT_OPACITY };
}

/** Moves a shown level toward the latest one: quick to rise, slower to fall, so
 *  the bars follow speech without flickering. Per frame of about 16 ms. */
export function easeVoiceLevel(shown: number, target: number, frameMs: number): number {
    const rate = target > shown ? 0.35 : 0.12;
    const k = 1 - Math.pow(1 - rate, Math.max(0, frameMs) / 16.7);
    return shown + (target - shown) * k;
}
