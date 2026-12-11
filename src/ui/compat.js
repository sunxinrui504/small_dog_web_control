import { BleManager } from '../ble/ble-manager.js';
import { voiceCapabilities } from '../voice/voice-engine.js';

/** Show a friendly banner when Web Bluetooth / HTTPS / mic is unavailable. */
export function checkCompatibility() {
  const banner = document.getElementById('compat-banner');
  const messages = [];

  if (!window.isSecureContext) {
    messages.push(
      '⚠️ This page is not served over <b>HTTPS</b>. Web Bluetooth and the microphone require a secure context. Deploy to HTTPS (see README) or use <code>localhost</code> for development.'
    );
  }

  if (!BleManager.isSupported()) {
    const ua = navigator.userAgent;
    const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIOS) {
      messages.push(
        '🍎 Safari on iOS does not support Web Bluetooth. Open this same URL in <b>Bluefy</b> (<a href="https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055" target="_blank" rel="noopener">App Store</a>) or <b>WebBLE</b> (<a href="https://apps.apple.com/app/webble/id1193531073" target="_blank" rel="noopener">App Store</a>) to connect to the dog.'
      );
    } else {
      messages.push(
        '🚫 This browser does not support Web Bluetooth. Use <b>Chrome</b> or <b>Edge</b> on Android / desktop. Firefox and Safari are not supported.'
      );
    }
  }

  // Voice-only checks. None of them may disable Bluetooth or the buttons.
  const caps = voiceCapabilities();
  if (!caps.wasm) {
    messages.push(
      '🧠 This browser has no <b>WebAssembly</b> support, so the offline speech engine cannot run. Voice control is disabled — button control still works.'
    );
  } else if (!caps.audioContext) {
    messages.push(
      '🔇 This browser has no <b>Web Audio</b> support, so the microphone cannot be read. Voice control is disabled — button control still works.'
    );
  }
  if (!caps.mic) {
    messages.push(
      '🎤 Microphone access is not available in this browser, so offline voice control is disabled. Button control still works. Some iOS BLE browsers restrict microphone access.'
    );
  }

  if (messages.length) {
    banner.innerHTML = messages.join('<br><br>');
    banner.classList.remove('hidden');
  }
  return { bleSupported: BleManager.isSupported() };
}