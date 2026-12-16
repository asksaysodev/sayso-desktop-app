// Audio capture numbers for one Cue call (SAYSO-737): how much of the rep's mic audio we captured,
// and where the rest was lost. Saved on the session as coach_sessions.audio_stats (server migration
// 076). Field by field: docs/CALL_AUDIO_STATS.md.
//
// Pure, no electron or Sentry, so test/callAudioStats.test.mts can replay a call. It only counts:
// nothing here changes the audio.

const WINDOW_SECONDS = 20;
const LOST_AUDIO_MIN_CALL_S = 20;
const LOST_AUDIO_PCT = 90;
const MISSED_WAKE_MS = 60_000;
const ASLEEP_MIC_MAX_GAP_MS = 5_000;

export interface CallAudioDetails {
  platform: 'mac' | 'windows';
  appVersion: string;
  audioPriority: boolean;
  echo: { activePercent: number | null; reductionDb: number | null; addedLatencyMs: number | null } | null;
  device: {
    cpu: string | null;
    cores: number | null;
    ramMb: number;
    freeRamMb: number;
    cpuBusyPct: number | null;
  };
}

export type CallAudioStats = ReturnType<ReturnType<typeof createCallAudioTracker>['build']>;

const round1 = (n: number) => Math.round(n * 10) / 10;
const seconds = (ms: number) => round1(Math.max(0, ms) / 1000);
const percent = (part: number, whole: number) => (whole > 0 ? round1(Math.min(100, Math.max(0, (part / whole) * 100))) : null);

function parseEvent(event: string) {
  const [name, ...tokens] = event.split(' ');
  const fields = new Map(tokens.map((token) => token.split('=', 2) as [string, string]));
  return {
    name,
    text: (key: string) => fields.get(key) ?? null,
    number: (key: string) => {
      const value = Number(fields.get(key) ?? 0);
      return Number.isFinite(value) ? value : 0;
    },
  };
}

/** Totals of one echo cancellation run, from its `aec_stats` / `aec_stopped` line. */
const noEchoTotals = () => ({ micFilledMs: 0, micDroppedMs: 0, systemDroppedMs: 0, systemDroppedPackets: 0 });

function newCall() {
  return {
    micOpenedAtMs: null as number | null,
    stoppedAtMs: null as number | null,
    firstMicAtMs: null as number | null,
    lastMicAtMs: 0,
    asleepSinceMs: null as number | null,
    sleptMs: 0,
    /** Mic chunks arriving while we believe the computer is asleep: first and last of the run. */
    asleepMicSinceMs: null as number | null,
    asleepMicLastMs: 0,
    micMs: 0,
    micChunks: 0,
    systemMs: 0,
    systemChunks: 0,
    longestFreezeMs: 0,
    /** Mic audio delivered by the end of each second since the first chunk. */
    micMsBySecond: [] as number[],
    micOverflowChunks: 0,
    systemOverflowChunks: 0,
    echoTotals: noEchoTotals(),
    echoLive: noEchoTotals(),
    workerStallMs: null as number | null,
    output: null as string | null,
    echoWorkerStarted: false,
    priorityUnavailable: false,
    capture: null as null | { capturedMs: number; gaps: number; gapMs: number; discontinuities: number; pollGapMs: number },
  };
}

/** Lowest share of mic audio delivered over any 20 seconds. Audio that arrived late is not lost:
 *  a second only counts as lost if the total never caught up with it later. */
function worstWindowPercent(micMsBySecond: number[], callSeconds: number): number | null {
  if (callSeconds < WINDOW_SECONDS) return null;
  const lostBy: number[] = new Array(callSeconds);
  let lowest = Infinity;
  for (let s = callSeconds - 1; s >= 0; s--) {
    lowest = Math.min(lowest, (s + 1) * 1000 - micMsBySecond[s]);
    lostBy[s] = Math.max(0, lowest);
  }
  let worst = 0;
  for (let s = WINDOW_SECONDS - 1; s < callSeconds; s++) {
    worst = Math.max(worst, lostBy[s] - (lostBy[s - WINDOW_SECONDS] ?? 0));
  }
  return percent(WINDOW_SECONDS * 1000 - worst, WINDOW_SECONDS * 1000);
}

