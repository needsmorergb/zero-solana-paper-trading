// Phase 41 smoketest harness — scoped Playwright config.
// Lives at tests/smoketests/playwright.config.mjs so it does NOT collide with
// the gitignored root playwright.config.js.

import { defineConfig } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionPath = path.resolve(__dirname, '..', '..');

export default defineConfig({
    testDir: './flows',
    timeout: 90000,
    retries: 0,
    workers: 1,
    reporter: [['list']],
    projects: [
        {
            name: 'chromium-extension',
            use: {
                headless: process.env.ZERO_SMOKETEST_HEADLESS === '1',
                viewport: { width: 1440, height: 900 },
                launchOptions: {
                    args: [
                        `--disable-extensions-except=${extensionPath}`,
                        `--load-extension=${extensionPath}`,
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--no-first-run',
                    ],
                },
            },
        },
    ],
});
