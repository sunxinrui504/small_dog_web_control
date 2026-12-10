import { expandUuid } from '../config/settings.js';
import { bytesToHex, bytesToAscii, hexToBytes } from '../config/commands.js';

const RECONNECT_BASE_MS = 1500;
const DISCOVERY_TIMEOUT_MS = 5000;
const STALE_LINK_SETTLE_MS = 400;
const SUPERSEDED = 'Superseded by a newer connection attempt';

/**
 * Web Bluetooth connection manager for the JDY-23 BLE UART module.
 * Emits CustomEvents:
 *   'status' { state: 'disconnected'|'scanning'|'connecting'|'connected'|'reconnecting', detail, deviceName, gattId }
 *   'log'    { dir: 'tx'|'rx'|'info'|'error', text, hex?, ascii?, label? }
 */
export class BleManager extends EventTarget {
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this.state = 'disconnected';
    this.queue = [];
    this.writing = false;
    this.reconnectAttempts = 0;
    this.reconnecting = false;
    this.intentionalDisconnect = false;
    this.gattId = null;
    this.maxQueueItems = 8;
    this.redeliverWindowMs = 8000;
    this.redeliverable = null;
    this._epoch = 0;
    this._connGen = 0;
    this._connecting = false;
    this._kaTimer = null;
    this._onDisconnected = this._handleDisconnected.bind(this);
    this._onValueChanged = this._handleValueChanged.bind(this);
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  static async isAvailable() {
    if (!BleManager.isSupported()) return false;
    try {
      return await navigator.bluetooth.getAvailability();
    } catch {
      return true;
    }
  }

  get connected() {
    return this.state === 'connected' && !!this.writeChar;
  }

  /**
   * Authoritative link state. `gatt.connected` flips to false the moment the
   * link drops, ahead of the gattserverdisconnected event and of `this.state`.
   */
  linkAlive() {
    return !!this.writeChar && this.device?.gatt?.connected === true;
  }

