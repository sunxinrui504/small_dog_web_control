# Robot Dog Controller — Web Bluetooth + Offline Voice

A **pure front-end** web app that connects over **Bluetooth Low Energy (BLE)** to a
**JDY-23** module and drives a robot dog built on an **STM32F103C8T6** core board
with **GS90 servos**. No hardware is changed. Voice control runs **100% on-device**
— no cloud STT is ever called.

One HTTPS URL works on:

| Platform | Browser | BLE path |
|---|---|---|
| Android | Chrome / Edge | Web Bluetooth (native) |
| Desktop | Chrome / Edge | Web Bluetooth (native) |
| iOS | **Bluefy** or **WebBLE** (third-party browsers) | Web Bluetooth via the app |

> iOS Safari does **not** implement Web Bluetooth. On iPhone/iPad you must open the
> same URL inside **Bluefy** or **WebBLE**. The app detects this and shows a banner
> with App Store links.

---

## 1. Quick start (local development)

```bash
cd robot-dog-controller
npm install
npm run download-model   # fetches the ~40 MB offline speech model into public/models/
npm run dev              # http://localhost:5173
```

`localhost` is a secure context, so Web Bluetooth and the microphone work without
HTTPS during development. To test on a phone, deploy to HTTPS (section 5) — a plain
`http://192.168.x.x` LAN address will **not** allow BLE or mic access.

Production build:

```bash
npm run build     # outputs static files to dist/
npm run preview   # serve dist/ locally to sanity-check
```

---

## 2. Project structure

```
robot-dog-controller/
├─ index.html                  App shell (all UI markup, English)
├─ vite.config.js              base:'./' so it works under any sub-path (GitHub Pages)
├─ package.json
├─ scripts/
│  └─ download-model.mjs       Downloads the Vosk English model to public/models/
├─ public/
│  └─ models/
│     └─ vosk-model-small-en-us-0.15.tar.gz   Offline speech model (~40 MB)
└─ src/
   ├─ main.js                  Wires everything together; single command dispatch path
   ├─ styles.css               Mobile-first responsive styling
   ├─ config/
   │  ├─ commands.js           ★ THE HEX COMMAND TABLE (single source of truth)
   │  └─ settings.js           UUIDs + defaults, localStorage persistence
   ├─ ble/
   │  └─ ble-manager.js        Web Bluetooth scan/connect/reconnect, write queue, RX notify
   ├─ voice/
   │  ├─ voice-engine.js       Vosk WASM engine: wake word → command window
   │  └─ command-matcher.js    Phrase → command id (exact + fuzzy/homophone)
   └─ ui/
      ├─ controls.js           D-pad (tap/hold) + 7 action tiles
      ├─ voice-panel.js        Mic button, heard/sent chips, countdown bar
      ├─ log-panel.js          Collapsible TX/RX hex log
      ├─ settings-panel.js     UUID + HEX override editor
      └─ compat.js             HTTPS / Web Bluetooth / mic capability banner
```

**Every button and every voice command funnels through one function**
(`sendCommand` in `src/main.js`), which looks up the HEX in `commands.js`, converts
it to a `Uint8Array`, and writes it to the BLE characteristic. Buttons and voice can
never diverge.

---

## 3. The HEX command table (and how to fill in missing values)

All codes live in **[`src/config/commands.js`](src/config/commands.js)**. The verified
values below were extracted from the original `Puppy-BT-Control.apk`
(`com.stm32.btcontrol.MainActivity`) and cross-checked against the vendor motion
command table. The firmware treats each as a **2-byte ASCII code** (e.g. `66 66` =
ASCII `"ff"`).

| Command | HEX | ASCII | Status |
|---|---|---|---|
| Forward | `66 66` | `ff` | ✅ verified |
| Backward | `61 61` | `aa` | ✅ verified |
| Turn Left | `6C 73` | `ls` | ✅ verified |
| Turn Right | `72 73` | `rs` | ✅ verified |
| Stand | `6C 6C` | `ll` | ✅ verified |
| Stop / Brake | `70 70` | `pp` | ✅ verified |
| Shake (Sway) | `72 72` | `rr` | ✅ verified |
| Handshake | `6C 75` | `lu` | ✅ verified |
| Sit | `72 75` | `ru` | ✅ verified |
| Sleep | `6C 64` | `ld` | ✅ verified |
| **Dance** | — | — | ⚠️ **TODO — not in APK/vendor table** |
| **Pee** | — | — | ⚠️ **TODO — not in APK/vendor table** |

