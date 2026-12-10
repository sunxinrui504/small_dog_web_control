import { BleManager } from 'file:///D:/robot-dog-controller/src/ble/ble-manager.js';
import { createThrottle, THROTTLE_MS } from 'file:///D:/robot-dog-controller/src/ui/controls.js';

const calls = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function ok(name, cond, extra = '') {
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra}`);
}

function mkChar(props, opts = {}) {
  const ch = { uuid: '0000ffe1-0000-1000-8000-00805f9b34fb', properties: props, _n: 0 };
  if (props.writeWithoutResponse) {
    ch.writeValueWithoutResponse = async (b) => {
      const n = ++ch._n;
      calls.push(['noResp', Array.from(b)]);
      if (opts.failNoRespOn && opts.failNoRespOn.includes(n)) {
        throw Object.assign(new Error('GATT operation failed for unknown reason'), { name: 'OperationError' });
      }
    };
  }
  if (props.write) {
    ch.writeValueWithResponse = async (b) => {
      calls.push(['withResp', Array.from(b)]);
      if (opts.failResp) {
        throw Object.assign(new Error('GATT operation failed for unknown reason'), { name: 'OperationError' });
      }
    };
  }
  return ch;
}

function mgr(ch, { alive = true } = {}) {
  const m = new BleManager(() => ({ autoReconnect: true }));
  m.state = 'connected';
  m.writeChar = ch;
  m.device = { name: 'JDY-23', gatt: { connected: alive, id: 'a'.repeat(60) + '3f2a9c' } };
  return m;
}

// 1. prefers writeValueWithoutResponse when the module supports it
calls.length = 0;
let m = mgr(mkChar({ writeWithoutResponse: true, write: true }));
m.send(new Uint8Array([0x66, 0x66]), 'Forward');
await sleep(50);
ok('prefers writeValueWithoutResponse', calls.length === 1 && calls[0][0] === 'noResp');

// 2. falls back to writeValueWithResponse only when unsupported
calls.length = 0;
m = mgr(mkChar({ write: true, writeWithoutResponse: false }));
m.send(new Uint8Array([0x66, 0x66]), 'Forward');
await sleep(50);
ok('falls back to writeValueWithResponse', calls.length === 1 && calls[0][0] === 'withResp');

// 3. rapid identical taps coalesce (first fires now, the rest collapse into one)
calls.length = 0;
m = mgr(mkChar({ writeWithoutResponse: true }));
for (let i = 0; i < 8; i++) m.send(new Uint8Array([0x6c, 0x64]), 'Sleep');
await sleep(150);
ok('8 rapid Sleep taps -> 2 GATT writes max', calls.length <= 2, ` (got ${calls.length})`);

// 4. distinct commands serialize, order preserved, never concurrent
calls.length = 0;
m = mgr(mkChar({ writeWithoutResponse: true }));
const seq = [[0x66, 0x66], [0x61, 0x61], [0x6c, 0x73], [0x72, 0x73]];
seq.forEach((b) => m.send(new Uint8Array(b), 'cmd'));
await sleep(300);
ok('4 distinct commands -> 4 writes', calls.length === 4, ` (got ${calls.length})`);
ok('order preserved', JSON.stringify(calls.map((c) => c[1])) === JSON.stringify(seq));
ok('writing flag released', m.writing === false);

// 5. queue cap drops oldest, keeps newest
m = mgr(mkChar({ writeWithoutResponse: true }));
m.writing = true;
for (let i = 0; i < 20; i++) m.send(new Uint8Array([0x30 + i, 0x30 + i]), 'c' + i);
ok('queue capped at 8', m.queue.length === 8, ` (len=${m.queue.length})`);
ok('cap keeps newest', m.queue[7].bytes[0] === 0x43);
m.writing = false;
m.queue = [];

// 6. transient collision (link still alive) IS retried with the ack'd path
calls.length = 0;
m = mgr(mkChar({ writeWithoutResponse: true, write: true }, { failNoRespOn: [1] }));
m.send(new Uint8Array([0x72, 0x72]), 'Shake');
await sleep(250);
ok('transient fail + live link -> retried withResponse', calls.some((c) => c[0] === 'withResp'));

// 7. same message but link is DEAD -> refused up front, no retry storm, nothing replayed
calls.length = 0;
m = mgr(mkChar({ writeWithoutResponse: true, write: true }, { failNoRespOn: [1] }), { alive: false });
const refused = m.send(new Uint8Array([0x66, 0x66]), 'Forward');
m.send(new Uint8Array([0x61, 0x61]), 'Backward');
await sleep(250);
ok('dead link -> send() refused before any write', refused === false && calls.length === 0, ` (calls=${calls.length})`);
ok('dead link -> nothing left queued for replay', m.queue.length === 0);

// 7b. link dies between queueing and the actual write -> hard error path, queue dropped
calls.length = 0;
{
  const ch = mkChar({ writeWithoutResponse: true, write: true }, { failNoRespOn: [1] });
  m = mgr(ch);
  const orig = ch.writeValueWithoutResponse;
  ch.writeValueWithoutResponse = async (b) => {
    m.device.gatt.connected = false; // link drops mid-write
    return orig(b);
  };
  m.send(new Uint8Array([0x66, 0x66]), 'Forward');
  m.send(new Uint8Array([0x61, 0x61]), 'Backward');
  await sleep(250);
  ok('link dies during write -> no withResponse retry', calls.length === 1 && calls[0][0] === 'noResp', ` (calls=${calls.length})`);
  ok('link dies during write -> queued commands dropped, not replayed', m.queue.length === 0);
}

// 8. retry also fails transiently -> gives up without hanging
calls.length = 0;
m = mgr(mkChar({ writeWithoutResponse: true, write: true }, { failNoRespOn: [1], failResp: true }));
m.send(new Uint8Array([0x70, 0x70]), 'Stop');
await sleep(250);
ok('double failure -> 2 attempts then stop', calls.length === 2);
ok('double failure -> queue drained, not stuck', m.writing === false && m.queue.length === 0);

// 9. throttle: leading edge passes, repeats inside the window are swallowed
{
  const t = createThrottle(THROTTLE_MS, { bypass: ['stop'] });
  const T0 = 10000;
  ok('throttle: first press passes', t('sleep', T0) === true);
  ok('throttle: press at 100ms blocked', t('sleep', T0 + 100) === false);
  ok('throttle: press at 149ms blocked', t('sleep', T0 + 149) === false);
  ok('throttle: press at 150ms passes', t('sleep', T0 + 150) === true);
  ok('throttle: different id not blocked', t('sit', T0 + 151) === true);
  ok('throttle: stop bypasses even at 0ms', t('stop', T0 + 152) === true && t('stop', T0 + 152) === true);
  ok('throttle: blocked press does not extend the window', t('shake', T0 + 2000) === true && t('shake', T0 + 2100) === false);
}

// ---- connection / reconnect race tests ----
const FFE1 = '0000ffe1-0000-1000-8000-00805f9b34fb';
const FFE0 = '0000ffe0-0000-1000-8000-00805f9b34fb';

function fakeDevice({ discoveryDelay = 0, hangDiscovery = false } = {}) {
  const ch = {
    uuid: FFE1,
    properties: { write: true, notify: true },
    writeValueWithResponse: async (b) => {
      calls.push(['withResp', Array.from(b)]);
    },
    addEventListener() {},
    removeEventListener() {},
    startNotifications: async () => {},
  };
  const service = { uuid: FFE0, getCharacteristic: async () => ch, getCharacteristics: async () => [ch] };
  const server = {
    connected: true,
    getPrimaryService: async () => {
      if (hangDiscovery) return new Promise(() => {});
      if (discoveryDelay) await sleep(discoveryDelay);
      return service;
    },
    getPrimaryServices: async () => [service],
  };
  const listeners = [];
  const dev = {
    name: 'JDY-23',
    ch,
    server,
    addEventListener: (_ev, fn) => listeners.push(fn),
    removeEventListener: (_ev, fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    fireDisconnected: () => listeners.forEach((fn) => fn()),
    gatt: {
      id: 'f'.repeat(58) + '3f2a9c',
      connected: false,
      connect: async () => {
        dev.gatt.connected = true;
        return server;
      },
      disconnect: () => {
        dev.gatt.connected = false;
      },
    },
  };
  return dev;
}

function connMgr(dev, settings = {}) {
  let autoReconnect = true;
  const m = new BleManager(() => ({
    serviceUuid: 'ffe0',
    characteristicUuid: 'ffe1',
    autoReconnect: typeof settings.autoReconnect === 'function' ? settings.autoReconnect() : autoReconnect,
  }));
  m.device = dev;
  m.gattId = dev.gatt.id;
  return m;
}

// 10. the reported crash: gattserverdisconnected arrives WHILE service discovery is running
{
  const dev = fakeDevice({ discoveryDelay: 120 });
  const m = connMgr(dev);
  const p = m._connectGatt();
  await sleep(30);
  dev.fireDisconnected(); // _cleanup() nulls this.server mid-await
  dev.gatt.connected = false;
  const result = await p.then(() => 'resolved', (e) => e);
  ok('disconnect during discovery -> no TypeError on null server', !(result instanceof Error && /Cannot read properties of null/.test(result.message)), ` (${result.message})`);
  ok('disconnect during discovery -> rejects cleanly', result instanceof Error);
  ok('disconnect during discovery -> state is disconnected', m.state === 'disconnected', ` (${m.state})`);
  ok('disconnect during discovery -> writeChar not left dangling', m.writeChar === null);
}

// 11. discovery timeout instead of Chrome's ~10s hang
{
  const dev = fakeDevice({ hangDiscovery: true });
  const m = connMgr(dev, { autoReconnect: false });
  const start = Date.now();
  const err = await m._connectGatt().then(() => null, (e) => e);
  const elapsed = Date.now() - start;
  ok('hung discovery -> timed out with a real error', !!err && /timed out/.test(err.message), ` (${err && err.message})`);
  ok('hung discovery -> gave up well before 10s', elapsed < 7000, ` (${elapsed}ms)`);
}

// 12. a user-initiated reconnect must not fight the auto-reconnect loop
{
  const dev = fakeDevice();
  let reconnects = 0;
  const m = connMgr(dev);
  m.getSettings = () => ({ serviceUuid: 'ffe0', characteristicUuid: 'ffe1', autoReconnect: true });
  dev.gatt.connect = async () => {
    reconnects += 1;
    throw Object.assign(new Error('GATT operation failed for unknown reason'), { name: 'NetworkError' });
  };
  m.state = 'disconnected';
  m.writeChar = null;
  m.server = null;
  m.device.addEventListener('gattserverdisconnected', m._onDisconnected);
  m._handleDisconnected(); // starts the backoff loop
  await sleep(50);
  const genBefore = m._connGen;
  await m.reconnect().then(() => null, () => null); // user taps Reconnect
  await sleep(2000);
  ok('manual reconnect supersedes the auto loop', m._connGen > genBefore);
  ok('auto loop stopped (reconnecting cleared)', m.reconnecting === false);
  ok('no runaway connect attempts from overlapping loops', reconnects <= 3, ` (connect() calls=${reconnects})`);
}

// 13. send() refuses when the link died silently while idle
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false; // dead link, but no event yet
  calls.length = 0;
  const sent = m.send(new Uint8Array([0x6c, 0x64]), 'Sleep');
  await sleep(60);
  ok('send() on silently-dead link -> refused', sent === false && calls.length === 0);
}

// 14. disconnect arriving during our own connect sequence must not spawn a loop
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.device.addEventListener('gattserverdisconnected', m._onDisconnected);
  m._connecting = true; // as _connectGatt does while an attempt is in flight
  dev.fireDisconnected();
  await sleep(20);
  ok('disconnect during connect does NOT start a reconnect loop', m.reconnecting === false);
  ok('disconnect during connect still cleans up state', m.writeChar === null && m.server === null);

  // and once the attempt is over, the same event must start the loop
  m._connecting = false;
  m.state = 'connected';
  m.writeChar = dev.ch;
  dev.gatt.connected = false;
  m._handleDisconnected();
  await sleep(20);
  ok('after the attempt, a real disconnect DOES start the loop', m.reconnecting === true);
  m.intentionalDisconnect = true;
  m._connGen += 1; // abandon the backoff timers this started
}

// 15. stale disconnect event must not tear down a healthy link
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = true; // link genuinely still up
  m._handleDisconnected();
  await sleep(20);
  ok('stale event on live link -> still connected', m.state === 'connected', ` (${m.state})`);
  ok('stale event on live link -> writeChar kept', m.writeChar === dev.ch);
  ok('stale event on live link -> no reconnect loop', m.reconnecting === false);
}

// 16. a genuine disconnect (link really down) must still trigger the loop
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false;
  m._handleDisconnected();
  await sleep(20);
  ok('real disconnect -> reconnect loop starts', m.reconnecting === true);
  ok('real disconnect -> state cleaned', m.state !== 'connected', ` (${m.state})`);
  m.intentionalDisconnect = true; // stop the backoff timers
  m._connGen += 1;
}

// 17. a press lost to an idle drop is redelivered once after reconnect
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  const logs = [];
  m.addEventListener('log', (e) => logs.push(e.detail));
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false;
  m._dropQueue({ bytes: new Uint8Array([0x6c, 0x64]), label: 'Sleep via button', count: 1 });
  ok('lone press is remembered for redelivery', m.redeliverable?.label === 'Sleep via button');

  calls.length = 0;
  m.state = 'disconnected';
  m.writeChar = null;
  await m._connectGatt();
  await sleep(60);
  ok('reconnect redelivers the lost press once', calls.length === 1 && JSON.stringify(calls[0][1]) === JSON.stringify([0x6c, 0x64]), ` (calls=${JSON.stringify(calls)})`);
  ok('redelivery is announced', logs.some((l) => l.redelivered));
  ok('redeliverable cleared after use', m.redeliverable === null);

  // a second reconnect must not repeat it
  calls.length = 0;
  m.state = 'disconnected';
  m.writeChar = null;
  await m._connectGatt();
  await sleep(60);
  ok('redelivery happens at most once', calls.length === 0);
}

// 18. a coalesced burst is never redelivered (would fire an unattended action)
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false;
  m._dropQueue({ bytes: new Uint8Array([0x66, 0x66]), label: 'Forward via button', count: 4 });
  ok('coalesced burst NOT queued for redelivery', m.redeliverable === null);
}

// 19. stale redelivery is skipped, and manual disconnect cancels it
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false;
  m._dropQueue({ bytes: new Uint8Array([0x72, 0x75]), label: 'Sit', count: 1 });
  m.redeliverable.at = Date.now() - 60000; // 60s old
  calls.length = 0;
  m.state = 'disconnected';
  m.writeChar = null;
  await m._connectGatt();
  await sleep(60);
  ok('stale redelivery skipped', calls.length === 0 && m.redeliverable === null);

  dev.gatt.connected = false;
  m.state = 'connected';
  m.writeChar = dev.ch;
  m._dropQueue({ bytes: new Uint8Array([0x72, 0x72]), label: 'Shake', count: 1 });
  m.disconnect();
  ok('manual Disconnect cancels pending redelivery', m.redeliverable === null);
}

// 20. keep-alive is armed by a successful connect and writes the configured pair
//     without polluting the TX log
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.getSettings = () => ({
    serviceUuid: 'ffe0', characteristicUuid: 'ffe1', autoReconnect: false,
    keepAlive: true, keepAliveMs: 1000, keepAliveHex: '7A 7A',
  });
  const logs = [];
  m.addEventListener('log', (e) => logs.push(e.detail));
  await m._connectGatt();
  calls.length = 0;
  await sleep(1100);
  ok('keep-alive writes the configured pair', calls.some((c) => JSON.stringify(c[1]) === JSON.stringify([0x7a, 0x7a])), ` (${JSON.stringify(calls)})`);
  ok('keep-alive stays out of the TX log', !logs.some((l) => l.dir === 'tx'));
  m._stopKeepAlive();

  const m2 = connMgr(fakeDevice());
  m2.getSettings = () => ({ serviceUuid: 'ffe0', characteristicUuid: 'ffe1', autoReconnect: false, keepAlive: false });
  await m2._connectGatt();
  ok('keep-alive disabled -> no timer', m2._kaTimer === null);
  m2.disconnect();
}

// 21. a keep-alive write failure must not be treated as a lost user command
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.getSettings = () => ({
    serviceUuid: 'ffe0', characteristicUuid: 'ffe1', autoReconnect: false,
    keepAlive: true, keepAliveMs: 1000, keepAliveHex: '7A 7A',
  });
  const logs = [];
  m.addEventListener('log', (e) => logs.push(e.detail));
  await m._connectGatt();
  dev.ch.writeValueWithResponse = async () => {
    dev.gatt.connected = false; // the idle drop, caught by the filler write
    throw Object.assign(new Error('GATT operation failed for unknown reason'), { name: 'OperationError' });
  };
  await sleep(1100);
  ok('keep-alive failure does not arm a redelivery', m.redeliverable === null);
  ok('keep-alive failure stops its own timer', m._kaTimer === null);
  ok('keep-alive failure does not raise the lost-command toast', !logs.some((l) => l.lostCommand));
  m.intentionalDisconnect = true;
  m._connGen += 1;
}

// 22. a failed redelivery must not chain into another redelivery
{
  const dev = fakeDevice();
  const m = connMgr(dev);
  m.state = 'connected';
  m.writeChar = dev.ch;
  m.server = dev.server;
  dev.gatt.connected = false;
  m._dropQueue({ bytes: new Uint8Array([0x6c, 0x75]), label: 'Handshake via button', count: 1 });
  ok('first loss is remembered', m.redeliverable !== null);
  m._dropQueue({ bytes: new Uint8Array([0x6c, 0x75]), label: 'Handshake via button (redelivered)', count: 1, redelivered: true });
  ok('a failed redelivery is NOT re-armed', m.redeliverable === null);
}

// 23. a filler write is never coalesced into a real command carrying the same bytes
{
  m = mgr(mkChar({ write: true }));
  m.writing = true; // hold the queue so both entries stay pending
  m.send(new Uint8Array([0x7a, 0x7a]), 'Dance via button');
  m.send(new Uint8Array([0x7a, 0x7a]), 'keep-alive', { quiet: true });
  ok('quiet and user items stay separate', m.queue.length === 2 && m.queue[1].quiet === true && m.queue[0].count === 1, ` (len=${m.queue.length})`);
  m.writing = false;
  m.queue = [];
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
