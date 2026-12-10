# Development Log

## 2026-12-09 — Initial implementation

### Goal
Pure front-end web app, one HTTPS URL for Android + iOS, Web Bluetooth control of a
JDY-23 / STM32F103C8T6 / GS90-servo robot dog, with **fully offline** voice control.
No hardware changes. English UI.

### Reverse-engineering the protocol (source materials)
Reference folder: `D:\small_dog_bluetooth`.

1. **Decompiled APK** — `sources/com/stm32/btcontrol/MainActivity.java` (jadx output
   of `Puppy-BT-Control.apk`). Key findings:
   - Service `0000FFE0-…`, characteristic `0000FFE1-…`, CCCD `00002902-…`.
   - Commands are sent as **ASCII strings converted to bytes** (`str.getBytes("US-ASCII")`),
     i.e. 2-byte codes.
   - D-pad: Forward `ff`, Left `ls`, Stop `pp`, Right `rs`, Backward `aa`.
   - Actions: Stand `ll`, Sway `rr`, Handshake `lu`, Sit `ru`, Sleep `ld`.
   - Write path: serialized queue (`ArrayDeque` + `writing` flag), prefers
     write-without-response when the characteristic supports it, notifications
     enabled on the same characteristic.
2. **Vendor motion table** — `1778316104807346/蓝牙配置/运动指令表.png` confirms the
   same 10 codes in HEX form (6C6C, 6666, 6161, 6C73, 7273, 7272, 6C75, 7275, 6C64,
   7070). Cross-check: ASCII and HEX agree exactly.
3. **Voice module source** — `small_dog_voice_control.txt` (Tianwen ASR module):
   wake word **"puppy puppy"**, 11 English commands (stand, forward, back, turn left,
   turn right, shake hands, sit, sleep, shake, dance, pee), wake window 30 s; the
   product doc says ~15 s idle sleep. The ASR board sends single chars `1`…`9`,`a`,`b`
   to the STM32 over UART — that is the *voice board* protocol, **not** the BLE
   protocol, so it was not reused for BLE commands.
4. **Gap:** `dance` and `pee` have **no BLE code** in either the APK or the vendor
   table. Decision: ship them as `hex: null` placeholders with a visible "HEX?"
   badge; tapping opens Settings for runtime entry; `commands.js` has TODO markers.
   No guessed values are sent to the hardware.

### Architecture decisions
- **Vite + vanilla ES modules** (no framework): smallest possible surface for a
  static HTTPS deploy; `base:'./'` for GitHub Pages sub-paths.
- **Single command table** `src/config/commands.js` — every button and voice result
  resolves here; runtime overrides via Settings/localStorage layer on top.
- **One dispatch path** `sendCommand(id, source)` in `main.js` for both input
  channels, guaranteeing identical bytes.
- **BLE manager** mirrors APK behavior: chooser-based scan (Web Bluetooth has no
  silent scan API), optional service filter, characteristic fallback search,
  serialized write queue, notify→RX log, auto-reconnect (3 tries, backoff) + manual
  reconnect using the retained `BluetoothDevice`.
- **Offline voice = Vosk WASM** (`vosk-browser`), small EN model hosted locally in
  `public/models/`. Chosen over Web Speech API because Chrome's Web Speech typically
  routes audio to Google servers — unacceptable under the "no cloud STT" rule.
  Grammar-restricted recognition (command vocabulary + `[unk]`) for accuracy.
  Wake-word recognizer and command recognizer are separate KaldiRecognizer
  instances; audio is routed to whichever mode is active.
- **Lazy loading:** `import('vosk-browser')` only on first mic tap → main bundle
  ~28 KB; 5.8 MB WASM chunk + 40 MB model fetched on demand and browser-cached.
- **Fuzzy matching:** exact alias → longest partial alias → Levenshtein (budget 1
  for ≤4 chars, 2 otherwise) → per-word fallback. Handles `back`, `set`→sit,
  `pea`→pee, `shake hands`→handshake.
- **Touch handling:** Pointer Events with `setPointerCapture`, `touch-action:none`
  on the D-pad, hold-to-repeat only for the four movement directions (interval
  configurable, default 700 ms), `contextmenu` suppressed.

### Bugs found & fixed during testing
1. **"shake hands" matched `shake` instead of `handshake`** — the alias loop
   returned the first prefix hit. Fixed: exact-match pass first, then longest
   partial alias wins. Re-tested all phrases.
2. **Vite CJS interop:** the pre-bundled `vosk-browser` exposes `createModel` only
   under `default` in dev; a named destructure would have crashed at runtime.
   Fixed with `mod.createModel || mod.default?.createModel` (covers dev + prod).

### Verification performed (in-browser, dev + production preview)
- UI renders: header/status pill, connection card, voice card, D-pad (5 + Stop),
  7 action tiles (Dance/Pee flagged), collapsible log, settings dialog.
- Button press while disconnected → correct toast + error log line with HEX.
- Settings: 12 HEX rows, live ASCII preview, invalid-hex rejection, override
  persisted to localStorage, action tile updates after save.
- Matcher unit checks: forward/back/left/right/stand/shake/dance/handshake/sit/
  sleep/pee + homophones + wake word fuzzy + noise rejection — all pass.
- Vosk: model tar.gz extracts in the WASM worker, `KaldiRecognizer` with grammar
  created successfully (dev ~6.4 s, prod ~8.3 s cold load).
- Production preview: only the 28 KB main chunk loads initially; model served with
  HTTP 206 range support; no console errors.
- Mic-denied path shows a friendly message (in-app test browser denies mic).

### Not testable here (needs real hardware / phone)
- Actual BLE connection to the JDY-23 and servo motion (no dongle access in this
  environment; Web Bluetooth chooser requires a real adapter + device).
- Live microphone recognition accuracy (test browser has no mic permission).
- iOS Bluefy/WebBLE behavior — documented expectations and fallbacks in README.

### Known limitations (documented in README)
- iOS third-party BLE browsers may not expose `getUserMedia`; buttons always work.
- First voice use needs network for the ~40 MB model; cached afterwards.
- Dance/Pee HEX pending vendor values.
- Web Bluetooth device chooser cannot be replaced by a custom in-page scan list
  (browser security model).