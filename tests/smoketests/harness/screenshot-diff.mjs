// Phase 41 smoketest harness — screenshot diff via pixelmatch + pngjs.
// Baseline location: tests/smoketests/fixtures/baselines/${baselineFilename}
// Failure artifacts: tests/smoketests/.runs/${timestamp}/${baselineFilename}

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SMOKETEST_ROOT = path.resolve(__dirname, '..');
const BASELINES_DIR = path.join(SMOKETEST_ROOT, 'fixtures', 'baselines');
const RUNS_DIR = path.join(SMOKETEST_ROOT, '.runs');

function ensureDir(dir) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function tsStamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Diff an actual screenshot buffer against a baseline PNG.
 * @param {Buffer} actualBuffer  PNG bytes returned from page.screenshot()
 * @param {string} baselineFilename  e.g. "axiom-boot-hud.png"
 * @param {{threshold?: number, updateBaseline?: boolean}} opts
 * @returns {{diffPixels: number, totalPixels: number, ratio: number, passed: boolean, baselinePath: string}}
 */
export function diffScreenshot(actualBuffer, baselineFilename, opts = {}) {
    const { threshold = 0.05, updateBaseline = false } = opts;
    ensureDir(BASELINES_DIR);
    const baselinePath = path.join(BASELINES_DIR, baselineFilename);

    if (updateBaseline || !fs.existsSync(baselinePath)) {
        fs.writeFileSync(baselinePath, actualBuffer);
        console.log(`[smoketest:diff] baseline created: ${baselineFilename}`);
        const png = PNG.sync.read(actualBuffer);
        const total = png.width * png.height;
        return { diffPixels: 0, totalPixels: total, ratio: 0, passed: true, baselinePath };
    }

    const baselinePng = PNG.sync.read(fs.readFileSync(baselinePath));
    const actualPng = PNG.sync.read(actualBuffer);
    if (baselinePng.width !== actualPng.width || baselinePng.height !== actualPng.height) {
        const runDir = path.join(RUNS_DIR, tsStamp());
        ensureDir(runDir);
        fs.writeFileSync(path.join(runDir, baselineFilename), actualBuffer);
        throw new Error(
            `[smoketest:diff] dimension mismatch for ${baselineFilename}: ` +
            `baseline ${baselinePng.width}x${baselinePng.height} vs actual ${actualPng.width}x${actualPng.height}`,
        );
    }

    const { width, height } = baselinePng;
    const totalPixels = width * height;
    const diff = new PNG({ width, height });
    const diffPixels = pixelmatch(baselinePng.data, actualPng.data, diff.data, width, height, {
        threshold: 0.1,
    });
    const ratio = diffPixels / totalPixels;
    const passed = ratio <= threshold;

    if (!passed) {
        const runDir = path.join(RUNS_DIR, tsStamp());
        ensureDir(runDir);
        fs.writeFileSync(path.join(runDir, baselineFilename), actualBuffer);
        fs.writeFileSync(path.join(runDir, `diff-${baselineFilename}`), PNG.sync.write(diff));
        console.error(
            `[smoketest:diff] FAIL ${baselineFilename}: ${diffPixels}/${totalPixels} (${(ratio * 100).toFixed(3)}%) ` +
            `> threshold ${(threshold * 100).toFixed(2)}% — artifacts in ${runDir}`,
        );
    }

    return { diffPixels, totalPixels, ratio, passed, baselinePath };
}