export function createCallAudioTracker() {
  let call = newCall();

  /** Time the computer was asleep is not part of the call. */
  const awake = (nowMs: number) =>
    nowMs - call.sleptMs - (call.asleepSinceMs !== null ? nowMs - call.asleepSinceMs : 0);

  const fillSeconds = (count: number) => {
    const bySecond = call.micMsBySecond;
    while (bySecond.length < count) bySecond.push(bySecond[bySecond.length - 1] ?? 0);
  };

  return {
    reset(): void {
      call = newCall();
    },

    /** The mic is open. From here a mic that delivers nothing is lost audio; before it, the call was
     *  still connecting. */
    micOpened(nowMs: number): void {
      call.micOpenedAtMs ??= awake(nowMs);
    },

    /** False for a start that failed or was canceled first: there is nothing to report. */
    hadMic(): boolean {
      return call.micOpenedAtMs !== null || call.firstMicAtMs !== null;
    },

    /** The first call wins: teardown follows the stop, and must not count as lost audio. */
    stop(nowMs: number): void {
      call.stoppedAtMs ??= awake(nowMs);
    },

    sleep(nowMs: number): void {
      call.asleepSinceMs ??= nowMs;
    },

    wake(nowMs: number): void {
      if (call.asleepSinceMs === null) return;
      call.sleptMs += nowMs - call.asleepSinceMs;
      call.asleepSinceMs = null;
      call.asleepMicSinceMs = null;
    },

    onMicChunk(durationMs: number, nowMs: number): void {
      if (call.stoppedAtMs !== null) return;
      if (call.asleepSinceMs !== null) {
        // The clock is stopped, so this audio doesn't count either. Steady audio for this long means
        // the computer is awake and the OS never said so; a dark wake is shorter.
        if (call.asleepMicSinceMs === null || nowMs - call.asleepMicLastMs > ASLEEP_MIC_MAX_GAP_MS) {
          call.asleepMicSinceMs = nowMs;
        }
        call.asleepMicLastMs = nowMs;
        if (nowMs - call.asleepMicSinceMs >= MISSED_WAKE_MS) this.wake(nowMs);
        return;
      }
      const now = awake(nowMs);
      if (call.firstMicAtMs === null) call.firstMicAtMs = now;
      else call.longestFreezeMs = Math.max(call.longestFreezeMs, now - call.lastMicAtMs);
      call.lastMicAtMs = now;
      call.micChunks += 1;
      const second = Math.max(0, Math.floor((now - call.firstMicAtMs) / 1000));
      fillSeconds(second + 1);
      call.micMs += durationMs;
      call.micMsBySecond[call.micMsBySecond.length - 1] = call.micMs;
    },

    onSystemChunk(durationMs: number): void {
      if (call.stoppedAtMs !== null) return;
      call.systemChunks += 1;
      call.systemMs += durationMs;
    },

    /** Feed every native lifecycle event; the ones it doesn't know are ignored. */
    onEvent(event: string): void {
      const { name, text, number } = parseEvent(event);
      switch (name) {
        // Audio the app was too slow to take from the native module: Windows, then macOS.
        case 'microphone_queue_overflow':
          call.micOverflowChunks += number('dropped');
          return;
        case 'system_audio_queue_overflow':
          call.systemOverflowChunks += number('dropped');
          return;
        case 'audio_pipe_closed':
          if (text('pipe') === 'mic') call.micOverflowChunks += number('overflow_dropped');
          else call.systemOverflowChunks += number('overflow_dropped');
          return;
        case 'audio_priority_unavailable':
          call.priorityUnavailable = true;
          return;
        // Windows: one per capture stream, so a mic restart adds another.
        case 'capture_stats': {
          if (text('path') !== 'mic') return;
          const total = call.capture ?? { capturedMs: 0, gaps: 0, gapMs: 0, discontinuities: 0, pollGapMs: 0 };
          call.capture = {
            capturedMs: total.capturedMs + number('captured_ms'),
            gaps: total.gaps + number('gaps'),
            gapMs: total.gapMs + number('gap_ms'),
            discontinuities: total.discontinuities + number('discontinuities'),
            pollGapMs: Math.max(total.pollGapMs, number('poll_gap_ms_max')),
          };
          return;
        }
        case 'aec_started':
          call.echoWorkerStarted = true;
          call.output = text('output') ?? call.output;
          return;
        case 'echo_state':
          call.output = text('output') ?? call.output;
          return;
        case 'aec_stats':
        case 'aec_stopped': {
          const run = {
            micFilledMs: number('mic_filled_ms'),
            micDroppedMs: number('mic_dropped_ms'),
            systemDroppedMs: number('system_dropped_ms'),
            // Windows counts packets only. Its mic packets are never lost here: the capture thread
            // delivers the ones the queue can't take.
            systemDroppedPackets: text('system_dropped_ms') === null ? number('system_dropped') : 0,
          };
          if (text('worker_stall_ms_max') !== null) {
            call.workerStallMs = Math.max(call.workerStallMs ?? 0, number('worker_stall_ms_max'));
          }
          if (name === 'aec_stats') {
            call.echoLive = run;
            return;
          }
          call.echoLive = noEchoTotals();
          for (const key of Object.keys(run) as (keyof typeof run)[]) call.echoTotals[key] += run[key];
          return;
        }
      }
    },

    build(details: CallAudioDetails) {
      const startMs = call.firstMicAtMs ?? call.micOpenedAtMs ?? 0;
      // macOS raises only the echo cancellation worker. Without one, the call is in neither group.
      const priorityApplies = details.platform === 'windows' || call.echoWorkerStarted;
      const durationMs = Math.max(0, (call.stoppedAtMs ?? startMs) - startMs);
      const callSeconds = Math.floor(durationMs / 1000);
      fillSeconds(callSeconds);

      const echo = (key: keyof ReturnType<typeof noEchoTotals>) => call.echoTotals[key] + call.echoLive[key];
      const micChunkMs = call.micChunks > 0 ? call.micMs / call.micChunks : 0;
      const systemChunkMs = call.systemChunks > 0 ? call.systemMs / call.systemChunks : 0;
      // macOS puts silence where mic audio is missing: the app received it, the mic never did.
      const deliveredMs = call.micMs - echo('micFilledMs');
      const lostInDeliveryMs = call.micOverflowChunks * micChunkMs;
      const lostInEchoQueueMs = echo('micDroppedMs');
      const capturedMs = deliveredMs + lostInDeliveryMs + lostInEchoQueueMs;

      return {
        version: 1,
        platform: details.platform,
        app_version: details.appVersion,
        duration_s: seconds(durationMs),
        audio_priority: priorityApplies ? details.audioPriority && !call.priorityUnavailable : null,
        mic: {
          captured_pct: percent(capturedMs, durationMs),
          delivered_pct: percent(deliveredMs, durationMs),
          worst_20s_pct: worstWindowPercent(call.micMsBySecond, callSeconds),
          lost_before_app_s: seconds(durationMs - capturedMs),
          lost_in_echo_queue_s: seconds(lostInEchoQueueMs),
          lost_in_delivery_s: seconds(lostInDeliveryMs),
        },
        system: {
          lost_in_echo_queue_s: seconds(echo('systemDroppedMs') + echo('systemDroppedPackets') * systemChunkMs),
          lost_in_delivery_s: seconds(call.systemOverflowChunks * systemChunkMs),
        },
        longest_freeze_ms: Math.round(call.longestFreezeMs),
        echo: details.echo && {
          active_pct: details.echo.activePercent,
          removed_db: details.echo.reductionDb,
          latency_ms: details.echo.addedLatencyMs,
          worker_stall_ms: call.workerStallMs,
          output: call.output,
        },
        capture_thread: call.capture && {
          captured_s: seconds(call.capture.capturedMs),
          gaps: call.capture.gaps,
          gap_s: seconds(call.capture.gapMs),
          discontinuities: call.capture.discontinuities,
          longest_stall_ms: call.capture.pollGapMs,
        },
        device: {
          cpu: details.device.cpu,
          cores: details.device.cores,
          ram_mb: details.device.ramMb,
          free_ram_mb: details.device.freeRamMb,
          cpu_busy_pct: details.device.cpuBusyPct,
        },
      };
    },
  };
}

/** Worth a Sentry warning: the app received too little of the mic. A short call proves nothing. */
export function lostMicAudio(stats: CallAudioStats): boolean {
  return stats.duration_s >= LOST_AUDIO_MIN_CALL_S && stats.mic.delivered_pct !== null && stats.mic.delivered_pct < LOST_AUDIO_PCT;
}

export interface CpuTimes {
  idle: number;
  total: number;
}

/** Sum of os.cpus() times, all cores. */
export function sumCpuTimes(cpus: { times: Record<string, number> }[]): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    for (const value of Object.values(times)) total += value;
  }
  return { idle, total };
}

/** How busy the whole computer was between two readings, 0–100. */
export function cpuBusyPercent(before: CpuTimes | null, after: CpuTimes): number | null {
  if (!before || after.total <= before.total) return null;
  return percent(after.total - before.total - (after.idle - before.idle), after.total - before.total);
}
