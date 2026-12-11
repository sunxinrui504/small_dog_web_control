import { COMMANDS, hexToBytes, bytesToHex } from '../config/commands.js';
import { effectiveHex } from './controls.js';

export function initVoicePanel({ voice, getSettings, onCommand }) {
  const micBtn = document.getElementById('btn-mic');
  const stateEl = document.getElementById('voice-state');
  const partialEl = document.getElementById('voice-partial');
  const heardEl = document.getElementById('voice-heard');
  const sentEl = document.getElementById('voice-sent');
  const windowBar = document.getElementById('voice-window');
  const windowFill = document.getElementById('voice-window-fill');
  const wakeHint = document.getElementById('wake-word-hint');

  // The loading UI is built here rather than in index.html so the markup stays
  // tied to the only code that drives it.
  const progressWrap = document.createElement('div');
  progressWrap.id = 'voice-progress';
  progressWrap.className = 'voice-progress hidden';
  progressWrap.setAttribute('role', 'progressbar');
  progressWrap.setAttribute('aria-label', 'Offline voice model loading progress');
  const progressFill = document.createElement('div');
  progressFill.className = 'voice-progress-fill';
  progressWrap.appendChild(progressFill);
  stateEl.insertAdjacentElement('afterend', progressWrap);

  const loadActions = document.createElement('div');
  loadActions.className = 'voice-load-actions hidden';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-outline btn-mini';
  cancelBtn.textContent = 'Cancel';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn btn-outline btn-mini';
  retryBtn.textContent = 'Retry';
  loadActions.append(cancelBtn, retryBtn);
  progressWrap.insertAdjacentElement('afterend', loadActions);

  let modelReadyAnnounced = false;

  const refreshWakeHint = () => {
    const s = getSettings();
    wakeHint.textContent = s.skipWakeWord ? '(disabled — direct command mode)' : s.wakeWord;
  };
  refreshWakeHint();

  function setBar({ visible, indeterminate = false, percent = null }) {
    progressWrap.classList.toggle('hidden', !visible);
    progressWrap.classList.toggle('indeterminate', !!indeterminate);
    if (percent != null) {
      progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      progressWrap.setAttribute('aria-valuenow', String(Math.round(percent)));
    } else {
      progressFill.style.width = indeterminate ? '40%' : '0%';
      progressWrap.removeAttribute('aria-valuenow');
    }
  }

  function progressLabel(p) {
    if (p.stage === 'requesting-mic') return 'Requesting microphone access...';
    if (p.stage === 'initializing') return 'Initializing offline speech engine (extracting model)...';
    if (p.indeterminate || p.percent == null) return `Downloading offline voice model... ${p.mbReceived.toFixed(1)} MB so far`;
    const speed = p.speedMBps >= 0.2 ? ` · ${p.speedMBps.toFixed(1)} MB/s` : '';
    return `Downloading offline voice model... ${Math.floor(p.percent)}% (${p.mbReceived.toFixed(1)} / ${p.mbTotal.toFixed(1)} MB${speed})`;
  }

  micBtn.addEventListener('click', () => voice.toggle());
  cancelBtn.addEventListener('click', () => voice.cancelLoad());
  retryBtn.addEventListener('click', () => {
    loadActions.classList.add('hidden');
    voice.start();
  });

  voice.addEventListener('state', (e) => {
    const { state, detail, stage, retryable } = e.detail;
    stateEl.classList.toggle('err', state === 'error');
    micBtn.classList.remove('listening', 'command', 'loading');
    micBtn.disabled = false;
    if (state === 'idle') {
      stateEl.textContent = 'Tap the mic to start offline voice control.';
      windowBar.classList.add('hidden');
      setBar({ visible: false });
      loadActions.classList.add('hidden');
    } else if (state === 'loading') {
      micBtn.classList.add('loading');
      micBtn.disabled = true; // no second download / worker while one is in flight
      stateEl.textContent = detail;
      windowBar.classList.add('hidden');
      retryBtn.classList.add('hidden');
      cancelBtn.classList.toggle('hidden', stage !== 'downloading');
      loadActions.classList.toggle('hidden', stage !== 'downloading');
      setBar({ visible: true, indeterminate: stage !== 'downloading' });
    } else if (state === 'wake') {
      micBtn.classList.add('listening');
      // Stage 4: confirm the one-time 41 MB model is now cached before the normal wake prompt.
      stateEl.textContent = modelReadyAnnounced ? detail : `Offline voice model ready — ${detail}`;
      modelReadyAnnounced = true;
      windowBar.classList.add('hidden');
      setBar({ visible: false });
      loadActions.classList.add('hidden');
    } else if (state === 'command') {
      micBtn.classList.add('command');
      stateEl.textContent = modelReadyAnnounced ? detail : `Offline voice model ready — ${detail}`;
      modelReadyAnnounced = true;
      windowBar.classList.remove('hidden');
      windowFill.style.width = '100%';
      setBar({ visible: false });
      loadActions.classList.add('hidden');
    } else if (state === 'error') {
      stateEl.textContent = detail;
      windowBar.classList.add('hidden');
      setBar({ visible: false });
      cancelBtn.classList.add('hidden');
      retryBtn.classList.toggle('hidden', retryable === false);
      loadActions.classList.toggle('hidden', retryable === false);
    }
  });

  voice.addEventListener('progress', (e) => {
    const p = e.detail;
    if (!voice.loading) return; // ignore a late tick from a cancelled download
    stateEl.textContent = progressLabel(p);
    setBar({
      visible: true,
      indeterminate: p.stage !== 'downloading' || !!p.indeterminate,
      percent: p.stage === 'downloading' ? p.percent : null,
    });
  });

  voice.addEventListener('partial', (e) => {
    partialEl.textContent = e.detail.text ? `“${e.detail.text}”` : '';
  });

  voice.addEventListener('heard', (e) => {
    heardEl.textContent = `Heard: “${e.detail.text}”`;
    heardEl.classList.remove('hidden');
  });

  voice.addEventListener('window', (e) => {
    const { remaining, total } = e.detail;
    windowFill.style.width = `${(remaining / total) * 100}%`;
  });

  voice.addEventListener('command', (e) => {
    const { id, text } = e.detail;
    const settings = getSettings();
    const hex = effectiveHex(id, settings);
    heardEl.textContent = `Heard: “${text}” → ${COMMANDS[id].label}`;
    heardEl.classList.remove('hidden');
    if (!hex) {
      sentEl.textContent = `${COMMANDS[id].label}: HEX not configured`;
      sentEl.classList.remove('hidden');
      onCommand(id, 'voice'); // handler shows the configure hint
      return;
    }
    const hexStr = bytesToHex(hexToBytes(hex));
    sentEl.textContent = `Sent HEX: ${hexStr}`;
    sentEl.classList.remove('hidden');
    onCommand(id, 'voice');
  });

  return { refreshWakeHint };
}
