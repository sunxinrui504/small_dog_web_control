// Headless test for the voice loading state machine.
// Run: node --experimental-test-module-mocks scripts/test-voice-loading.mjs
import { mock } from 'node:test';

const order = [];
let fetchCount = 0;
let gumCount = 0;
let createdModels = [];
let revokedUrls = [];
let liveContexts = [];

// ---- browser global stubs (must exist before voice-engine.js is imported) ----
const MODEL_BYTES = 4 * 1024 * 1024; // 4 MB stand-in for the real 41 MB tarball
const CHUNK = 256 * 1024;

class FakeAudioContext {
  constructor() {
    this.state = 'suspended';
    this.sampleRate = 48000; // iOS pins 44.1/48 kHz; Vosk resamples internally
    this.destination = {};
    liveContexts.push(this);
    order.push('ctx-new');
  }
  resume() { order.push('ctx-resume'); this.state = 'running'; return Promise.resolve(); }
  close() { this.state = 'closed'; order.push('ctx-close'); return Promise.resolve(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() {} }; }
}

class FakeRecognizer {
  constructor(rate, grammar) {
    this.rate = rate;
    this.grammar = grammar;
    this.listeners = {};
    this.removed = false;
    order.push('recognizer-new');
  }
  on(ev, fn) { this.listeners[ev] = fn; }
  fire(ev, payload) { this.listeners[ev]?.(payload); }
  acceptWaveform() {}
  remove() { this.removed = true; }
}

