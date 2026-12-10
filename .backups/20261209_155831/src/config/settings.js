/**
 * BLE + app settings. Defaults target the JDY-23 transparent UART
 * service (FFE0 / FFE1), matching the original Android APK.
 * Everything here can be overridden at runtime in the Settings
 * panel; overrides persist in localStorage.
 */

const STORAGE_KEY = 'robot-dog-settings-v1';

export const DEFAULT_SETTINGS = {
  // JDY-23 default transparent UART service / characteristic.
  // Short 16-bit UUIDs are expanded to full 128-bit form automatically.
  serviceUuid: 'ffe0',
  characteristicUuid: 'ffe1',
  // true  -> requestDevice filters by service UUID (only matching devices shown)
  // false -> show ALL nearby BLE devices (safer if the module was renamed)
  filterByService: false,
  autoReconnect: true,
  // Movement buttons: resend the command while held down
  holdRepeat: true,
  holdRepeatMs: 700,
  // Offline voice
  wakeWord: 'puppy puppy',
  skipWakeWord: false,
  commandWindowSec: 15,
  // Per-command HEX overrides: { dance: '64 64', ... }
  hexOverrides: {},
};

export function expandUuid(uuid) {
  const u = String(uuid).trim().toLowerCase();
  if (/^[0-9a-f]{1,4}$/.test(u)) {
    return `0000${u.padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
  }
  return u;
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS, hexOverrides: {} };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed, hexOverrides: { ...(parsed.hexOverrides || {}) } };
  } catch {
    return { ...DEFAULT_SETTINGS, hexOverrides: {} };
  }
}

export function saveSettings(settings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

export function resetSettings() {
  localStorage.removeItem(STORAGE_KEY);
  return { ...DEFAULT_SETTINGS, hexOverrides: {} };
}