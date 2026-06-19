// Node smoke: ENTRY-05 + ENTRY-06 grep guards for welcome.js.
//
// Phase 36-01 deletes the new-vs-experienced fork, the starting-SOL stepper,
// the terminal-select screen, and the multi-screen sequencing logic. This
// smoke ensures none of those tokens regress into the rebuilt welcome.js.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, '../src/welcome/welcome.js');
const src = readFileSync(file, 'utf8');

const FORBIDDEN = [
    'pathSelect',
    'startingSol',
    'terminalSelect',
    'getScreenSequence',
    'selectedPath',
    'finishOnboarding',
    'handleSkip',
];

const violations = FORBIDDEN.filter((t) => src.includes(t));
if (violations.length) {
    console.error('[welcome-no-fork] Forbidden tokens still present:', violations);
    process.exit(1);
}
console.log('[welcome-no-fork] OK — fork/stepper/terminal-select tokens absent');
