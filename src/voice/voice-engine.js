import { matchCommand, matchWakeWord, buildCommandGrammar, buildWakeGrammar } from './command-matcher.js';

// import.meta.env only exists under Vite; the fallback keeps this module loadable in plain Node (tests).
const BASE_URL = import.meta.env ? import.meta.env.BASE_URL : './';
const MODEL_URL = `${BASE_URL}models/vosk-model-small-en-us-0.15.tar.gz`;
const MODEL_MB = 41.2; // only used to explain the wait; real bytes come from Content-Length

// A stalled CDN edge or a backgrounded mobile tab can leave the reader silent forever.
const STALL_TIMEOUT_MS = 30000;
const HARD_TIMEOUT_MS = 240000;
const PROGRESS_MIN_INTERVAL_MS = 120;

/**
 * Fully offline speech recognition using Vosk (Kaldi) compiled to
 * WebAssembly. The model is served from this site's /models folder;
 * after the page + model are loaded, NO network access is used.
 *
 * Flow:
 *   start() -> (optional) wake-word listening -> command window
 *   Wake word: configurable, default "puppy puppy" (same as hardware).
 *   During the command window every final result is fuzzy-matched
 *   against the command aliases and forwarded via onCommand.
 *
 * Loading is reported in four stages so the UI can show real progress
 * instead of one vague "loading" message:
 *   requesting-mic -> downloading -> initializing -> ready
 *
 * Events emitted (CustomEvent):
 *   'state'    { state: 'idle'|'loading'|'wake'|'command'|'error', detail, stage?, kind?, retryable? }
 *   'progress' { stage, received, total, percent, mbReceived, mbTotal, indeterminate, speedMBps }
 *   'partial'  { text }
 *   'heard'    { text }                       every final phrase
 *   'command'  { id, text, matched }          recognized command
 *   'window'   { remaining, total }           command window ticks
 */

/** What this browser can actually do. Every missing piece degrades voice only. */
export function voiceCapabilities() {
  const AC = window.AudioContext || window.webkitAudioContext;
  return {
    secure: !!window.isSecureContext,
    wasm: typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function',
    mic: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    audioContext: !!AC,
    audioContextCtor: AC || null,
    streaming: typeof fetch === 'function' && typeof ReadableStream === 'function' && 'body' in Response.prototype,
    blobUrl: typeof Blob === 'function' && typeof URL?.createObjectURL === 'function',
  };
}

function mb(bytes) {
  return bytes / (1024 * 1024);
}

/** Turn a raw failure into something a person can act on, plus whether retrying makes sense. */
function describeLoadError(err, stage, caps) {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || 'unknown error');

  if (!caps.wasm) {
    return { kind: 'unsupported', retryable: false, stage, detail: 'This browser has no WebAssembly support, so the offline speech engine cannot run. Button control still works.' };
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { kind: 'permission', retryable: true, stage, detail: 'Microphone permission denied. Allow mic access in the browser settings, then tap Retry.' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { kind: 'no-device', retryable: false, stage, detail: 'No usable microphone was found on this device. Button control still works.' };
  }
  if (name === 'AbortError' || /stalled|timed out/i.test(msg)) {
    return { kind: 'timeout', retryable: true, stage, detail: `Model download stalled (${msg}). Move closer to the router or switch network, then tap Retry.` };
  }
  if (/Failed to fetch|NetworkError|Load failed|ERR_|net::/i.test(msg)) {
    return { kind: 'network', retryable: true, stage, detail: `Could not download the offline voice model (${msg}). Check the connection, then tap Retry.` };
  }
  if (/allocation failed|out of memory|memory/i.test(msg)) {
    return { kind: 'memory', retryable: true, stage, detail: 'Not enough free memory to unpack the 41 MB model. Close other tabs/apps, then tap Retry.' };
  }
  if (/^HTTP \d{3}/.test(msg)) {
    return {
      kind: 'network',
      retryable: true,
      stage,
      detail: /HTTP 404/.test(msg)
        ? `The offline voice model is missing from this deployment (${msg}). Redeploy the site, then tap Retry.`
        : `The server could not deliver the offline voice model (${msg}). Wait a moment, then tap Retry.`,
    };
  }
  return { kind: 'unknown', retryable: true, stage, detail: `Voice engine failed to start: ${msg}` };
}

