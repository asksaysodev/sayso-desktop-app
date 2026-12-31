# Call audio stats

How much of the rep's mic audio each Cue call captured, and where the rest was
lost (SAYSO-737). Measured on every call, macOS and Windows, with echo
cancellation on or off. It only reports: nothing here changes the audio or
switches anything off.

When a call ends, the app logs one `[Cue] Call audio stats` line and saves the
same JSON in `coach_sessions.audio_stats`, through
`PUT /cue/session/:id/audio-stats`. The numbers are built in
`electron/audio/callAudioStats.ts`.

Calls under 5 seconds, and starts that failed before the mic opened, are not saved. A call that ends with a crash, offline, by
signing out or by quitting may be missing too, so a null column doesn't mean a
healthy call.

## Where audio can get lost

```
mic → Windows / macOS → capture → echo cancellation queue → app → server
          lost_before_app_s       lost_in_echo_queue_s   lost_in_delivery_s
```

## Fields

| Field | Meaning |
|---|---|
| `version` | Format of this report. Raise it when a field changes meaning |
| `platform` / `app_version` | `mac` or `windows` / desktop app version |
| `duration_s` | First mic audio to the stop, without time asleep |
| `audio_priority` | This call raised its audio threads' priority (below). null on macOS with echo cancellation off: there is no thread to raise |
| `mic.captured_pct` | Share of the call our capture code received from the computer |
| `mic.delivered_pct` | Share that reached the app. **The main number.** Under 90% on a call of 20 s or more sends the Sentry warning `[Cue] Mic audio was lost during the call` |
| `mic.worst_20s_pct` | Lowest share over any 20 seconds. Audio that arrived late doesn't count as lost. On macOS with echo cancellation on, it misses gaps filled with silence |
| `mic.lost_before_app_s` | Never reached our capture code: the capture thread was too slow, or Windows, macOS, the driver or the device dropped it |
| `mic.lost_in_echo_queue_s` | macOS only: the echo cancellation worker stalled and its queue filled |
| `mic.lost_in_delivery_s` | The app's main process was too busy to take it |
| `system.*` | The same two losses for the prospect's audio. There is no share, because system audio is not continuous. `lost_in_echo_queue_s` only affects echo removal: the prospect's transcript still gets that audio |
| `longest_freeze_ms` | Longest wait between two mic chunks |
| `echo` | null when echo cancellation was off |
| `echo.active_pct` / `removed_db` / `latency_ms` | Share of mic audio cleaned / echo removed / delay it added |
| `echo.worker_stall_ms` | Longest the worker went without running |
| `echo.output` | macOS: kind of output device. null on Windows |
| `capture_thread` | Windows only, else null: what the mic capture thread received |
| `capture_thread.longest_stall_ms` | Longest the thread went without running. Over 200 ms it loses audio. Loss *without* a long stall happened in Windows or the driver |
| `device.cpu_busy_pct` | How busy the whole computer was over the call |
| `device.free_ram_mb` | At the end of the call. macOS leaves out memory it can reclaim, so a low value there is normal |

Time asleep counts in none of these numbers.

On macOS with echo cancellation on, gaps of up to 1 second are filled with
silence to keep the timing right. That silence reaches the app, but it counts as
lost here (`mic_filled_ms` in the native `aec_stopped` line).

## Audio thread priority

Raising it might reduce lost audio on a busy computer, but nothing proves it
yet. So half of the sessions run with it, picked from the session id
(`electron/audio/audioPriority.ts`). The same computer gets calls both ways, and
`audio_priority` says which one each call was.

- **Windows:** the mic and system audio capture threads, and the echo
  cancellation worker on PCs with more than 2 logical cores. With 2 or fewer the
  worker stays at normal priority, so it doesn't take CPU time from the call
  itself.
- **macOS:** the echo cancellation worker. With echo cancellation off there is
  nothing to raise, so `audio_priority` is null and the call is in neither group.

`AUDIO_PRIORITY_ON=1` or `0` replaces the split in a dev run.

Compare the two groups:

```sql
SELECT audio_stats->>'platform' AS platform,
       audio_stats->>'audio_priority' AS priority,
       count(*) AS calls,
       round(avg((audio_stats->'mic'->>'delivered_pct')::numeric), 1) AS avg_delivered,
       count(*) FILTER (WHERE (audio_stats->'mic'->>'delivered_pct')::numeric < 90) AS calls_under_90
FROM coach_sessions
WHERE (audio_stats->>'duration_s')::numeric >= 60
  AND audio_stats->>'audio_priority' IS NOT NULL
GROUP BY 1, 2
ORDER BY 1, 2;
```
