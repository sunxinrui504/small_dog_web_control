import { matchCommand, matchWakeWord, buildCommandGrammar, buildWakeGrammar } from './command-matcher.js';

const MODEL_URL = `${import.meta.env.BASE_URL}models/vosk-model-small-en-us-0.15.tar.gz`;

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
 * Events emitted (CustomEvent):
 *   'state'   { state: 'idle'|'loading'|'wake'|'command'|'error', detail }
 *   'partial' { text }
 *   'heard'   { text }                       every final phrase
 *   'command' { id, text, matched }          recognized command
 *   'window'  { remaining, total }           command window ticks
 */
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

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _setState(state, detail = '') {
    this._emit('state', { state, detail });
  }

  async _ensureModel() {
    if (this.model?.ready) return this.model;
    if (!this.modelPromise) {
      this._setState('loading', 'Loading offline speech engine + model (~40 MB, first time only)...');
      this.modelPromise = import('vosk-browser')
        .then((mod) => {
          const createModel = mod.createModel || mod.default?.createModel;
          return createModel(MODEL_URL, -1);
        })
        .then((model) => {
          this.model = model;
          return model;
        })
        .catch((err) => {
          this.modelPromise = null;
          throw new Error(`Failed to load speech model: ${err.message || err}`);
        });
    }
    return this.modelPromise;
  }

  /** Must be called from a user gesture (mic permission + AudioContext). */
  async start() {
    if (this.running) return;
    if (!VoiceEngine.micSupported()) {
      this._setState('error', 'Microphone API is not available in this browser. On iOS, Bluefy/WebBLE may not expose the microphone — use the buttons instead.');
      return;
    }
    const s = this.getSettings();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      await this._ensureModel();

      this.audioContext = new AudioContext();
      await this.audioContext.resume();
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
      this.processor.connect(this.audioContext.destination);

      if (this.getSettings().skipWakeWord) {
        this._enterCommandMode();
      } else {
        this.mode = 'wake';
        this._setState('wake', `Say "${this.getSettings().wakeWord}" to wake up`);
      }
    } catch (err) {
      await this.stop();
      const denied = err.name === 'NotAllowedError' || err.name === 'SecurityError';
      this._setState('error', denied ? 'Microphone permission denied. Allow mic access and try again.' : err.message);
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
    clearInterval(this.windowTimer);
    this.windowTimer = null;
    this.mode = 'idle';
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
    return this.running ? this.stop() : this.start();
  }
}