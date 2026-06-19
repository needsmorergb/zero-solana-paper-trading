// Phase 41 smoketest harness — browser launcher
// Launches Chromium with the unpacked ZERØ extension loaded under an isolated
// userDataDir. Mirrors playwright.config.js:30-37 args verbatim plus --no-first-run.

import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// tests/smoketests/harness/browser.mjs -> repo root is 3 levels up
const extensionPath = path.resolve(__dirname, '..', '..', '..');
const userDataDir = path.resolve(extensionPath, 'tests', 'smoketests', '.profile');

/**
 * Launch a persistent Chromium context with the ZERØ extension loaded.
 * @param {{headless?: boolean}} opts
 * @returns {Promise<import('playwright').BrowserContext>}
 */
export async function launchExtensionContext({ headless = false } = {}) {
    console.log(`[smoketest:browser] launching extension from ${extensionPath} (headless=${headless})`);
    const args = [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--no-first-run',
    ];
    // MV3 extensions (service worker + content scripts) DO NOT load under the
    // OLD headless mode — `serviceWorkers()` comes back empty and no content
    // script injects. The NEW headless mode loads them. So when a headless run
    // is requested we keep Playwright's `headless` flag false (extension loading
    // requires it) and switch Chromium into new-headless via the arg, which
    // gives headless behavior (no window) WITH extension support. Verified on
    // Chromium via Playwright 1.59. Headed runs (headless=false) are unchanged.
    if (headless) args.push('--headless=new');
    const context = await chromium.launchPersistentContext(userDataDir, {
        headless: false,
        viewport: { width: 1440, height: 900 },
        args,
    });
    console.log(`[smoketest:browser] context ready (${headless ? 'new-headless' : 'headed'})`);
    return context;
}

export const SMOKETEST_PATHS = Object.freeze({
    extensionPath,
    userDataDir,
});
