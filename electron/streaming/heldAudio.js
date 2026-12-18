// Audio captured while its connection isn't open yet, kept in order until it is (SAYSO-788).
// Holds converted audio (PCM16, 16 kHz, mono), so a limit in time is also a limit in memory.

const MAX_HELD_MS = 2 * 60 * 1000; // ~3.8 MB per speaker; the server holds the same at most
const BYTES_PER_MS = 32;

function createHeldAudio(maxMs = MAX_HELD_MS) {
  const maxBytes = maxMs * BYTES_PER_MS;
  let chunks = [];
  let bytes = 0;
  let droppedBytes = 0;

  return {
    /** Over the limit the oldest audio goes, so what's left still runs up to now. */
    push(chunk) {
      chunks.push(chunk);
      bytes += chunk.length;
      while (bytes > maxBytes) {
        const oldest = chunks.shift();
        bytes -= oldest.length;
        droppedBytes += oldest.length;
      }
    },

    /** Returns everything held and starts over. */
    take() {
      const held = {
        chunks,
        ms: Math.round(bytes / BYTES_PER_MS),
        droppedMs: Math.round(droppedBytes / BYTES_PER_MS)
      };
      chunks = [];
      bytes = 0;
      droppedBytes = 0;
      return held;
    }
  };
}

module.exports = { createHeldAudio, MAX_HELD_MS };