  _setState(state, detail = '') {
    this.state = state;
    this._emit('status', { state, detail, deviceName: this.device?.name || '', gattId: this.gattId });
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _log(dir, text, extra = {}) {
    this._emit('log', { dir, text, time: Date.now(), ...extra });
  }

  /** Opens the browser device chooser, then connects. Must be called from a user gesture. */
  async scanAndConnect() {
    if (!BleManager.isSupported()) throw new Error('Web Bluetooth is not supported in this browser.');
    const s = this.getSettings();
    const serviceUuid = expandUuid(s.serviceUuid);
    const optionalServices = [...new Set([serviceUuid, expandUuid('ffe0')])];
    const options = s.filterByService
      ? { filters: [{ services: [serviceUuid] }], optionalServices }
      : { acceptAllDevices: true, optionalServices };

    const prevDevice = this.device;
    this.gattId = null;
    this.redeliverable = null; // never carry a command across a device switch
    this._setState('scanning', 'Choose your JDY-23 in the browser dialog');
    try {
      this.device = await navigator.bluetooth.requestDevice(options);
    } catch (err) {
      this._setState('disconnected', 'Scan cancelled');
      throw err;
    }
    this.intentionalDisconnect = false;
    this._yieldToUserAction();
    // Re-scanning to switch dogs must release the previous link, or the old dog
    // stays connected and its disconnect events keep firing into this manager.
    if (prevDevice && prevDevice !== this.device) {
      prevDevice.removeEventListener('gattserverdisconnected', this._onDisconnected);
      if (prevDevice.gatt?.connected) {
        this._log('info', 'Closing the previous link before switching devices');
        try {
          prevDevice.gatt.disconnect();
        } catch { /* already gone */ }
        this._cleanup();
        await sleep(STALE_LINK_SETTLE_MS);
      }
    }
    this.device.addEventListener('gattserverdisconnected', this._onDisconnected);
    this.gattId = this.device.gatt?.id || null;
    await this._connectGatt();
  }

  /** Reconnect to the previously chosen device (no chooser needed within the same page session). */
  async reconnect() {
    if (!this.device) throw new Error('No previous device. Use Scan & Connect first.');
    this.intentionalDisconnect = false;
    this._yieldToUserAction();
    await this._connectGatt();
  }

  async _connectGatt() {
    const s = this.getSettings();
    const epoch = ++this._epoch;
    this._connecting = true;
    this._setState('connecting', `Connecting to ${this.device.name || 'device'}...`);
    let server = null;
    try {
      // Mirror the APK's closeGatt()-before-connect(): a half-dead link left by a
      // failed attempt makes the next gatt.connect() hang until Chrome's ~10s
      // timeout, so clear it first.
      await this._clearStaleLink();
      if (this._epoch !== epoch) throw new Error(SUPERSEDED);
      server = await this.device.gatt.connect();
      if (this._epoch !== epoch) throw new Error(SUPERSEDED);
      this.server = server;
      this._log('info', `GATT connected to ${this.device.name || '(no name)'}`);
      // Discovery is passed the local `server`, never re-read from this.server,
      // so a disconnect event arriving mid-discovery cannot null it out from under us.
      this.writeChar = await withTimeout(
        this._findWriteCharacteristic(server, expandUuid(s.serviceUuid), expandUuid(s.characteristicUuid)),
        DISCOVERY_TIMEOUT_MS,
        'service discovery'
      );
      if (this._epoch !== epoch) throw new Error(SUPERSEDED);
      if (!this.writeChar) {
        throw new Error(
          `No writable characteristic found. Check the Service/Characteristic UUIDs in Settings (current: ${s.serviceUuid.toUpperCase()} / ${s.characteristicUuid.toUpperCase()}).`
        );
      }
      // Discovery can succeed against a cached server object even though the link
      // already dropped — declaring "connected" there produces the confusing
      // "GATT connected" immediately followed by "NOT sent: not connected".
      if (!this.linkAlive()) throw new Error('Link dropped during service discovery');
      this._logWriteTarget();
      await this._enableNotifications();
      this._setState('connected', `Writing to ${shortUuid(this.writeChar.uuid)}`);
      this._log('info', `Ready. Service ${shortUuid(this.writeChar.service?.uuid || '')}, char ${shortUuid(this.writeChar.uuid)} [${charProps(this.writeChar)}]`);
      this._redeliverIfPending();
      this._startKeepAlive();
    } catch (err) {
      this._log('error', `Connection failed: ${err.message}`);
      // Only tear down if this attempt is still the current one; a newer attempt
      // already owns this.server / this.writeChar.
      if (this._epoch === epoch) {
        this._cleanup();
        this._setState('disconnected', err.message);
      }
      throw err;
    } finally {
      // Only the current attempt may release the guard; a superseded attempt must
      // not clear the flag out from under the attempt that replaced it.
      if (this._epoch === epoch) this._connecting = false;
    }
  }

  /** Disconnect a lingering link and let the module settle before reconnecting. */
  async _clearStaleLink() {
    if (!this.device?.gatt?.connected) return;
    this._log('info', 'Lingering GATT link detected — closing it first');
    try {
      this.device.gatt.disconnect();
    } catch { /* already gone */ }
    this._cleanup();
    await sleep(STALE_LINK_SETTLE_MS);
  }

  async _findWriteCharacteristic(server, serviceUuid, charUuid) {
    // 1. Preferred service + characteristic
    try {
      const service = await server.getPrimaryService(serviceUuid);
      const ch = await service.getCharacteristic(charUuid);
      if (isWritable(ch)) return ch;
    } catch { /* fall through */ }
    // 2. Same characteristic UUID in any allowed service, then any writable char
    const services = await server.getPrimaryServices().catch(() => []);
    for (const svc of services) {
      try {
        const ch = await svc.getCharacteristic(charUuid);
        if (isWritable(ch)) return ch;
      } catch { /* not in this service */ }
    }
    for (const svc of services) {
      const chars = await svc.getCharacteristics().catch(() => []);
      const writable = chars.find(isWritable);
      if (writable) {
        this._log('info', `Configured characteristic not found; using writable fallback ${shortUuid(writable.uuid)}`);
        return writable;
      }
    }
    return null;
  }

  async _enableNotifications() {
    try {
      const ch = this.writeChar;
      if (ch.properties.notify || ch.properties.indicate) {
        await ch.startNotifications();
        ch.addEventListener('characteristicvaluechanged', this._onValueChanged);
        this.notifyChar = ch;
        this._log('info', 'Notifications enabled (RX log active)');
      }
    } catch (err) {
      this._log('info', `Notifications unavailable: ${err.message}`);
    }
  }

  _handleValueChanged(event) {
    const value = event.target.value;
    const bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    this._log('rx', `RX ${bytesToHex(bytes)}`, { hex: bytesToHex(bytes), ascii: bytesToAscii(bytes) });
  }

  /**
   * Queue a command (Uint8Array) and flush serially, mirroring the APK's write queue.
   * Consecutive identical payloads are coalesced and the queue is capped, so rapid
   * tapping can never pile up concurrent GATT writes (a common cause of
   * "GATT operation failed for unknown reason" on the JDY-23).
   */
  send(bytes, label = '', { quiet = false, redelivered = false } = {}) {
    if (!this.connected) {
      if (quiet) return false; // keep-alive against a link we already released
      this._log('error', `Not connected — "${label}" (${bytesToHex(bytes)}) was NOT sent`);
      return false;
    }
    // gatt.connected flips false before gattserverdisconnected fires, so this
    // catches a link that died while idle — the write would otherwise surface
    // as a confusing "GATT operation failed" instead of a clear dropped link.
    if (!this.linkAlive()) {
      if (quiet) {
        this._stopKeepAlive(); // the drop is already in progress; don't keep poking it
        return false;
      }
      this._log('error', `Link already dead — "${label}" (${bytesToHex(bytes)}) was NOT sent`);
      return false;
    }
    const tail = this.queue[this.queue.length - 1];
    if (tail && sameBytes(tail.bytes, bytes) && tail.quiet === quiet) {
      tail.count += 1;
      return true;
    }
    if (this.queue.length >= this.maxQueueItems) {
      const dropped = this.queue.shift();
      this._log('info', `Write queue full — dropped "${dropped.label}" x${dropped.count}`);
    }
    this.queue.push({ bytes, label, count: 1, quiet, redelivered });
    this._flush();
    return true;
  }

  async _flush() {
    if (this.writing) return;
    const item = this.queue.shift();
    if (!item) return;
    this.writing = true;
    try {
      await this._writeOnce(item.bytes);
      if (!item.quiet) {
        this._log('tx', `TX ${bytesToHex(item.bytes)}  (${item.label}${item.count > 1 ? ` x${item.count}` : ''})`, {
          hex: bytesToHex(item.bytes),
          ascii: bytesToAscii(item.bytes),
          label: item.label,
        });
      }
    } catch (err) {
      this._log('error', `Write failed (${item.label}): ${err.message}`);
      if (isHardLinkError(err, this.linkAlive())) {
        // Link is gone. Drop the queue rather than replay it: after a reconnect
        // the dog should not suddenly run a burst of commands pressed seconds ago.
        // The single command the user pressed *last* is the exception — see
        // redeliverAfterReconnect(). gattserverdisconnected drives the reconnect.
        this._dropQueue(item);
        return;
      }
      // Transient collision: give the controller a beat, then retry with the
      // acknowledged write path, which is far less likely to be dropped.
      await sleep(60);
      try {
        await this._writeOnce(item.bytes, { forceResponse: true });
        if (!item.quiet) {
          this._log('tx', `TX retry (withResponse) ${bytesToHex(item.bytes)}  (${item.label})`, {
            hex: bytesToHex(item.bytes),
            ascii: bytesToAscii(item.bytes),
            label: item.label,
          });
        }
      } catch (err2) {
        this._log('error', `Retry failed (${item.label}): ${err2.message}`);
        if (isHardLinkError(err2, this.linkAlive())) this._dropQueue(item);
      }
    } finally {
      this.writing = false;
    }
    if (this.connected && this.queue.length) setTimeout(() => this._flush(), 20);
  }

  _dropQueue(failedItem) {
    const pending = this.queue.length;
    this.queue = [];
    this._stopKeepAlive();
    // Redeliver only a lone *user* press. Never a coalesced burst (replaying a
    // button the user hammered would fire an unattended action seconds after
    // reconnect), never the keep-alive filler, and never a command that is
    // itself already a redelivery — otherwise a bad link turns one press into an
    // endless resend chain.
    this.redeliverable =
      failedItem && failedItem.count === 1 && !failedItem.quiet && !failedItem.redelivered
        ? { bytes: failedItem.bytes, label: failedItem.label, at: Date.now() }
        : null;
    const label = failedItem ? failedItem.label : '(unknown)';
    if (failedItem?.quiet) {
      this._log('info', `Keep-alive write failed — link is dead (${pending} queued command(s) dropped)`);
      return;
    }
    this._log(
      'error',
      pending
        ? `"${label}" plus ${pending} queued command(s) were NOT delivered`
        : `"${label}" was NOT delivered`,
      { lostCommand: true }
    );
    if (this.redeliverable) this._log('info', `Will retry "${label}" once after reconnect`);
  }

  /** Called after a successful reconnect so a press lost to the drop is not silently swallowed. */
  _redeliverIfPending() {
    const p = this.redeliverable;
    if (!p) return;
    this.redeliverable = null;
    const age = Math.round((Date.now() - p.at) / 1000);
    if (age > this.redeliverWindowMs / 1000) {
      this._log('info', `Skipped redelivery of "${p.label}" — ${age}s old, too stale`);
      return;
    }
    this._log('info', `Redelivering "${p.label}" (pressed ${age}s ago, lost with the link)`, { redelivered: true });
    this.send(p.bytes, `${p.label} (redelivered)`, { redelivered: true });
  }

  /**
   * The JDY-23 drops the LE link about 6s after the last byte it receives
   * (measured on real hardware: 6/6 failures landed 6.03-6.78s after the last
   * successful write, while writes 1.4-3.5s apart never failed). Web Bluetooth
   * cannot raise the supervision timeout, so the only lever is to keep the link
   * non-idle with an inert payload. Off unless settings ask for it.
   */
  _startKeepAlive() {
    this._stopKeepAlive();
    const s = this.getSettings();
    if (!s.keepAlive) return;
    const bytes = hexToBytes(s.keepAliveHex);
    if (!bytes) return;
    const ms = Math.min(5500, Math.max(1000, Number(s.keepAliveMs) || 4000));
    this._kaTimer = setInterval(() => {
      if (!this.linkAlive() || this.state !== 'connected') return;
      this.send(bytes, 'keep-alive', { quiet: true });
    }, ms);
    this._log('info', `Idle keep-alive on: ${bytesToHex(bytes)} every ${ms}ms`);
  }

  _stopKeepAlive() {
    if (this._kaTimer) {
      clearInterval(this._kaTimer);
      this._kaTimer = null;
    }
  }

  /** Prefer writeValueWithoutResponse; fall back to writeValueWithResponse only when unsupported. */
  async _writeOnce(bytes, { forceResponse = false } = {}) {
    const ch = this.writeChar;
    if (!ch) throw new Error('Not connected');
    const canNoResp = !!ch.properties.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function';
    const canResp = !!ch.properties.write && typeof ch.writeValueWithResponse === 'function';
    if (canNoResp && !forceResponse) {
      await ch.writeValueWithoutResponse(bytes);
    } else if (canResp) {
      await ch.writeValueWithResponse(bytes);
    } else if (canNoResp) {
      await ch.writeValueWithoutResponse(bytes);
    } else {
      throw new Error(`Characteristic ${shortUuid(ch.uuid)} exposes no writable property`);
    }
  }

  _logWriteTarget() {
    const p = this.writeChar.properties;
    const mode = p.writeWithoutResponse ? 'writeValueWithoutResponse (preferred)' : 'writeValueWithResponse';
    this._log('info', `Write path: ${mode} — props [${charProps(this.writeChar)}]`);
  }

  _handleDisconnected() {
    // Chrome delivers gattserverdisconnected asynchronously, so the event for a link
    // we released in _clearStaleLink() can arrive after the replacement connection is
    // already up. Acting on it would tear down a healthy link, so check liveness
    // first — and do it before _cleanup(), which is destructive.
    if (!this._connecting && this.state === 'connected' && this.device?.gatt?.connected) {
      this._log('info', 'Ignoring stale disconnect event — link is still up');
      return;
    }
    this._log('info', 'GATT disconnected');
    this._cleanup();
    // A disconnect caused by our own connect sequence (_clearStaleLink releasing a
    // half-dead link) must not spawn a reconnect loop — the in-flight _connectGatt
    // already owns this episode and will fail or succeed on its own.
    if (this._connecting) {
      this._log('info', 'Disconnect during connect attempt — left to the in-flight attempt');
      return;
    }
    if (this.intentionalDisconnect || !this.getSettings().autoReconnect || !this.device) {
      this._setState('disconnected', 'Disconnected');
      return;
    }
    if (this.reconnecting) return;
    // A disconnect outside an in-flight reconnect cycle is a new episode: allow a full retry budget.
    this.reconnectAttempts = 0;
    this.reconnecting = true;
    this._runReconnectLoop(this._connGen).finally(() => {
      this.reconnecting = false;
    });
  }

  /**
   * Retry budget for one disconnect episode. `gen` is captured by the caller so a
   * user-initiated Scan/Reconnect can abandon this loop outright; without that,
   * the loop and the manual attempt would keep superseding each other's epoch and
   * both end up failing.
   */
  async _runReconnectLoop(gen) {
    const MAX = 4;
    while (this.reconnectAttempts < MAX) {
      if (this._isStale(gen)) return;
      this.reconnectAttempts += 1;
      // The JDY-23 radio can still be re-initialising right after the dog's power
      // dips (e.g. motor stall on Stand/Sleep). Connecting immediately then fails
      // with OperationError, so wait a base delay and back off exponentially.
      const delay = RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1);
      this._setState('reconnecting', `Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${this.reconnectAttempts}/${MAX})...`);
      await sleep(delay);
      if (this._isStale(gen)) return;
      try {
        await this._connectGatt();
        this.reconnectAttempts = 0;
        return;
      } catch (err) {
        if (this._isStale(gen) || err.message === SUPERSEDED) return;
      }
    }
    if (!this._isStale(gen)) {
      this._setState('disconnected', 'Auto-reconnect failed. Tap Reconnect or Scan & Connect.');
    }
  }

