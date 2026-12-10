/**
 * ============================================================
 *  ROBOT DOG COMMAND TABLE — SINGLE SOURCE OF TRUTH
 * ============================================================
 * Every button and every voice command resolves to an entry
 * here. Bytes are written to the JDY-23 BLE UART characteristic
 * (default FFE1) as a Uint8Array.
 *
 * VERIFIED values below were extracted from the original
 * "Puppy-BT-Control.apk" (com.stm32.btcontrol.MainActivity)
 * and cross-checked against the vendor motion command table image
 * (the "motion command table" PNG in the reference materials). The firmware
 * interprets them as 2-byte ASCII codes, e.g. hex "66 66" == ASCII "ff".
 *
 * HOW TO FILL IN MISSING HEX VALUES:
 *   1. Set `hex` to the byte string, e.g. hex: '64 64'
 *      (spaces optional, case-insensitive: '6464' also works)
 *   2. Set `verified: true`
 *   OR simply enter the value at runtime in the in-app
 *   Settings panel (persisted in localStorage, overrides this file).
 *
 * TODO: `dance` and `pee` exist on the hardware voice module
 * but their BLE codes are NOT present in the APK or the vendor
 * command table. Obtain them from the vendor / STM32 firmware
 * source, then fill them in here.
 * ============================================================
 */

export const COMMANDS = {
  // ---- Movement (D-pad) ----
  forward: {
    id: 'forward',
    label: 'Forward',
    group: 'movement',
    hex: '66 66', // ASCII "ff"
    verified: true,
  },
  backward: {
    id: 'backward',
    label: 'Backward',
    group: 'movement',
    hex: '61 61', // ASCII "aa"
    verified: true,
  },
  turnLeft: {
    id: 'turnLeft',
    label: 'Turn Left',
    group: 'movement',
    hex: '6C 73', // ASCII "ls"
    verified: true,
  },
  turnRight: {
    id: 'turnRight',
    label: 'Turn Right',
    group: 'movement',
    hex: '72 73', // ASCII "rs"
    verified: true,
  },
  stand: {
    id: 'stand',
    label: 'Stand',
    group: 'both', // D-pad center AND action tile
    hex: '6C 6C', // ASCII "ll"
    verified: true,
  },
  stop: {
    id: 'stop',
    label: 'Stop',
    group: 'movement',
    hex: '70 70', // ASCII "pp" (brake)
    verified: true,
  },

  // ---- Actions ----
  shake: {
    id: 'shake',
    label: 'Shake',
    group: 'action',
    hex: '72 72', // ASCII "rr" (vendor name: Sway)
    verified: true,
  },
  dance: {
    id: 'dance',
    label: 'Dance',
    group: 'action',
    hex: null, // TODO: fill in real HEX from vendor / firmware
    verified: false,
  },
  handshake: {
    id: 'handshake',
    label: 'Handshake',
    group: 'action',
    hex: '6C 75', // ASCII "lu"
    verified: true,
  },
  sit: {
    id: 'sit',
    label: 'Sit',
    group: 'action',
    hex: '72 75', // ASCII "ru"
    verified: true,
  },
  sleep: {
    id: 'sleep',
    label: 'Sleep',
    group: 'action',
    hex: '6C 64', // ASCII "ld"
    verified: true,
  },
  pee: {
    id: 'pee',
    label: 'Pee',
    group: 'action',
    hex: null, // TODO: fill in real HEX from vendor / firmware
    verified: false,
  },
};

/** Parse a hex string like "6C 75" / "6c75" into a Uint8Array. Returns null if invalid/empty. */
export function hexToBytes(hex) {
  if (!hex) return null;
  const clean = String(hex).replace(/[\s,:\-]/g, '').replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length === 0 || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

/** Format bytes as "6C 75". */
export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/** Printable ASCII rendering of bytes (non-printable shown as '.'). */
export function bytesToAscii(bytes) {
  return Array.from(bytes, (b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.')).join('');
}

/** Ordered list of the 7 action tiles. */
export const ACTION_IDS = ['stand', 'shake', 'dance', 'handshake', 'sit', 'sleep', 'pee'];

/** Voice command aliases (also used to build the offline recognition grammar). */
export const VOICE_ALIASES = {
  forward: ['forward', 'go forward', 'walk forward', 'forwards'],
  backward: ['backward', 'back', 'go back', 'backwards', 'walk backward'],
  turnLeft: ['turn left', 'left', 'go left'],
  turnRight: ['turn right', 'right', 'go right'],
  stand: ['stand', 'stand up', 'attention'],
  shake: ['shake', 'sway', 'shake body'],
  dance: ['dance', 'dancing'],
  handshake: ['handshake', 'shake hands', 'shake hand', 'give me your paw'],
  sit: ['sit', 'sit down', 'set'],
  sleep: ['sleep', 'go to sleep'],
  pee: ['pee', 'pea'],
};