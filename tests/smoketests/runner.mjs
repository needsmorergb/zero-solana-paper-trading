#!/usr/bin/env node
// Phase 41 smoketest harness — CLI entry.
// Parses --filter=<platform>:<flow>[,<platform>:<flow>...], --headless,
// --update-baselines. Also reads ZERO_SMOKETEST_HEADLESS and
// ZERO_SMOKETEST_FILTER env vars (matches package.json house style).
//
// Discovers flow modules under tests/smoketests/flows/. Each flow module must
// export a default run({platform, headless, updateBaselines}) (or named `run`).
// Aggregates failures across flows (accumulator idiom — NOT exit-on-first).

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { PLATFORM_KEYS } from './harness/platforms.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FLOWS_DIR = path.join(__dirname, 'flows');

function parseArgs(argv) {
    const out = { filters: [], headless: false, updateBaselines: false };
    for (const arg of argv) {
        if (arg === '--headless') out.headless = true;
        else if (arg === '--update-baselines') out.updateBaselines = true;
        else if (arg.startsWith('--filter=')) {
            const val = arg.slice('--filter='.length);
            out.filters.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
        }
    }
    if (process.env.ZERO_SMOKETEST_HEADLESS === '1') out.headless = true;
    if (process.env.ZERO_SMOKETEST_FILTER) {
        out.filters.push(
            ...process.env.ZERO_SMOKETEST_FILTER.split(',').map((s) => s.trim()).filter(Boolean),
        );
    }
    return out;
}

// Flow-name aliases: map the numeric/long filename stem to the short tag used in
// --filter expressions. e.g. `01-boot-hud.mjs` filters as `<platform>:boot`.
const FLOW_TAG_ALIASES = {
    'boot-hud':           'boot',
    'shadow-trade':       'shadow',
    'trust-score':        'trust',
    'paywall-paper-trade': 'paywall',
    'tier-derivation':    'tier',
    'install-events':     'install',
};

function discoverFlows() {
    if (!fs.existsSync(FLOWS_DIR)) return [];
    const entries = fs.readdirSync(FLOWS_DIR);
    const flows = [];
    for (const entry of entries) {
        // Legacy convention: <platform>.<flow>.flow.mjs (per-platform-per-flow file)
        const legacy = entry.match(/^([a-z0-9]+)\.([a-z0-9-]+)\.flow\.mjs$/i);
        if (legacy) {
            flows.push({
                platform: legacy[1],
                flow: legacy[2],
                file: path.join(FLOWS_DIR, entry),
                iterate: false,
            });
            continue;
        }
        // Current convention (Plans 03/04/05): <NN>-<flow-name>.mjs — a single
        // flow file that iterates PLATFORM_KEYS internally. Expanded here into
        // one virtual <platform>:<flow> entry per platform so --filter works.
        const numbered = entry.match(/^(\d{2})-([a-z0-9-]+)\.mjs$/i);
        if (numbered) {
            const longTag = numbered[2];
            const flowTag = FLOW_TAG_ALIASES[longTag] || longTag;
            for (const platform of PLATFORM_KEYS) {
                flows.push({
                    platform,
                    flow: flowTag,
                    file: path.join(FLOWS_DIR, entry),
                    iterate: true,
                });
            }
        }
    }
    return flows;
}

function matchesFilter(flow, filters) {
    if (!filters.length) return true;
    const key = `${flow.platform}:${flow.flow}`;
    return filters.some((f) => {
        if (f === key) return true;
        const [pf, ff] = f.split(':');
        if (!pf || !ff) return false;
        const platformOk = pf === '*' || pf === flow.platform;
        const flowOk = ff === '*' || ff === flow.flow;
        return platformOk && flowOk;
    });
}

async function runFlow(flow, opts) {
    const start = Date.now();
    const url = pathToFileURL(flow.file).href;
    let mod;
    try {
        mod = await import(url);
    } catch (err) {
        return { ...flow, ok: false, ms: Date.now() - start, error: `import failed: ${err.message}` };
    }
    const run = typeof mod.run === 'function' ? mod.run : (typeof mod.default === 'function' ? mod.default : null);
    if (!run) {
        return { ...flow, ok: false, ms: Date.now() - start, error: 'no exported run() function' };
    }
    try {
        const result = await run({ platform: flow.platform, headless: opts.headless, updateBaselines: opts.updateBaselines });
        // Flows may return { passed, failures, skipped } instead of throwing.
        if (result && result.passed === false) {
            const fmsg = Array.isArray(result.failures) ? result.failures.join('; ') : 'flow reported failure';
            return { ...flow, ok: false, ms: Date.now() - start, error: fmsg };
        }
        if (result && result.skipped) {
            return { ...flow, ok: true, skipped: true, ms: Date.now() - start };
        }
        return { ...flow, ok: true, ms: Date.now() - start };
    } catch (err) {
        return { ...flow, ok: false, ms: Date.now() - start, error: err && err.stack ? err.stack : String(err) };
    }
}

function printSummary(results) {
    console.log('\n[smoketest] === Summary ===');
    if (!results.length) {
        console.log('[smoketest] no flows ran');
        return;
    }
    for (const r of results) {
        const tag = r.ok ? 'PASS' : 'FAIL';
        console.log(`[smoketest]   ${tag}  ${r.platform}:${r.flow}  (${r.ms}ms)`);
        if (!r.ok && r.error) console.log(`             ${r.error.split('\n')[0]}`);
    }
    const passed = results.filter((r) => r.ok).length;
    console.log(`[smoketest] ${passed}/${results.length} passed`);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    console.log('[smoketest] starting runner', JSON.stringify(opts));
    const flows = discoverFlows().filter((f) => matchesFilter(f, opts.filters));
    if (!flows.length) {
        console.log('[smoketest] no flows matched (Wave 2 plans add flow scripts)');
        printSummary([]);
        process.exit(0);
    }

    let failures = 0;
    const results = [];
    for (const flow of flows) {
        console.log(`\n[smoketest] running ${flow.platform}:${flow.flow}`);
        const result = await runFlow(flow, opts);
        results.push(result);
        if (!result.ok) {
            failures += 1;
            console.error(`[smoketest] FAIL ${flow.platform}:${flow.flow}: ${result.error}`);
        }
    }

    printSummary(results);
    process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('[smoketest] runner crashed:', err && err.stack ? err.stack : err);
    process.exit(2);
});