  _isStale(gen) {
    return gen !== this._connGen || this.intentionalDisconnect;
  }

  /** Cancel any in-flight auto-reconnect loop; the next user action owns the connection. */
  _yieldToUserAction() {
    this._connGen += 1;
    this.reconnecting = false;
    this.reconnectAttempts = 0;
  }

  /** Re-read the keep-alive settings without dropping the link (called after Save). */
  refreshKeepAlive() {
    if (this.state === 'connected' && this.linkAlive()) this._startKeepAlive();
    else this._stopKeepAlive();
  }

  disconnect() {
    this.intentionalDisconnect = true;
    this.redeliverable = null; // user took control; nothing to hand back
    this._yieldToUserAction();
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this._cleanup();
    this._setState('disconnected', 'Disconnected');
  }

  _cleanup() {
    this._stopKeepAlive();
    if (this.notifyChar) {
      this.notifyChar.removeEventListener('characteristicvaluechanged', this._onValueChanged);
      this.notifyChar = null;
    }
    this.writeChar = null;
    this.server = null;
    this.queue = [];
    this.writing = false;
  }
}

function isWritable(ch) {
  return ch.properties.write || ch.properties.writeWithoutResponse;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Decide whether a write error is worth retrying. Chrome reuses the message
 * "GATT operation failed for unknown reason" for both a transient request
 * collision (retry is exactly what you want) and a dead link (retrying only
 * makes the stack worse), so the message alone is not a usable signal —
 * use the live GATT connection state plus the DOMException name.
 */
function isHardLinkError(err, linkAlive) {
  if (!linkAlive) return true;
  const name = String(err?.name || '');
  // InvalidStateError: no GATT connection. NotFoundError: characteristic gone.
  return name === 'InvalidStateError' || name === 'NotFoundError';
}

function charProps(ch) {
  const p = ch.properties;
  return [p.write && 'W', p.writeWithoutResponse && 'w', p.notify && 'N', p.indicate && 'I', p.read && 'R']
    .filter(Boolean)
    .join('');
}

export function shortUuid(uuid) {
  const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.exec(String(uuid).toLowerCase());
  return m ? m[1].toUpperCase() : uuid;
}