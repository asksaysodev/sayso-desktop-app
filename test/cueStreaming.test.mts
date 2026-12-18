// The real streamer and sockets against a local server whose handshakes can stall (SAYSO-788).
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);

// The streaming files require the compiled `.js` next to each `.ts`, which CI doesn't build.
registerHooks({
  resolve: (specifier, context, next) => next(specifier === '../utils/transientErrors' ? `${specifier}.ts` : specifier, context),
});

// Electron-only; nothing under test depends on what it does.
const sentryPath = require.resolve('@sentry/electron/main');
require.cache[sentryPath] = { id: sentryPath, filename: sentryPath, loaded: true, exports: { withScope() {}, captureException() {}, captureMessage() {} } } as any;

const { WebSocketServer } = require('ws');
const { AudioStreamer } = require('../electron/streaming/audioStreamer.js');
const { createHeldAudio } = require('../electron/streaming/heldAudio.js');
const { CONNECTION_CONFIG } = require('../electron/streaming/streamingConfig.js');

type Speaker = 'user' | 'prospect';
const FORMAT = { sampleRate: 16000, channels: 1, bitDepth: 16, isFloat: false };
const CHUNK_SAMPLES = 1600; // 100 ms, sent as one chunk

/** How long each handshake takes, per speaker, in the order they're asked for. */
let handshakesMs: Record<Speaker, number[]>;
let received: Record<Speaker, number[]>;
let dials: Record<Speaker, number>;
/** The `dial` number each handshake carried, in the order they arrived. */
let dialNumbers: Record<Speaker, number[]>;

const sockets = new WebSocketServer({ noServer: true });
const server = createServer();
const speakerOf = (request: IncomingMessage) => (request.url!.includes('/stream/user') ? 'user' : 'prospect') as Speaker;
server.on('upgrade', async (request, socket, head) => {
  socket.on('error', () => {});
  const speaker = speakerOf(request);
  dials[speaker] += 1;
  dialNumbers[speaker].push(Number(new URL(request.url!, 'http://x').searchParams.get('dial')));
  await sleep(handshakesMs[speaker].shift() ?? 0);
  if (socket.destroyed) return;
  sockets.handleUpgrade(request, socket, head, (ws: any) => {
    ws.on('message', (data: Buffer, isBinary: boolean) => { if (isBinary) received[speaker].push(data.readInt16LE(0)); });
  });
});
await new Promise<void>((resolve) => server.listen(0, resolve));
process.env.VITE_BACKEND_BASE_URL = `http://localhost:${(server.address() as AddressInfo).port}`;
after(() => server.close());

beforeEach(() => {
  handshakesMs = { user: [], prospect: [] };
  received = { user: [], prospect: [] };
  dials = { user: 0, prospect: 0 };
  dialNumbers = { user: [], prospect: [] };
  CONNECTION_CONFIG.secondDialAfter = 2000;
});

/** 100 ms of audio that carries its own number. */
function numbered(n: number): Buffer {
  return Buffer.from(new Int16Array(CHUNK_SAMPLES).fill(n).buffer);
}

function record(streamer: any, from: number, to: number) {
  for (let n = from; n <= to; n++) {
    streamer.addUserAudio(numbered(n), FORMAT);
    streamer.addProspectAudio(numbered(n), FORMAT);
  }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const openSockets = () => [...sockets.clients].filter((ws: any) => ws.readyState === 1).length;

test('audio from before the session, while connecting and after arrives complete and in order', async () => {
  handshakesMs = { user: [150], prospect: [50] };
  const streamer = new AudioStreamer();
  record(streamer, 1, 100); // 10 s before the server even has the session
  const started = streamer.start('token', 'session');
  record(streamer, 101, 120);
  await started;
  record(streamer, 121, 130);
  await sleep(50);

  assert.deepEqual(received, { user: range(1, 130), prospect: range(1, 130) });
  assert.deepEqual(streamer.heldAtStartMs, { user: 12_000, prospect: 12_000 });
  await streamer.stop();
});

test('a stalled connection: the second one starts the session, and only one per speaker stays', async () => {
  CONNECTION_CONFIG.secondDialAfter = 50;
  handshakesMs = { user: [400, 0], prospect: [0] };
  const attempts: number[] = [];
  const streamer = new AudioStreamer({ onUserConnected: (n: number) => attempts.push(n) });
  record(streamer, 1, 5);
  const startedAt = Date.now();
  await streamer.start('token', 'session');
  assert.ok(Date.now() - startedAt < 300, 'waited for the stalled connection');
  await sleep(450); // past the stalled handshake

  assert.deepEqual(dials, { user: 2, prospect: 1 });
  // The server keeps the higher number, so the stalled first attempt can't take its place.
  assert.ok(dialNumbers.user[1] > dialNumbers.user[0], `dial numbers ${dialNumbers.user}`);
  assert.deepEqual(attempts, [2]);
  assert.equal(openSockets(), 2);
  assert.deepEqual(received.user, range(1, 5));
  await streamer.stop();
});

test('Stop while connecting: nothing is ever sent, and no connection is left', async () => {
  handshakesMs = { user: [100], prospect: [100] };
  const streamer = new AudioStreamer();
  record(streamer, 1, 5);
  const started = streamer.start('token', 'session');
  const rejected = assert.rejects(started, { code: 'WS_DISCONNECTED' });
  await sleep(20);
  await streamer.stop();
  await rejected;
  record(streamer, 6, 10);
  await sleep(150);

  assert.deepEqual(received, { user: [], prospect: [] });
  assert.equal(openSockets(), 0);
});

test('a start after Stop is refused: no connection is opened', async () => {
  const streamer = new AudioStreamer();
  record(streamer, 1, 5);
  await streamer.stop(false); // e.g. sign-in expired while the server created the session
  await assert.rejects(streamer.start('token', 'session'), { code: 'WS_DISCONNECTED' });
  await sleep(50);

  assert.deepEqual(dials, { user: 0, prospect: 0 });
  assert.equal(streamer.isStreaming, false);
});

test('held audio stays within its limit, keeps the newest and says how much it dropped', () => {
  const held = createHeldAudio(300);
  for (const n of range(1, 5)) held.push(numbered(n));
  const { chunks, ms, droppedMs } = held.take();
  assert.deepEqual(chunks.map((chunk: Buffer) => chunk.readInt16LE(0)), [3, 4, 5]);
  assert.equal(ms, 300);
  assert.equal(droppedMs, 200);
  assert.deepEqual(held.take(), { chunks: [], ms: 0, droppedMs: 0 });
});