export class VoiceEngine extends EventTarget {
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.model = null;
    this.modelPromise = null;
    this.audioContext = null;
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.wakeRecognizer = null;
    this.commandRecognizer = null;
    this.mode = 'idle'; // idle | loading | wake | command
    this.stage = 'idle'; // idle | requesting-mic | downloading | initializing | ready
    this.starting = false;
    this._abort = null;
    this._cancelled = false;
    this._resumePromise = null;
    this.windowTimer = null;
    this.windowEndsAt = 0;
    this.lastCommandAt = 0;
  }

  static micSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  get running() {
    return this.mode !== 'idle';
  }

  get loading() {
    return this.starting;
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _setState(state, detail = '', extra = {}) {
    this._emit('state', { state, detail, ...extra });
  }

  _setStage(stage, detail = '') {
    this.stage = stage;
    this._setState('loading', detail, { stage });
  }

  _emitProgress(p) {
    this._emit('progress', p);
  }

  async _ensureModel() {
    if (this.model?.ready) return this.model;
    if (!this.modelPromise) {
      this.modelPromise = this._loadModel().catch((err) => {
        this.modelPromise = null; // allow a clean retry
        throw err;
      });
    }
    return this.modelPromise;
  }

  async _loadModel() {
    const caps = voiceCapabilities();

    // Vosk's model worker reports only load/error — no byte counts — so progress has to
    // come from a main-thread fetch. When that is impossible, fall back to letting the
    // worker fetch the URL itself and show an indeterminate bar.
    let bytes = null;
    if (caps.streaming && caps.blobUrl && caps.wasm) {
      bytes = await this._downloadModel();
    } else {
      this._setStage('downloading', `Downloading offline voice model... (~${MODEL_MB} MB, cached after the first time)`);
      this._emitProgress({ stage: 'downloading', received: 0, total: 0, percent: null, mbReceived: 0, mbTotal: MODEL_MB, indeterminate: true, speedMBps: 0 });
    }

    this._setStage('initializing', 'Initializing offline speech engine (extracting model)...');
    this._emitProgress({ stage: 'initializing', received: 0, total: 0, percent: null, mbReceived: 0, mbTotal: 0, indeterminate: true, speedMBps: 0 });

    const mod = await import('vosk-browser');
    const createModel = mod.createModel || mod.default?.createModel;
    if (typeof createModel !== 'function') {
      throw new Error('vosk-browser did not expose createModel');
    }

    let model = null;
    let blobUrl = null;
    if (bytes) {
      // Handing the worker a blob: URL means the 41 MB is fetched once, by us, and
      // reused instead of being downloaded a second time inside the worker.
      try {
        blobUrl = URL.createObjectURL(new Blob(bytes, { type: 'application/gzip' }));
        model = await createModel(blobUrl, -1);
      } catch {
        model = null; // some WebViews refuse blob: URLs inside a worker; retry via HTTP cache
      }
    }
    bytes = null; // release the 41 MB buffer as early as possible
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
    if (!model) {
      model = await createModel(MODEL_URL, -1);
    }

    this.model = model;
    this.stage = 'ready';
    return model;
  }

  /**
   * Streams the model with real byte progress. Resolves to an array of chunks
   * (fed straight into a Blob, so there is no extra 41 MB copy).
   */
  async _downloadModel() {
    const abort = new AbortController();
    this._abort = abort;
    let stalled = false;

    const startedAt = Date.now();
    let lastByteAt = startedAt;
    let lastEmit = 0;

    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - lastByteAt > STALL_TIMEOUT_MS || now - startedAt > HARD_TIMEOUT_MS) {
        stalled = true;
        abort.abort();
      }
    }, 1000);

    try {
      // Announced before the request: on a cold cache the headers alone can take a second.
      this._setStage('downloading', `Downloading offline voice model... (~${MODEL_MB} MB, cached after the first time)`);
      this._emitProgress({ stage: 'downloading', received: 0, total: 0, percent: 0, mbReceived: 0, mbTotal: MODEL_MB, indeterminate: true, speedMBps: 0 });

      const res = await fetch(MODEL_URL, { signal: abort.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());

      const total = Number(res.headers.get('Content-Length')) || 0;
      this._setStage('downloading', total
        ? `Downloading offline voice model... 0% (0.0 / ${mb(total).toFixed(1)} MB)`
        : 'Downloading offline voice model...');

      const reader = res.body?.getReader?.();
      if (!reader) {
        // No stream support on this response: still one download, just no percentages.
        this._emitProgress({ stage: 'downloading', received: 0, total, percent: null, mbReceived: 0, mbTotal: total ? mb(total) : MODEL_MB, indeterminate: true, speedMBps: 0 });
        const buf = await res.arrayBuffer();
        return [new Uint8Array(buf)];
      }

      const chunks = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        lastByteAt = Date.now();
        chunks.push(value);
        received += value.byteLength;

        const now = Date.now();
        if (now - lastEmit >= PROGRESS_MIN_INTERVAL_MS) {
          lastEmit = now;
          const elapsed = (now - startedAt) / 1000;
          this._emitProgress({
            stage: 'downloading',
            received,
            total,
            percent: total ? Math.min(99, (received / total) * 100) : null,
            mbReceived: mb(received),
            mbTotal: total ? mb(total) : MODEL_MB,
            indeterminate: !total,
            speedMBps: elapsed > 0.2 ? mb(received) / elapsed : 0,
          });
        }
      }

      this._emitProgress({
        stage: 'downloading',
        received,
        total: total || received,
        percent: 100,
        mbReceived: mb(received),
        mbTotal: mb(total || received),
        indeterminate: false,
        speedMBps: 0,
      });
      if (!chunks.length) throw new Error('Model download returned an empty file');
      return chunks;
    } catch (err) {
      if (stalled || err?.name === 'AbortError') {
        throw Object.assign(new Error(stalled ? 'download timed out' : 'cancelled by user'), { name: 'AbortError' });
      }
      throw err;
    } finally {
      clearInterval(watchdog);
      this._abort = null;
    }
  }

  /**
   * Abandon an in-flight load. Only the download stage is cancellable — once the WASM
   * engine starts unpacking the model there is nothing to abort, and the result is
   * cached for the next attempt anyway.
   */
  cancelLoad() {
    if (this.starting) {
      if (!this._abort) return Promise.resolve();
      this._cancelled = true;
      this._abort.abort();
      return Promise.resolve();
    }
    return this.running ? this.stop() : Promise.resolve();
  }

  /** Must be called from a user gesture (mic permission + AudioContext). */
  async start() {
    if (this.running || this.starting) return; // repeated taps must not start a second download/worker
    const caps = voiceCapabilities();

    if (!caps.wasm) {
      this._setState('error', 'This browser has no WebAssembly support, so offline voice cannot run. Button control still works.', { kind: 'unsupported', retryable: false });
      return;
    }
    if (!caps.mic) {
      this._setState('error', 'Microphone API is not available in this browser. On iOS, Bluefy/WebBLE may not expose the microphone — use the buttons instead.', { kind: 'unsupported', retryable: false });
      return;
    }
    if (!caps.audioContext) {
      this._setState('error', 'This browser has no Web Audio support, so the microphone cannot be read. Button control still works.', { kind: 'unsupported', retryable: false });
      return;
    }

    const s = this.getSettings();
    this.starting = true;

    // iOS/WebKit only unlocks audio for the AudioContext created inside the triggering
    // gesture. The model download takes seconds, so the context must exist *now* —
    // creating it after the await leaves it permanently suspended on iOS.
    try {
      this.audioContext = new caps.audioContextCtor();
      this._resumePromise = this.audioContext.resume().catch(() => {});
    } catch (err) {
      this.audioContext = null;
      this._resumePromise = null;
      this.starting = false;
      const info = describeLoadError(err, 'requesting-mic', caps);
      this._setState('error', info.detail, info);
      return;
    }

    try {
      this._setStage('requesting-mic', 'Requesting microphone access...');
      this._emitProgress({ stage: 'requesting-mic', received: 0, total: 0, percent: null, mbReceived: 0, mbTotal: 0, indeterminate: true, speedMBps: 0 });

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        // Mono only: halves the data Vosk has to resample, and channelCount is the one
        // constraint iOS honours reliably. Sample rate is deliberately NOT requested —
        // iOS pins it to 44.1/48 kHz and Vosk resamples from whatever we hand it.
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });

      await this._ensureModel();

      await this._resumePromise;
      this._resumePromise = null;
      if (this.audioContext.state !== 'running') await this.audioContext.resume();
      const rate = this.audioContext.sampleRate;

      this.wakeRecognizer = new this.model.KaldiRecognizer(rate, buildWakeGrammar(s.wakeWord));
      this.commandRecognizer = new this.model.KaldiRecognizer(rate, buildCommandGrammar());

      this.wakeRecognizer.on('result', (msg) => {
        if (this.mode !== 'wake') return;
        const text = msg.result?.text || '';
        if (text) this._emit('heard', { text });
        if (matchWakeWord(text, this.getSettings().wakeWord)) this._enterCommandMode();
      });
      this.wakeRecognizer.on('partialresult', (msg) => {
        if (this.mode === 'wake') this._emit('partial', { text: msg.result?.partial || '' });
      });

      this.commandRecognizer.on('result', (msg) => {
        if (this.mode !== 'command') return;
        const text = msg.result?.text || '';
        if (!text) return;
        this._emit('heard', { text });
        const match = matchCommand(text);
        if (match) {
          const now = Date.now();
          if (now - this.lastCommandAt < 1200 && match.id === this._lastId) return; // debounce duplicates
          this.lastCommandAt = now;
          this._lastId = match.id;
          this._emit('command', { id: match.id, text, matched: match.matched });
        }
      });
      this.commandRecognizer.on('partialresult', (msg) => {
        if (this.mode === 'command') this._emit('partial', { text: msg.result?.partial || '' });
      });

      this.source = this.audioContext.createMediaStreamSource(this.stream);
      this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);
      this.processor.onaudioprocess = (event) => {
        const rec = this.mode === 'command' ? this.commandRecognizer : this.mode === 'wake' ? this.wakeRecognizer : null;
        if (!rec) return;
        try {
          rec.acceptWaveform(event.inputBuffer);
        } catch { /* recognizer may be mid-teardown */ }
      };
      this.source.connect(this.processor);
      // WebKit only runs the graph while it is connected to the destination.
      this.processor.connect(this.audioContext.destination);

      if (this.getSettings().skipWakeWord) {
        this._enterCommandMode();
      } else {
        this.mode = 'wake';
        this._setState('wake', `Say "${this.getSettings().wakeWord}" to wake up`);
      }
    } catch (err) {
      const stage = this.stage;
      const cancelled = this._cancelled;
      await this.stop();
      if (cancelled) {
        this._setState('idle', '');
        return;
      }
      const info = describeLoadError(err, stage, caps);
      this._setState('error', info.detail, { kind: info.kind, retryable: info.retryable, stage: info.stage });
    } finally {
      this.starting = false;
      this._cancelled = false;
      this._resumePromise = null;
    }
  }

  _enterCommandMode() {
    this.mode = 'command';
    const sec = Math.max(3, Number(this.getSettings().commandWindowSec) || 15);
    this.windowEndsAt = Date.now() + sec * 1000;
    this._setState('command', 'Listening for commands...');
    this._emit('partial', { text: '' });
    clearInterval(this.windowTimer);
    this.windowTimer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((this.windowEndsAt - Date.now()) / 1000));
      this._emit('window', { remaining, total: sec });
      if (remaining <= 0) {
        clearInterval(this.windowTimer);
        this.windowTimer = null;
        if (this.getSettings().skipWakeWord) {
          this._enterCommandMode(); // keep listening in direct mode
        } else {
          this.mode = 'wake';
          this._setState('wake', `Window closed. Say "${this.getSettings().wakeWord}" again`);
        }
      }
    }, 250);
  }

  async stop() {
    this._abort?.abort();
    this._abort = null;
    clearInterval(this.windowTimer);
    this.windowTimer = null;
    this.mode = 'idle';
    this.stage = 'idle';
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    try { this.wakeRecognizer?.remove(); } catch { /* already removed */ }
    try { this.commandRecognizer?.remove(); } catch { /* already removed */ }
    this.wakeRecognizer = null;
    this.commandRecognizer = null;
    if (this.audioContext) {
      await this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this._setState('idle', '');
    this._emit('partial', { text: '' });
  }

  toggle() {
    if (this.starting) return Promise.resolve(); // a tap during load is a no-op, not a second load
    return this.running ? this.stop() : this.start();
  }
}
