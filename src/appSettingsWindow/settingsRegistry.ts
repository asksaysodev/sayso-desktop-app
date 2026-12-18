import { SidebarOptionType } from "./AppSettingsWindowApp";
import { IS_WINDOWS } from "@/utils/platform";

// Shared with GeneralSettings.tsx so the rendered row and this search index can't
// drift. Windows has no menu-bar tray: the equivalent surface is the taskbar
// notification area, and "your computer" avoids naming a Mac on a PC.
export const LAUNCH_AT_LOGIN_DESCRIPTION = IS_WINDOWS
    ? 'Automatically start Sayso in the taskbar when your computer starts'
    : 'Automatically start Sayso in the tray when your Mac starts';

export const MEETING_DETECTION_DESCRIPTION = 'Ask to launch Sayso when a call starts in your browser';

export const INSIGHT_ORDER_DESCRIPTION = 'Where a new insight appears in the Insights panel. Pinned insights stay at that same end.';

export const ECHO_CANCELLATION_DESCRIPTION = 'Removes the other person’s voice from your mic when you use speakers. If this is disabled, we recommend using Sayso with headphones.';

export interface SettingsRegistryEntry {
    id: string;
    label: string;
    description: string;
    keywords: string[];
    section: SidebarOptionType;
}

export const SETTINGS_REGISTRY: SettingsRegistryEntry[] = [
    // General
    {
        id: 'general-tab',
        label: 'General',
        description: 'General app settings',
        keywords: ['general', 'tab', 'app', 'settings'],
        section: 'general',
    },
    {
        id: 'launch-at-login',
        label: 'Launch at Login',
        description: LAUNCH_AT_LOGIN_DESCRIPTION,
        keywords: ['launch', 'login', 'startup', 'autostart', 'auto start', 'start', 'mac', 'windows', 'computer', 'tray', 'taskbar', 'general'],
        section: 'general',
    },
    {
        id: 'meeting-detection',
        label: 'Meeting detection',
        description: MEETING_DETECTION_DESCRIPTION,
        keywords: ['meeting', 'call', 'detection', 'detect', 'prompt', 'popup', 'widget', 'launch', 'browser', 'general'],
        section: 'general',
    },
    {
        id: 'auto-stop-time-delay',
        label: 'Auto Stop',
        description: 'How long after the call starts before Sayso automatically stops the session',
        keywords: ['auto stop', 'auto', 'stop', 'time', 'delay', 'session', 'end', 'timer', 'pause', 'general'],
        section: 'general',
    },
    // Cue
    {
        id: 'cue-mode',
        label: 'Mode',
        description: 'Choose how insights are displayed during your call',
        keywords: ['mode', 'display', 'insights', 'full', 'condensed', 'cue'],
        section: 'cue',
    },
    {
        id: 'insight-order',
        label: 'Newest insight',
        description: INSIGHT_ORDER_DESCRIPTION,
        keywords: ['newest', 'insight', 'insights', 'order', 'sort', 'top', 'bottom', 'reverse', 'first', 'last', 'list', 'cue'],
        section: 'cue',
    },
    {
        id: 'cue-buffer-time',
        label: 'Buffer Time',
        description: 'How long to wait after the call starts before Sayso begins showing insights',
        keywords: ['buffer', 'time', 'delay', 'wait', 'start', 'insights', 'cue'],
        section: 'cue',
    },
    // Audio
    {
        id: 'echo-cancellation',
        label: 'Echo cancellation',
        description: ECHO_CANCELLATION_DESCRIPTION,
        keywords: ['echo', 'cancellation', 'cancel', 'audio', 'mic', 'microphone', 'speakers', 'headset', 'headphones', 'choppy', 'lag', 'feedback', 'performance'],
        section: 'audio',
    },
    // Scripts
    // {
    //     id: 'scripts-active',
    //     label: 'Active',
    //     description: 'Enable or disable script guidance during your call.',
    //     keywords: ['active', 'enable', 'disable', 'script', 'toggle', 'on', 'off'],
    //     section: 'scripts',
    // },
    // {
    //     id: 'scripts-script',
    //     label: 'Script',
    //     description: 'Choose which script to use during your call.',
    //     keywords: ['script', 'select', 'choose', 'call', 'guidance'],
    //     section: 'scripts',
    // },

    // Accessibility
    {
        id: 'accessibility-settings',
        label: 'Accessibility',
        description: 'Choose the font size to use',
        keywords: ['accessibility', 'font', 'size', 'adjust', 'scale', 'small','medium', 'large'],
        section: 'accessibility',
    },
    // Playbooks
    {
        id: 'playbooks-upload',
        label: 'Upload',
        description: 'Upload a new playbook (PDF, DOCX, TXT)',
        keywords: ['playbook', 'playbooks', 'upload', 'add', 'new', 'file', 'drop', 'browse', 'pdf', 'docx', 'txt', 'alias', 'script', 'scripts'],
        section: 'playbooks',
    },
    {
        id: 'playbooks-scripts',
        label: 'Scripts',
        description: 'Browse, refresh, and delete your playbooks',
        keywords: ['playbook', 'playbooks', 'scripts', 'list', 'manage', 'refresh', 'delete', 'remove'],
        section: 'playbooks',
    },
    // Pulse
    {
        id: 'pulse-settings',
        label: 'Pulse',
        description: 'Show real-time market data in the Coach widget during your calls',
        keywords: ['pulse', 'market', 'data', 'enable', 'disable', 'toggle'],
        section: 'pulse',
    },
    // Software Update
    {
        id: 'software-update',
        label: 'Software Update',
        description: 'Check for and install Sayso updates',
        keywords: ['update', 'software', 'version', 'install', 'upgrade', 'download', 'new version'],
        section: 'software-update',
    },
];

export function searchSettings(query: string): SettingsRegistryEntry[] {
    const q = query.toLowerCase().trim();
    if (!q) return [];

    return SETTINGS_REGISTRY.filter(entry =>
        entry.label.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        entry.keywords.some(k => k.includes(q))
    );
}
