// Node smoke: ENTRY-04 — chrome.runtime.onInstalled handler must reference
// the local welcome.html via chrome.runtime.getURL, not the marketing site.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, '../src/background.js');
const src = readFileSync(file, 'utf8');

if (!src.includes("chrome.runtime.getURL('src/welcome/welcome.html')")) {
    console.error('[install-handler] Missing local welcome URL via chrome.runtime.getURL');
    process.exit(1);
}
if (src.match(/buildDashboardUrl\(["']\/welcome["']\)/)) {
    console.error('[install-handler] Old marketing-site URL still present');
    process.exit(1);
}
console.log('[install-handler] OK — install handler opens local extension page');
