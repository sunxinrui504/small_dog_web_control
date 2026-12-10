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

  const refreshWakeHint = () => {
    const s = getSettings();
    wakeHint.textContent = s.skipWakeWord ? '(disabled — direct command mode)' : s.wakeWord;
  };
  refreshWakeHint();

  micBtn.addEventListener('click', () => voice.toggle());

  voice.addEventListener('state', (e) => {
    const { state, detail } = e.detail;
    stateEl.classList.toggle('err', state === 'error');
    micBtn.classList.remove('listening', 'command', 'loading');
    if (state === 'idle') {
      stateEl.textContent = 'Tap the mic to start offline voice control.';
      windowBar.classList.add('hidden');
    } else if (state === 'loading') {
      micBtn.classList.add('loading');
      stateEl.textContent = detail;
    } else if (state === 'wake') {
      micBtn.classList.add('listening');
      stateEl.textContent = detail;
      windowBar.classList.add('hidden');
    } else if (state === 'command') {
      micBtn.classList.add('command');
      stateEl.textContent = detail;
      windowBar.classList.remove('hidden');
      windowFill.style.width = '100%';
    } else if (state === 'error') {
      stateEl.textContent = detail;
      windowBar.classList.add('hidden');
    }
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