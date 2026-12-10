import { expandUuid } from '../config/settings.js';
import { bytesToHex, bytesToAscii } from '../config/commands.js';

/**
 * Web Bluetooth connection manager for the JDY-23 BLE UART module.
 * Emits CustomEvents:
 *   'status' { state: 'disconnected'|'scanning'|'connecting'|'connected'|'reconnecting', detail, deviceName }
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
    this.intentionalDisconnect = false;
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

  _setState(state, detail = '') {
    this.state = state;
    this._emit('status', { state, detail, deviceName: this.device?.name || '' });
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

    this._setState('scanning', 'Choose your JDY-23 in the browser dialog');
    try {
      this.device = await navigator.bluetooth.requestDevice(options);
    } catch (err) {
      this._setState('disconnected', 'Scan cancelled');
      throw err;
    }
    this.device.addEventListener('gattserverdisconnected', this._onDisconnected);
    this.intentionalDisconnect = false;
    this.reconnectAttempts = 0;
    await this._connectGatt();
  }

  /** Reconnect to the previously chosen device (no chooser needed within the same page session). */
  async reconnect() {
    if (!this.device) throw new Error('No previous device. Use Scan & Connect first.');
    this.intentionalDisconnect = false;
    this.reconnectAttempts = 0;
    await this._connectGatt();
  }

  async _connectGatt() {
    const s = this.getSettings();
    this._setState('connecting', `Connecting to ${this.device.name || 'device'}...`);
    try {
      this.server = await this.device.gatt.connect();
      this._log('info', `GATT connected to ${this.device.name || '(no name)'}`);
      this.writeChar = await this._findWriteCharacteristic(expandUuid(s.serviceUuid), expandUuid(s.characteristicUuid));
      if (!this.writeChar) {
        throw new Error(
          `No writable characteristic found. Check the Service/Characteristic UUIDs in Settings (current: ${s.serviceUuid.toUpperCase()} / ${s.characteristicUuid.toUpperCase()}).`
        );
      }
      await this._enableNotifications();
      this._setState('connected', `Writing to ${shortUuid(this.writeChar.uuid)}`);
      this._log('info', `Ready. Service ${shortUuid(this.writeChar.service?.uuid || '')}, char ${shortUuid(this.writeChar.uuid)} [${charProps(this.writeChar)}]`);
    } catch (err) {
      this._log('error', `Connection failed: ${err.message}`);
      this._cleanup();
      this._setState('disconnected', err.message);
      throw err;
    }
  }

  async _findWriteCharacteristic(serviceUuid, charUuid) {
    // 1. Preferred service + characteristic
    try {
      const service = await this.server.getPrimaryService(serviceUuid);
      const ch = await service.getCharacteristic(charUuid);
      if (isWritable(ch)) return ch;
    } catch { /* fall through */ }
    // 2. Same characteristic UUID in any allowed service, then any writable char
    const services = await this.server.getPrimaryServices().catch(() => []);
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

  /** Queue a command (Uint8Array) and flush serially, mirroring the APK's write queue. */
  send(bytes, label = '') {
    if (!this.connected) {
      this._log('error', `Not connected — "${label}" (${bytesToHex(bytes)}) was NOT sent`);
      return false;
    }
    this.queue.push({ bytes, label });
    this._flush();
    return true;
  }

  async _flush() {
    if (this.writing || !this.connected) return;
    const item = this.queue.shift();
    if (!item) return;
    this.writing = true;
    const { bytes, label } = item;
    try {
      if (this.writeChar.properties.writeWithoutResponse && this.writeChar.writeValueWithoutResponse) {
        await this.writeChar.writeValueWithoutResponse(bytes);
      } else {
        await this.writeChar.writeValueWithResponse(bytes);
      }
      this._log('tx', `TX ${bytesToHex(bytes)}  (${label})`, { hex: bytesToHex(bytes), ascii: bytesToAscii(bytes), label });
    } catch (err) {
      this._log('error', `Write failed (${label}): ${err.message}`);
    } finally {
      this.writing = false;
      this._flush();
    }
  }

  _handleDisconnected() {
    this._log('info', 'GATT disconnected');
    this._cleanup();
    if (this.intentionalDisconnect || !this.getSettings().autoReconnect || !this.device) {
      this._setState('disconnected', 'Disconnected');
      return;
    }
    this._tryAutoReconnect();
  }

  async _tryAutoReconnect() {
    const MAX = 3;
    if (this.reconnectAttempts >= MAX) {
      this._setState('disconnected', 'Auto-reconnect failed. Tap Reconnect or Scan & Connect.');
      return;
    }
    this.reconnectAttempts += 1;
    this._setState('reconnecting', `Reconnecting (attempt ${this.reconnectAttempts}/${MAX})...`);
    await new Promise((r) => setTimeout(r, 800 * this.reconnectAttempts));
    if (this.intentionalDisconnect) return;
    try {
      await this._connectGatt();
      this.reconnectAttempts = 0;
    } catch {
      this._tryAutoReconnect();
    }
  }

  disconnect() {
    this.intentionalDisconnect = true;
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this._cleanup();
    this._setState('disconnected', 'Disconnected');
  }

  _cleanup() {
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