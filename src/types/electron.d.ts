/**
 * Type definitions for Electron IPC bridge
 * These types match the API exposed in electron/preload.js
 */

import { UpdateState } from './update';
import { PermissionsCheckResult } from './permissions';
import type { CueConnectRequest, CueStartFailedReport, CueStartRequestTiming } from '../../electron/shared/cueStartTiming';

export interface ElectronIpcRenderer {
  invoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>;
  on: (channel: string, callback: (data: unknown) => void) => () => void;
  send: (channel: string, ...args: unknown[]) => void;
  removeAllListeners: (channel: string) => void;
  // No off(): preload's `on` registers an internal wrapper, so it could never
  // match the caller's callback. Use the disposer `on` returns. SAYSO-338.
}

export interface CueStatusData {
  status: 'connecting' | 'connected' | 'disconnected' | 'error';
  message?: string;
  stream?: string;
}

export interface CueInsightData {
  insight: string;
  timestamp: number;
  message: string;
  priority: number;
  appointmentBooked: boolean;
  id: string;
}

export interface CueErrorData {
  error: string;
  stream?: string;
  code?: string;
}

export interface CueResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface CueLowUserAudioData {
  sessionId: string;
}

export interface CueSmartCaptureItem {
  topic: string;
  content: string;
}

export interface CueAPI {
  record: (request: CueStartRequestTiming) => Promise<void>;
  start: (request: CueConnectRequest) => Promise<CueResult>;
  startFailed: (report: CueStartFailedReport) => Promise<void>;
  stop: () => Promise<boolean>;
  onStatus: (callback: (data: CueStatusData) => void) => () => void;
  onInsight: (callback: (data: CueInsightData) => void) => () => void;
  onError: (callback: (data: CueErrorData) => void) => () => void;
  onAutoStop: (callback: (data: unknown) => void) => () => void;
  onSessionExpired: (callback: (data: unknown) => void) => () => void;
  onLowUserAudio: (callback: (data: CueLowUserAudioData) => void) => () => void;
  /** Each side's voice level, 0 to 1, about 15 times a second while audio arrives (SAYSO-811). */
  onAudioLevels: (callback: (levels: { user: number; prospect: number }) => void) => () => void;
  onMicRecoveryFailed: (callback: () => void) => () => void;
  onMicRecoverySucceeded: (callback: () => void) => () => void;
  onSmartCapture: (callback: (data: CueSmartCaptureItem[]) => void) => () => void;
}


export interface PermissionsAPI {
  check: () => Promise<PermissionsCheckResult>;
  requestMic: () => Promise<{ mic: boolean; action: string; error?: string }>;
  checkScreen: () => Promise<boolean>;
  requestScreen: () => Promise<'granted' | 'denied' | 'not-determined' | 'unknown' | null>;
  openScreenSettings: () => Promise<void>;
  complete: () => Promise<{ error?: string } | void>;
  getFlag: () => Promise<boolean>;
}

export interface AutoUpdaterAPI {
  onUpdateCheckComplete: (callback: () => void) => () => void;
}

export interface UpdateAPI {
  getState: () => Promise<UpdateState>;
  onStateChanged: (callback: (state: UpdateState) => void) => () => void;
  startDownload: () => void;
  dismiss: () => void;
  checkForUpdates: () => void;
}

export interface AppAPI {
  getVersion: () => Promise<string>;
}

export interface AppSettingsAPI {
  openUpdateTab: () => void;
}

export interface ElectronBridge {
  ipcRenderer: ElectronIpcRenderer;
  openExternal: (url: string) => void;
  /** Opens the web app in the browser with the user already signed in (SAYSO-433), on the dashboard unless a page is named. */
  openWebApp: (page?: 'subscription') => Promise<void>;
  cue: CueAPI;
  permissions: PermissionsAPI;
  autoUpdater: AutoUpdaterAPI;
  update: UpdateAPI;
  app: AppAPI;
  appSettings: AppSettingsAPI;
}

export interface PlaybookWindowAPI {
  getWindowPosition: () => Promise<[number, number]>;
  setWindowPosition: (x: number, y: number) => void;
  /** Bottom-right handle drag (SAYSO-646): main reads the cursor and sizes the window. */
  resizeStart: () => void;
  resizeMove: () => void;
  resizeEnd: () => void;
}

export interface ElectronAPIBridge {
  resizeWindow: (width: number, height: number) => void;
  closeCoachWindow: () => void;
  getCoachWorkAreaBottom: () => Promise<number | null>;
  getWindowPosition: () => Promise<[number, number]>;
  setWindowPosition: (x: number, y: number) => void;
  playbook: PlaybookWindowAPI;
}

export interface SaysoBridge {
  indexHtmlPath: string;
  /** `process.platform` from main. Read it through `src/utils/platform.ts`, not directly. */
  platform: string;
}

// Extend the global Window interface
declare global {
  interface Window {
    electron?: ElectronBridge;
    electronAPI?: ElectronAPIBridge;
    sayso?: SaysoBridge;
    debugStorage?: () => void;
  }
}

export {};
