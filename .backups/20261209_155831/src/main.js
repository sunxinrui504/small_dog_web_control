import { COMMANDS, hexToBytes, bytesToHex } from './config/commands.js';
import { loadSettings } from './config/settings.js';
import { BleManager } from './ble/ble-manager.js';
import { VoiceEngine } from './voice/voice-engine.js';
import { initControls, effectiveHex } from './ui/controls.js';
import { initLogPanel } from './ui/log-panel.js';
import { initVoicePanel } from './ui/voice-panel.js';
import { initSettingsPanel } from './ui/settings-panel.js';
import { checkCompatibility } from './ui/compat.js';

let settings = loadSettings();
const getSettings = () => settings;

const ble = new BleManager(getSettings);
const voice = new VoiceEngine(getSettings);

const log = initLogPanel();
const compat = checkCompatibility();

// ---------- toast ----------
const toastEl = document.getElementById('toast');
let toastTimer = null;
function toast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('err', isError);
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

// ---------- command dispatch (buttons + voice share this path) ----------
function sendCommand(id, source) {
  const cmd = COMMANDS[id];
  if (!cmd) return;
  const hex = effectiveHex(id, settings);
  if (!hex) {
    toast(`"${cmd.label}" has no HEX code yet. Open Settings → HEX command table to fill it in.`, true);
    settingsPanel.open();
    return;
  }
  const bytes = hexToBytes(hex);
  const hexStr = bytesToHex(bytes);
  if (!ble.connected) {
    log.append({ dir: 'error', text: `[${source}] ${cmd.label} (${hexStr}) — NOT sent: not connected`, time: Date.now() });
    toast('Not connected. Tap Scan & Connect first.', true);
    return;
  }
  ble.send(bytes, `${cmd.label} via ${source}`);
  if (source === 'button') toast(`${cmd.label} → ${hexStr}`);
}

// ---------- controls ----------
const controls = initControls({
  getSettings,
  onCommand: sendCommand,
  onUnconfigured: (id) => {
    toast(`"${COMMANDS[id].label}" has no HEX code yet. Fill it in below.`, true);
    settingsPanel.open();
  },
});

// ---------- settings ----------
const settingsPanel = initSettingsPanel({
  getSettings,
  setSettings: (s) => { settings = s; },
  onSaved: () => {
    controls.refresh();
    voicePanel.refreshWakeHint();
    toast('Settings saved');
  },
});

// ---------- voice ----------
const voicePanel = initVoicePanel({ voice, getSettings, onCommand: sendCommand });

// ---------- connection UI ----------
const pill = document.getElementById('status-pill');
const detail = document.getElementById('conn-detail');
const scanBtn = document.getElementById('btn-scan');
const reconnectBtn = document.getElementById('btn-reconnect');
const disconnectBtn = document.getElementById('btn-disconnect');

const STATE_LABEL = {
  disconnected: 'Disconnected',
  scanning: 'Scanning...',
  connecting: 'Connecting...',
  reconnecting: 'Reconnecting...',
  connected: 'Connected',
};

ble.addEventListener('status', (e) => {
  const { state, detail: d, deviceName } = e.detail;
  pill.textContent = STATE_LABEL[state] || state;
  pill.className = `status-pill ${state}`;
  detail.textContent = (deviceName && state === 'connected' ? `${deviceName} — ` : '') + (d || '');
  detail.className = 'conn-detail ' + (state === 'connected' ? 'ok' : state === 'disconnected' ? 'err' : 'warn');
  const busy = state === 'scanning' || state === 'connecting' || state === 'reconnecting';
  scanBtn.disabled = busy;
  scanBtn.classList.toggle('hidden', state === 'connected');
  disconnectBtn.classList.toggle('hidden', state !== 'connected');
  reconnectBtn.classList.toggle('hidden', !(state === 'disconnected' && ble.device));
});

ble.addEventListener('log', (e) => log.append(e.detail));

scanBtn.addEventListener('click', async () => {
  if (!compat.bleSupported) {
    toast('Web Bluetooth is not supported in this browser. See the banner above.', true);
    return;
  }
  try {
    await ble.scanAndConnect();
    toast('Connected — ready to control the dog!');
  } catch (err) {
    if (err.name === 'NotFoundError') return; // user cancelled the chooser
    toast(err.message, true);
  }
});

reconnectBtn.addEventListener('click', async () => {
  try {
    await ble.reconnect();
    toast('Reconnected');
  } catch (err) {
    toast(err.message, true);
  }
});

disconnectBtn.addEventListener('click', () => {
  ble.disconnect();
  toast('Disconnected');
});

if (!compat.bleSupported) scanBtn.disabled = true;

// Warn before leaving while connected (mobile browsers may kill BLE silently)
window.addEventListener('beforeunload', (e) => {
  if (ble.connected) e.preventDefault();
});