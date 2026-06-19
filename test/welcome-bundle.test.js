// Node smoke: ENTRY-01 — welcome bundle exists and includes the scanner +
// stats wiring markers (NarrativeTrust.fetchForMint, MarketContextRenderer
// renderTrustSummary, Store.getActiveSessionHistory, computeSessionStats).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, '../src/welcome/welcome.bundle.js');
if (!existsSync(file)) {
    console.error('[welcome-bundle] welcome.bundle.js missing — run npm run build:welcome');
    process.exit(1);
}
const src = readFileSync(file, 'utf8');
const required = [
    'fetchForMint',
    'renderTrustSummary',
    'getActiveSessionHistory',
    'computeSessionStats',
];
const missing = required.filter((t) => !src.includes(t));
if (missing.length) {
    console.error('[welcome-bundle] Missing markers:', missing);
    process.exit(1);
}
console.log('[welcome-bundle] OK —', src.length, 'bytes');
