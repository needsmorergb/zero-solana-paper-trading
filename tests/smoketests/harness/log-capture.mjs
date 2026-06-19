// Phase 41 smoketest harness — event-driven console log capture.
// Subscribes via page.on('console', ...) — never polled. waitFor() first scans
// the already-captured buffer (a log may have arrived before the caller awaits),
// then attaches a one-shot listener with a timeout. assertNotSeen is a sync
// negative-assertion scan (per the project conventions "Bridge Detection Silent Failures").

/**
 * Attach a console-log buffer to a page.
 * @param {import('playwright').Page} page
 * @returns {{
 *   buffer: Array<{ts: number, text: string, type: string}>,
 *   waitFor: (substring: string, timeoutMs?: number) => Promise<{ts: number, text: string, type: string}>,
 *   assertNotSeen: (substring: string) => void,
 *   detach: () => void,
 * }}
 */
export function attachLogCapture(page) {
    const buffer = [];
    const handler = (msg) => {
        buffer.push({ ts: Date.now(), text: msg.text(), type: msg.type() });
    };
    page.on('console', handler);

    function waitFor(substring, timeoutMs = 30000) {
        return new Promise((resolve, reject) => {
            // First sweep — the message may already be in the buffer.
            const existing = buffer.find((entry) => entry.text.includes(substring));
            if (existing) {
                resolve(existing);
                return;
            }
            let settled = false;
            const oneShot = (msg) => {
                const text = msg.text();
                if (settled || !text.includes(substring)) return;
                settled = true;
                clearTimeout(timer);
                page.off('console', oneShot);
                resolve({ ts: Date.now(), text, type: msg.type() });
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                page.off('console', oneShot);
                reject(new Error(`[smoketest:logs] timeout after ${timeoutMs}ms waiting for: ${substring}`));
            }, timeoutMs);
            page.on('console', oneShot);
        });
    }

    function assertNotSeen(substring) {
        const hit = buffer.find((entry) => entry.text.includes(substring));
        if (hit) {
            throw new Error(`[smoketest:logs] unexpected log present: ${substring} -> ${hit.text}`);
        }
    }

    function detach() {
        page.off('console', handler);
    }

    return { buffer, waitFor, assertNotSeen, detach };
}