> **Dance** and **Pee** exist as voice commands on the hardware voice module, but
> their BLE codes are **not present** in the APK or the vendor table. They are left
> as `hex: null` placeholders. The UI marks them with a "HEX?" badge and, when
> tapped, opens Settings so you can enter the real code.

### Two ways to fill in a HEX value

**A. Edit the source (permanent, applies to everyone):**

```js
// src/config/commands.js
dance: {
  id: 'dance', label: 'Dance', group: 'action',
  hex: '64 64',      // ← put the real bytes here (spaces optional: '6464' also works)
  verified: true,    // ← flip to true once confirmed
},
```

**B. In-app Settings (per-device, no rebuild):**
Tap **⚙ Settings & HEX Table**, type the value into the row, **Save**. It is stored
in `localStorage` and overrides the built-in default on that device. This is the
fastest way to experiment once you capture the real codes from the vendor APK.

### Where to get the real Dance / Pee codes
Capture the bytes the official app writes for those actions (e.g. with a BLE sniffer
or the vendor's Bluetooth debugger), or read them from the STM32 firmware. Then use
method A or B above.

---

## 4. BLE / JDY-23 settings

Defaults match the JDY-23 transparent UART and the original APK:

- **Service UUID:** `FFE0`
- **Write characteristic:** `FFE1`
- **Notify characteristic:** `FFE1` (RX log)

Both are editable in **Settings** (short 16-bit like `ffe0` or full 128-bit UUIDs).
If your module was re-configured to a different service/characteristic, change them
there — no code edit needed.

Connection features:
- **Scan & Connect** opens the browser device chooser. By default **all** nearby
  devices are shown (safer if the JDY-23 was renamed); enable *"Only show devices
  advertising the service UUID"* in Settings to filter.
- **Status pill:** Disconnected / Scanning / Connecting / Connected / Reconnecting.
- **Auto-reconnect** (up to 3 attempts) on unexpected disconnect, plus a manual
  **Reconnect** button that reuses the last device without re-scanning.
- **Serialized write queue** (mirrors the APK) so rapid taps never overlap writes.
- **TX/RX log** (collapsible): every sent/received frame shown as HEX + ASCII with a
  timestamp.

---

## 5. Deploy to HTTPS

Web Bluetooth **requires a secure context** (HTTPS or `localhost`). Any static host
works. The build is fully static (`dist/`), and `base:'./'` means it also works under
a sub-path.

### Vercel
1. Push this folder to a Git repo (or use `vercel` CLI in the folder).
2. Framework preset: **Vite**. Build command `npm run build`, output dir `dist`.
3. **Important:** make sure `public/models/vosk-model-small-en-us-0.15.tar.gz` is
   committed (or run `npm run download-model` in the build step) so voice works.
4. Deploy → you get an `https://…vercel.app` URL. Open it on the phone.

### GitHub Pages
1. Commit the project (including `public/models/…tar.gz`).
2. Build: `npm run build`.
3. Publish `dist/` to the `gh-pages` branch (e.g. with the `gh-pages` npm package or
   a GitHub Actions workflow). Because `base:'./'`, asset paths resolve correctly
   under `https://<user>.github.io/<repo>/`.
4. Open the Pages URL in Chrome (Android) or Bluefy/WebBLE (iOS).

> The ~40 MB model is downloaded **once** and cached by the browser. After the page
> and model are loaded, recognition needs **no network at all**.

---

## 6. Testing on each platform

### Android (Chrome / Edge)
1. Open the HTTPS URL.
2. Tap **Scan & Connect**, pick the JDY-23 (often named `JDY-23`, `BT05`, or similar).
3. Tap movement/action buttons — watch the TX/RX log for `TX 66 66 (Forward …)`.
4. Tap the mic, allow microphone access, say **"puppy puppy"**, then a command.

### iOS (Bluefy or WebBLE)
1. Install **Bluefy** or **WebBLE** from the App Store.
2. Open the **same HTTPS URL inside that app** (not Safari).
3. Scan & Connect works the same way.
4. **Microphone caveat:** some iOS BLE browsers restrict or do not expose
   `getUserMedia`. If the mic is unavailable the app shows a clear message and
   **button control still works fully**. Voice is best-effort on iOS; Android is the
   primary voice target.

### Desktop (Chrome / Edge)
Works for BLE if the machine has a compatible Bluetooth adapter. Useful for reading
the TX/RX log and verifying HEX values without a phone.

---

## 7. Offline voice control — how it works & limits

- **Engine:** [Vosk](https://alphacephei.com/vosk/) (Kaldi) compiled to **WebAssembly**
  via [`vosk-browser`](https://github.com/ccoreilly/vosk-browser). Runs in a Web
  Worker; **no audio ever leaves the device**.
- **Model:** `vosk-model-small-en-us-0.15` (~40 MB), served from `/models/`. Loaded
  lazily the first time you tap the mic (the 5.8 MB WASM engine is also lazy-loaded,
  so the initial page is only ~28 KB of JS).
- **Grammar-restricted recognition:** the recognizer is constrained to the command
  vocabulary, which greatly improves accuracy and rejects unrelated speech.
- **Flow:** tap mic → (optional) listen for wake word **"puppy puppy"** → open a
  **command window** (default 15 s, configurable) → each recognized phrase is
  fuzzy-matched to a command and sent as the same HEX as the buttons. The screen
  shows the **heard phrase** and the **sent HEX**.
- **Fuzzy / homophone tolerance:** e.g. `back`→Backward, `set`→Sit, `pea`→Pee,
  `shake hands`→Handshake. Aliases are defined in `commands.js` (`VOICE_ALIASES`).
- **Skip wake word:** enable in Settings to listen for commands immediately.

**Platform limits to be aware of**
- **Android Chrome/Edge:** fully supported (mic + WASM + worker). Primary target.
- **iOS Bluefy/WebBLE:** Web Bluetooth works; microphone access depends on the app's
  WebView. If `getUserMedia` is blocked, voice is disabled with a friendly notice and
  buttons remain fully functional.
- **First load** needs network to fetch the model; afterwards it is cached and works
  offline. Very old WebViews without WebAssembly cannot run the engine.
- Recognition accuracy is that of a small offline English model — speak clearly,
  reasonably close to the mic. It is keyword spotting, not full dictation.

---

## 8. Safety / usage notes

- The dog draws high current when many servos move; keep the battery charged. A
  brown-out can drop the BLE link — auto-reconnect will recover it.
- **Stop / Brake** (`70 70`) is provided as a dedicated red button for an immediate
  halt.
- Movement buttons support **tap** and **hold-to-repeat** (interval configurable) so
  you can drive continuously; releasing stops re-sending.
- The page prevents touch scrolling on the D-pad so dragging on the controls never
  scrolls the page.

---

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| "Web Bluetooth not supported" banner | Use Chrome/Edge (Android/desktop) or Bluefy/WebBLE (iOS). |
| BLE/mic blocked on a LAN IP | You're on `http://`. Deploy to HTTPS or use `localhost`. |
| Scan finds nothing | Power the JDY-23; ensure it isn't already connected to another phone; disable the service-UUID filter in Settings. |
| "No writable characteristic found" | The module uses a different UUID — set the correct Service/Characteristic in Settings. |
| Dance/Pee do nothing | Their HEX is not set yet — fill it in (section 3). |
| Mic button shows "permission denied" | Allow microphone access; on iOS the BLE browser may not expose the mic. |
| Voice never loads | First load needs network for the ~40 MB model; check the model file exists in `/models/`. |

See [`DEVELOPMENT_LOG.md`](DEVELOPMENT_LOG.md) for design decisions and the reverse-
engineering notes behind the HEX table.