let fetchMode = 'ok';
globalThis.window = { isSecureContext: true, AudioContext: FakeAudioContext };
// Node 24 exposes a getter-only `navigator`, so it has to be redefined, not assigned.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      getUserMedia: async () => {
        gumCount += 1;
        order.push('gum');
        if (fetchMode === 'denied') throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
        return { getTracks: () => [{ stop() {} }] };
      },
    },
  },
});
globalThis.fetch = async (url, opts) => {
  fetchCount += 1;
  order.push('fetch');
  if (fetchMode === 'network') throw new TypeError('Failed to fetch');
  if (fetchMode === 'http500') return { ok: false, status: 500, statusText: 'Internal Server Error', headers: new Headers() };
  if (fetchMode === 'empty') return { ok: true, headers: new Headers({ 'Content-Length': '0' }), body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
  let sent = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Length': String(MODEL_BYTES) }),
    body: {
      getReader: () => ({
        read: async () => {
          if (opts?.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          await new Promise((r) => setTimeout(r, 4));
          if (sent >= MODEL_BYTES) return { done: true, value: undefined };
          const n = Math.min(CHUNK, MODEL_BYTES - sent);
          sent += n;
          return { done: false, value: new Uint8Array(n) };
        },
      }),
    },
  };
};
URL.createObjectURL = (blob) => { order.push('createObjectURL'); return `blob:fake/${blob.size}`; };
URL.revokeObjectURL = (u) => { revokedUrls.push(u); };

// Stand in for the real WASM engine so the test never unpacks a 41 MB model.
mock.module('vosk-browser', {
  namedExports: {
    createModel: async (modelUrl) => {
      createdModels.push(modelUrl);
      order.push('createModel');
      await new Promise((r) => setTimeout(r, 10));
      return { ready: true, KaldiRecognizer: FakeRecognizer };
    },
  },
});

const { VoiceEngine, voiceCapabilities } = await import('file:///D:/robot-dog-controller/src/voice/voice-engine.js');

let failures = 0;
function ok(name, cond, extra = '') {
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra}`);
}
function reset() {
  order.length = 0;
  createdModels = [];
  revokedUrls = [];
  liveContexts = [];
  fetchCount = 0;
  gumCount = 0;
  fetchMode = 'ok';
}
const settings = { wakeWord: 'puppy puppy', commandWindowSec: 3, skipWakeWord: false };
function mkVoice(overrides = {}) {
  const v = new VoiceEngine(() => ({ ...settings, ...overrides }));
  const events = { state: [], progress: [], command: [] };
  for (const t of Object.keys(events)) v.addEventListener(t, (e) => events[t].push(e.detail));
  return { v, events };
}

// 1. capability detection
{
  reset();
  const caps = voiceCapabilities();
  ok('caps: wasm + mic + audioContext detected', caps.wasm && caps.mic && caps.audioContext);
  ok('caps: streaming download available', caps.streaming && caps.blobUrl);
}

// 2. happy path: four stages, real percentages, blob URL handed to createModel
{
  reset();
  const { v, events } = mkVoice();
  await v.start();
  const stages = events.state.filter((s) => s.state === 'loading').map((s) => s.stage)
    .filter((s, i, a) => i === 0 || s !== a[i - 1]); // 'downloading' is announced twice: pre-request and once the size is known
  ok('stage order requesting-mic -> downloading -> initializing',
    JSON.stringify(stages) === JSON.stringify(['requesting-mic', 'downloading', 'initializing']), ` (${stages.join(',')})`);
  const dl = events.progress.filter((p) => p.stage === 'downloading' && !p.indeterminate);
  ok('progress reports real byte counts', dl.length > 1 && dl[dl.length - 1].percent === 100, ` (${dl.length} ticks)`);
  const pcts = dl.map((p) => p.percent);
  ok('progress never goes backwards', pcts.every((p, i) => i === 0 || p >= pcts[i - 1]));
  ok('progress MB matches the model size', Math.abs(dl[dl.length - 1].mbTotal - 4) < 0.01, ` (${dl[dl.length - 1].mbTotal})`);
  ok('model built from a blob: URL (single download)', createdModels.length === 1 && createdModels[0].startsWith('blob:'), ` (${createdModels})`);
  ok('fetch happened exactly once', fetchCount === 1, ` (${fetchCount})`);
  ok('blob URL revoked after load', revokedUrls.length === 1, ` (${revokedUrls})`);
  ok('ends in wake mode', v.mode === 'wake' && events.state.at(-1).state === 'wake');
  ok('loading flag cleared', v.loading === false);
  ok('sample rate handed to Vosk is the real context rate', v.wakeRecognizer.rate === 48000);

  // 3. iOS gesture ordering: AudioContext exists and resumes BEFORE getUserMedia/model work
  ok('AudioContext created before the mic prompt', order.indexOf('ctx-new') < order.indexOf('gum'), ` (${order.slice(0, 4).join(',')})`);
  ok('AudioContext resumed inside the gesture (before any await resolves)', order.indexOf('ctx-resume') < order.indexOf('gum'));
  ok('context still running when the graph is wired', v.audioContext.state === 'running');

  // 4. the preserved wake -> command interaction
  v.wakeRecognizer.fire('result', { result: { text: 'puppy puppy' } });
  ok('wake word opens the command window', v.mode === 'command');
  const before = events.command.length;
  v.commandRecognizer.fire('result', { result: { text: 'forward' } });
  ok('command word still dispatches', events.command.length === before + 1, ` (${JSON.stringify(events.command.at(-1))})`);
  await v.stop();
  ok('stop closes the AudioContext', liveContexts[0].state === 'closed');
  ok('stop removes recognizers', v.wakeRecognizer === null && v.commandRecognizer === null);
}

// 5. double tap must not start a second download / worker
{
  reset();
  const { v, events } = mkVoice();
  const p1 = v.start();
  const p2 = v.start();
  const p3 = v.toggle();
  await Promise.all([p1, p2, p3]);
  ok('repeated taps -> one download', fetchCount === 1, ` (${fetchCount})`);
  ok('repeated taps -> one model', createdModels.length === 1, ` (${createdModels.length})`);
  ok('repeated taps -> one mic prompt', gumCount === 1, ` (${gumCount})`);
  ok('repeated taps -> one live AudioContext', liveContexts.length === 1, ` (${liveContexts.length})`);
  await v.stop();
}

// 6. cancel mid-download: no error, no model, back to idle
{
  reset();
  const { v, events } = mkVoice();
  const p = v.start();
  while (!v._abort) await new Promise((r) => setTimeout(r, 2));
  v.cancelLoad();
  await p;
  ok('cancel -> idle, not error', events.state.at(-1).state === 'idle', ` (${events.state.at(-1).state})`);
  ok('cancel -> no model built', createdModels.length === 0);
  ok('cancel -> download aborted', v._abort === null);
  ok('cancel -> context cleaned up', liveContexts.every((c) => c.state === 'closed'));
  ok('cancel -> engine reusable', v.loading === false && v.mode === 'idle');
}

// 7. network failure is reported readably and is retryable
{
  reset();
  fetchMode = 'network';
  const { v, events } = mkVoice();
  await v.start();
  const err = events.state.at(-1);
  ok('network failure -> error state', err.state === 'error');
  ok('network failure -> kind network + retryable', err.kind === 'network' && err.retryable === true, ` (${JSON.stringify(err)})`);
  ok('network failure -> reported against the downloading stage', err.stage === 'downloading', ` (${err.stage})`);
  ok('network failure -> message mentions the download', /download/i.test(err.detail), ` (${err.detail})`);
  ok('network failure -> no dangling model promise', v.modelPromise === null);
  ok('network failure -> context closed', liveContexts.every((c) => c.state === 'closed'));
  ok('network failure -> engine not stuck loading', v.loading === false);

  // retry after the network comes back
  fetchMode = 'ok';
  reset();
  await v.start();
  ok('retry after a network error succeeds', v.mode === 'wake' && fetchCount === 1, ` (mode=${v.mode})`);
  await v.stop();
}

// 8. HTTP error and empty payload
{
  reset();
  fetchMode = 'http500';
  const { v, events } = mkVoice();
  await v.start();
  const err = events.state.at(-1);
  ok('HTTP 500 -> error with the status in it', err.state === 'error' && /500/.test(err.detail), ` (${err.detail})`);
  ok('HTTP 500 -> retryable', err.retryable === true);
  await v.stop();

  reset();
  fetchMode = 'empty';
  const { v: v2, events: e2 } = mkVoice();
  await v2.start();
  ok('empty model file -> error, no silent success', e2.state.at(-1).state === 'error', ` (${e2.state.at(-1).detail})`);
  await v2.stop();
}

// 9. microphone permission denied: readable, retryable, audio context released
{
  reset();
  fetchMode = 'denied';
  const { v, events } = mkVoice();
  await v.start();
  const err = events.state.at(-1);
  ok('mic denied -> error state', err.state === 'error');
  ok('mic denied -> kind permission', err.kind === 'permission', ` (${err.kind})`);
  ok('mic denied -> tells the user what to do', /permission denied/i.test(err.detail), ` (${err.detail})`);
  ok('mic denied -> gesture AudioContext closed, not leaked', liveContexts.length === 1 && liveContexts[0].state === 'closed');
  ok('mic denied -> no model download started', fetchCount === 0, ` (${fetchCount})`);
}

// 10. platform degradation: no WASM -> refuse up front, never touch the network
{
  reset();
  const realWasm = globalThis.WebAssembly;
  delete globalThis.WebAssembly;
  const { v, events } = mkVoice();
  await v.start();
  const err = events.state.at(-1);
  ok('no WASM -> error, not retryable', err.state === 'error' && err.retryable === false, ` (${JSON.stringify(err)})`);
  ok('no WASM -> no download, no context, no mic', fetchCount === 0 && liveContexts.length === 0 && gumCount === 0);
  globalThis.WebAssembly = realWasm;
}

// 11. skipWakeWord goes straight to the command window
{
  reset();
  const { v, events } = mkVoice({ skipWakeWord: true });
  await v.start();
  ok('skipWakeWord -> command mode', v.mode === 'command');
  ok('skipWakeWord -> countdown ticking', events.state.at(-1).state === 'command');
  await v.stop();
  ok('stop clears the countdown timer', v.windowTimer === null);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
