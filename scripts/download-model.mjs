/**
 * Downloads the Vosk small English model into public/models/.
 * Run: npm run download-model
 * The app loads this file locally — recognition is fully offline.
 */
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL = 'https://ccoreilly.github.io/vosk-browser/models/vosk-model-small-en-us-0.15.tar.gz';
const dest = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'vosk-model-small-en-us-0.15.tar.gz');

if (existsSync(dest) && statSync(dest).size > 40_000_000) {
  console.log('Model already present:', dest);
  process.exit(0);
}

await mkdir(path.dirname(dest), { recursive: true });
console.log('Downloading', URL);
const res = await fetch(URL);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const out = createWriteStream(dest);
let received = 0;
for await (const chunk of res.body) {
  received += chunk.length;
  out.write(chunk);
  if (received % 5_000_000 < chunk.length) console.log(`  ${(received / 1e6).toFixed(1)} MB...`);
}
await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
console.log(`Done: ${dest} (${(received / 1e6).toFixed(1)} MB)`);