// Phase 41 smoketest harness — environment / fixture loader.
// Reads .env.smoketest from the repo root. The file is gitignored; a committed
// .env.smoketest.example documents the required keys.

import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const ENV_PATH = path.join(REPO_ROOT, '.env.smoketest');

dotenv.config({ path: ENV_PATH });

export const FIXTURES = Object.freeze({
    TEST_WALLET_SEED: process.env.TEST_WALLET_SEED || '',
    TEST_WHOP_LICENSE_KEY: process.env.TEST_WHOP_LICENSE_KEY || '',
    TEST_TOKEN_MINT_A: process.env.TEST_TOKEN_MINT_A || '',
    TEST_TOKEN_MINT_B: process.env.TEST_TOKEN_MINT_B || '',
    TEST_WHOP_LICENSE_KEY_RESET_ENDPOINT: process.env.TEST_WHOP_LICENSE_KEY_RESET_ENDPOINT || '',
});

/**
 * Return a fixture value or throw a clear error pointing at .env.smoketest.
 * @param {keyof typeof FIXTURES} key
 */
export function requireFixture(key) {
    const value = FIXTURES[key];
    if (!value) {
        throw new Error(`[smoketest] missing required fixture: ${key} — check .env.smoketest`);
    }
    return value;
}

export const ENV_FILE_PATH = ENV_PATH;
