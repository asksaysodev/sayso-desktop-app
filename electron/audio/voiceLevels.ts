// Voice levels for the coach widget's voice bars (SAYSO-811). Import-free so
// test/ can load it directly.
//
// Capture callbacks note each block's RMS level; a timer takes the loudest of
// each side every tick and sends it to the widget. A tick with no block from
// either side sends nothing, which is how the widget tells "silence" (dots that
// beat) from "no audio arriving" (dots that stay still).

export type VoiceSide = 'user' | 'prospect';

export interface VoiceLevels {
    user: number;
    prospect: number;
}

/** Quieter than this shows as no voice: room noise and a quiet line. */
export const VOICE_FLOOR_DB = -50;
/** This loud or louder fills the bars. Normal speech sits around -30 to -15 dBFS. */
export const VOICE_FULL_DB = -18;

/** 0 to 1, from an RMS level in dBFS. */
export function voiceLevelFromDb(rmsDb: number): number {
    if (!Number.isFinite(rmsDb) || rmsDb <= VOICE_FLOOR_DB) return 0;
    if (rmsDb >= VOICE_FULL_DB) return 1;
    return (rmsDb - VOICE_FLOOR_DB) / (VOICE_FULL_DB - VOICE_FLOOR_DB);
}

export class VoiceLevelMeter {
    private levels: VoiceLevels = { user: 0, prospect: 0 };
    private heard = false;

    note(side: VoiceSide, rmsDb: number): void {
        this.heard = true;
        const level = voiceLevelFromDb(rmsDb);
        if (level > this.levels[side]) this.levels[side] = level;
    }

    /** The loudest level of each side since the last take, or null if no audio arrived. */
    take(): VoiceLevels | null {
        if (!this.heard) return null;
        const levels = this.levels;
        this.levels = { user: 0, prospect: 0 };
        this.heard = false;
        return levels;
    }

    reset(): void {
        this.levels = { user: 0, prospect: 0 };
        this.heard = false;
    }
}
