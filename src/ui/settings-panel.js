import { COMMANDS, hexToBytes, bytesToAscii } from '../config/commands.js';
import { DEFAULT_SETTINGS, saveSettings, resetSettings } from '../config/settings.js';

const HEX_ORDER = ['forward', 'backward', 'turnLeft', 'turnRight', 'stand', 'stop', 'shake', 'dance', 'handshake', 'sit', 'sleep', 'pee'];

export function initSettingsPanel({ getSettings, setSettings, onSaved }) {
  const dialog = document.getElementById('settings-dialog');
  const openBtn = document.getElementById('btn-settings');
  const closeBtn = document.getElementById('settings-close');
  const saveBtn = document.getElementById('settings-save');
  const resetBtn = document.getElementById('settings-reset');
  const hexTable = document.getElementById('hex-table');

  const fields = {
    serviceUuid: document.getElementById('set-service'),
    characteristicUuid: document.getElementById('set-char'),
    filterByService: document.getElementById('set-filter'),
    autoReconnect: document.getElementById('set-autoreconnect'),
    keepAlive: document.getElementById('set-keepalive'),
    keepAliveMs: document.getElementById('set-keepalive-ms'),
    keepAliveHex: document.getElementById('set-keepalive-hex'),
    holdRepeat: document.getElementById('set-hold'),
    holdRepeatMs: document.getElementById('set-hold-ms'),
    wakeWord: document.getElementById('set-wake'),
    skipWakeWord: document.getElementById('set-skipwake'),
    commandWindowSec: document.getElementById('set-window'),
  };

  function buildHexTable(settings) {
    hexTable.innerHTML = '';
    for (const id of HEX_ORDER) {
      const cmd = COMMANDS[id];
      const row = document.createElement('div');
      row.className = 'hex-row';
      const status = cmd.verified
        ? '<span class="verified">✓ verified</span>'
        : cmd.hex
          ? '<span class="todo">⚠ candidate</span>'
          : '<span class="todo">TODO: fill in</span>';
      row.innerHTML = `
        <div class="cmd-name">${cmd.label}${status}</div>
        <input type="text" data-hex-id="${id}" placeholder="${cmd.hex || 'e.g. 64 64'}" spellcheck="false" />
        <div class="ascii" data-ascii-id="${id}"></div>
      `;
      const input = row.querySelector('input');
      input.value = settings.hexOverrides?.[id] || '';
      const asciiEl = row.querySelector('.ascii');
      const updateAscii = () => {
        const bytes = hexToBytes(input.value || cmd.hex);
        asciiEl.textContent = bytes ? `"${bytesToAscii(bytes)}"` : 'invalid';
        asciiEl.style.color = bytes ? '' : 'var(--err)';
      };
      input.addEventListener('input', updateAscii);
      updateAscii();
      hexTable.appendChild(row);
    }
  }

  function populate() {
    const s = getSettings();
    fields.serviceUuid.value = s.serviceUuid;
    fields.characteristicUuid.value = s.characteristicUuid;
    fields.filterByService.checked = s.filterByService;
    fields.autoReconnect.checked = s.autoReconnect;
    fields.keepAlive.checked = !!s.keepAlive;
    fields.keepAliveMs.value = s.keepAliveMs;
    fields.keepAliveHex.value = s.keepAliveHex;
    fields.holdRepeat.checked = s.holdRepeat;
    fields.holdRepeatMs.value = s.holdRepeatMs;
    fields.wakeWord.value = s.wakeWord;
    fields.skipWakeWord.checked = s.skipWakeWord;
    fields.commandWindowSec.value = s.commandWindowSec;
    buildHexTable(s);
  }

  function collect() {
    const s = { ...getSettings() };
    s.serviceUuid = fields.serviceUuid.value.trim() || DEFAULT_SETTINGS.serviceUuid;
    s.characteristicUuid = fields.characteristicUuid.value.trim() || DEFAULT_SETTINGS.characteristicUuid;
    s.filterByService = fields.filterByService.checked;
    s.autoReconnect = fields.autoReconnect.checked;
    s.keepAlive = fields.keepAlive.checked;
    s.keepAliveMs = Math.min(5500, Math.max(1000, Number(fields.keepAliveMs.value) || DEFAULT_SETTINGS.keepAliveMs));
    const kaHex = fields.keepAliveHex.value.trim() || DEFAULT_SETTINGS.keepAliveHex;
    if (!hexToBytes(kaHex) || hexToBytes(kaHex).length > 8) {
      return { error: 'Keep-alive payload must be valid HEX (1-8 bytes), e.g. "7A 7A".' };
    }
    s.keepAliveHex = kaHex;
    s.holdRepeat = fields.holdRepeat.checked;
    s.holdRepeatMs = Math.min(3000, Math.max(200, Number(fields.holdRepeatMs.value) || 700));
    s.wakeWord = fields.wakeWord.value.trim().toLowerCase() || DEFAULT_SETTINGS.wakeWord;
    s.skipWakeWord = fields.skipWakeWord.checked;
    s.commandWindowSec = Math.min(120, Math.max(3, Number(fields.commandWindowSec.value) || 15));
    const overrides = {};
    let invalid = null;
    hexTable.querySelectorAll('input[data-hex-id]').forEach((input) => {
      const id = input.dataset.hexId;
      const val = input.value.trim();
      if (!val) return;
      if (!hexToBytes(val)) {
        invalid = COMMANDS[id].label;
        return;
      }
      overrides[id] = val;
    });
    if (invalid) return { error: `Invalid HEX for "${invalid}". Use even-length hex like "6C 75".` };
    s.hexOverrides = overrides;
    return { settings: s };
  }

  openBtn.addEventListener('click', () => {
    populate();
    dialog.showModal();
  });
  openBtn.addEventListener('open-settings', () => {
    populate();
    dialog.showModal();
  });
  closeBtn.addEventListener('click', () => dialog.close());

  saveBtn.addEventListener('click', () => {
    const result = collect();
    if (result.error) {
      alert(result.error);
      return;
    }
    saveSettings(result.settings);
    setSettings(result.settings);
    dialog.close();
    onSaved();
  });

  resetBtn.addEventListener('click', () => {
    if (!confirm('Reset all settings and HEX overrides to defaults?')) return;
    const s = resetSettings();
    setSettings(s);
    populate();
    onSaved();
  });

  return {
    open: () => {
      populate();
      dialog.showModal();
    },
  };
}