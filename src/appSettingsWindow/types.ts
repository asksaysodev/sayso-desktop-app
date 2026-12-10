import { AccountStatus } from "@/types/user";

export type SettingsPanel = 'personal' | 'company' | 'files' | 'connections' | 'security' | 'coach';

export type MemberStatusFilterValue = AccountStatus;
export type MemberStatusFilter = { key: 'status'; value: MemberStatusFilterValue };
export type MemberActiveFilter = MemberStatusFilter;
export enum SettingsPanelEnum {
    PERSONAL = 'personal',
    COMPANY = 'company',
    FILES = 'files',
    CONNECTIONS = 'connections',
    SECURITY = 'security',
    COACH = 'coach'
}

export interface PostBufferTimeResponse {
    success: true;
    insight_buffer_time_ms: number;
}
export type AccessibilityFontSizeType = 's' | 'm' | 'l';
export interface GetCoachSettingsResponse {
    account_id: string;
    insight_buffer_time_ms: number;
    cue_mode: CueMode;
    auto_stop_delay_minutes: number;
    font_size: AccessibilityFontSizeType;
    default_playbook_id: string | null;
    open_last_used: boolean;
    pulse_enabled: boolean;
    // Absent until migration 050 runs (SAYSO-531); absent means true.
    call_detection_prompt_enabled?: boolean;
    // Absent from a server before SAYSO-738; absent means true.
    echo_cancellation_enabled?: boolean;
    playbook_order: string[];
}

export interface PostOpenLastUsedResponse {
    success: true;
    openLastUsed: boolean;
}

export interface PostPulseEnabledResponse {
    success: true;
    pulseEnabled: boolean;
}

export interface PostCallDetectionPromptEnabledResponse {
    success: true;
    callDetectionPromptEnabled: boolean;
}

export interface PostEchoCancellationEnabledResponse {
    success: true;
    echoCancellationEnabled: boolean;
}

export type CueMode = 'condensed' | 'full';

export interface PostAutoStopTimeDelayResponse {
    success: boolean;
    autoStopDelay: number
}