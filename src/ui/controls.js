import { COMMANDS, ACTION_IDS, hexToBytes, bytesToHex } from '../config/commands.js';

/** Minimum gap between two dispatches of the same command, in ms. */
export const THROTTLE_MS = 150;

/**
 * Per-key leading-edge throttle. Returns true when the call should proceed.
 * `bypass` keys always pass — a brake command must never be swallowed by the
 * window left over from the movement button pressed just before it.
 */
export function createThrottle(ms, { bypass = [] } = {}) {
  const last = new Map();
  return (key, now = performance.now()) => {
    if (bypass.includes(key)) return true;
    const prev = last.get(key);
    if (prev !== undefined && now - prev < ms) return false;
    last.set(key, now);
    return true;
  };
}

const ACTION_ICONS = {
  stand: '🐕',
  shake: '🎵',
  dance: '💃',
  handshake: '🤝',
  sit: '🦴',
  sleep: '💤',
  pee: '💦',
};

/** Resolve effective HEX for a command: runtime override > built-in default. */
export function effectiveHex(id, settings) {
  const override = settings.hexOverrides?.[id];
  if (override && hexToBytes(override)) return override;
  return COMMANDS[id]?.hex || null;
}

/**
 * Bind the D-pad (press / hold-to-repeat) and render the action tiles.
 * onCommand(id, source) is called for every trigger.
 */
export function initControls({ getSettings, onCommand, onUnconfigured }) {
  const dpad = document.getElementById('dpad');
  const stopBtn = document.getElementById('btn-stop');

  const bindHold = (btn) => {
    const id = btn.dataset.command;
    let timer = null;
    const fire = () => onCommand(id, 'button');
    const start = (e) => {
      e.preventDefault();
      btn.classList.add('pressed');
      btn.setPointerCapture?.(e.pointerId);
      fire();
      const s = getSettings();
      if (s.holdRepeat && ['forward', 'backward', 'turnLeft', 'turnRight'].includes(id)) {
        timer = setInterval(fire, Math.max(200, Number(s.holdRepeatMs) || 700));
      }
    };
    const end = () => {
      btn.classList.remove('pressed');
      clearInterval(timer);
      timer = null;
    };
    btn.addEventListener('pointerdown', start);
    btn.addEventListener('pointerup', end);
    btn.addEventListener('pointercancel', end);
    btn.addEventListener('lostpointercapture', end);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  };

  dpad.querySelectorAll('.dpad-btn').forEach(bindHold);
  bindHold(stopBtn);

  const grid = document.getElementById('actions-grid');

  function renderActions() {
    const settings = getSettings();
    grid.innerHTML = '';
    for (const id of ACTION_IDS) {
      const cmd = COMMANDS[id];
      const hex = effectiveHex(id, settings);
      const tile = document.createElement('button');
      tile.className = 'action-tile' + (hex ? '' : ' unconfigured');
      tile.dataset.command = id;
      tile.innerHTML = `
        ${hex ? '' : '<span class="todo-badge">HEX?</span>'}
        <span class="icon">${ACTION_ICONS[id] || '🐾'}</span>
        <span class="name">${cmd.label}</span>
        <span class="hex">${hex ? bytesToHex(hexToBytes(hex)) : 'not set'}</span>
      `;
      tile.addEventListener('click', () => {
        if (!effectiveHex(id, getSettings())) {
          onUnconfigured(id);
          return;
        }
        onCommand(id, 'button');
      });
      grid.appendChild(tile);
    }
  }

  renderActions();
  return { refresh: renderActions };
}