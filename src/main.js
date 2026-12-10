import { COMMANDS, hexToBytes, bytesToHex } from './config/commands.js';
import { loadSettings } from './config/settings.js';
import { BleManager } from './ble/ble-manager.js';
import { VoiceEngine } from './voice/voice-engine.js';
import { initControls, effectiveHex, createThrottle, THROTTLE_MS } from './ui/controls.js';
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
// Per-command throttle: double-tapping a tile otherwise enqueues several GATT
// writes back-to-back, which the JDY-23 stack rejects with
// "GATT operation failed for unknown reason". `stop` always bypasses it.
const throttled = createThrottle(THROTTLE_MS, { bypass: ['stop'] });
// Commands whose HEX is a candidate rather than a confirmed vendor code (dance, pee).
// Warn once per id per page load, then let the user try it — that is how they get confirmed.
const warnedUnverified = new Set();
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
  if (!cmd.verified && !warnedUnverified.has(id)) {
    warnedUnverified.add(id);
    toast(`"${cmd.label}" is an unverified code (${hexStr}). If the dog does nothing, power-cycle it before the next command — a half-consumed code can corrupt the following one.`, true);
    log.append({ dir: 'info', text: `[${source}] ${cmd.label} (${hexStr}) — UNVERIFIED code, not in the vendor 2-byte table`, time: Date.now() });
  }
  if (!throttled(id)) return;
  ble.send(bytes, `${cmd.label} via ${source}`);
  if (source === 'button' && cmd.verified) toast(`${cmd.label} → ${hexStr}`);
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
    ble.refreshKeepAlive();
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
const deviceIdBox = document.getElementById('device-id');
const deviceIdText = document.getElementById('device-id-text');
const identifyBtn = document.getElementById('btn-identify');

const STATE_LABEL = {
  disconnected: 'Disconnected',
  scanning: 'Scanning...',
  connecting: 'Connecting...',
  reconnecting: 'Reconnecting...',
  connected: 'Connected',
};

ble.addEventListener('status', (e) => {
  const { state, detail: d, deviceName, gattId } = e.detail;
  pill.textContent = STATE_LABEL[state] || state;
  pill.className = `status-pill ${state}`;
  detail.textContent = (deviceName && state === 'connected' ? `${deviceName} — ` : '') + (d || '');
  detail.className = 'conn-detail ' + (state === 'connected' ? 'ok' : state === 'disconnected' ? 'err' : 'warn');
  const busy = state === 'scanning' || state === 'connecting' || state === 'reconnecting';
  scanBtn.disabled = busy;
  scanBtn.classList.toggle('hidden', state === 'connected');
  disconnectBtn.classList.toggle('hidden', state !== 'connected');
  reconnectBtn.classList.toggle('hidden', !(state === 'disconnected' && ble.device));
  // Identity panel: the only reliable way to tell several identical JDY-23 apart.
  deviceIdBox.classList.toggle('hidden', !gattId);
  if (gattId) {
    deviceIdText.textContent = `${deviceName || '(unnamed)'} · link #…${gattId.slice(-6)}`;
  }
});

ble.addEventListener('log', (e) => {
  log.append(e.detail);
  if (e.detail.redelivered) toast('Reconnected — resent the command you pressed just before the drop');
  else if (e.detail.lostCommand) toast('Link dropped — that command did not reach the dog', true);
});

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

// Make the physically connected dog wave, so you can confirm which one this tab controls.
identifyBtn.addEventListener('click', () => sendCommand('shake', 'identify'));

if (!compat.bleSupported) scanBtn.disabled = true;

// Warn before leaving while connected (mobile browsers may kill BLE silently)
window.addEventListener('beforeunload', (e) => {
  if (ble.connected) e.preventDefault();
});