"""
Playwright smoke for CoachingBanner shadow-DOM CSS fix.

Loads test/playwright-fixture/harness.html, which:
1. Sets up two shadow roots (pnl-hud, buy-hud) like OverlayManager does
2. Loads the bundled CoachingBanner IIFE
3. Exposes window.__test.run('pnl' | 'buy') and window.__test.runUnstyled()

We assert:
- Banner rendered INSIDE shadow root (with injectStyles called) has the gradient
  background, the 12px padding, the 8px border-radius, etc.
- Banner rendered OUTSIDE in document.body has NONE of those styles (proves the
  styles are correctly scoped to the shadow root, not leaking to document)
- The pause button is styled (padding, border-radius, background) — not raw UA default
"""

from pathlib import Path
from playwright.sync_api import sync_playwright

FIXTURE = Path(__file__).parent / "harness.html"
URL = f"file:///{FIXTURE.as_posix().replace(':', '|', 1)}"
# Playwright handles file:// URIs; on Windows the format is file:///C:/...
URL = "file:///" + str(FIXTURE).replace("\\", "/")

EXPECTED_GRADIENT_HINT = "linear-gradient"
EXPECTED_PADDING_PX = "12px"
EXPECTED_BORDER_RADIUS = "8px"
EXPECTED_MARGIN_TOP = "8px"

failures = []


def check(label, result, expect_styled):
    print(f"\n=== {label} ===")
    for k, v in result.items():
        print(f"  {k}: {v}")

    if expect_styled:
        if EXPECTED_GRADIENT_HINT not in result["bannerBackground"]:
            failures.append(f"{label}: expected gradient background, got {result['bannerBackground']!r}")
        if EXPECTED_PADDING_PX not in result["bannerPadding"]:
            failures.append(f"{label}: expected padding to contain {EXPECTED_PADDING_PX}, got {result['bannerPadding']!r}")
        if EXPECTED_BORDER_RADIUS not in result["bannerBorderRadius"]:
            failures.append(f"{label}: expected border-radius {EXPECTED_BORDER_RADIUS}, got {result['bannerBorderRadius']!r}")
        if EXPECTED_MARGIN_TOP not in result["bannerMarginTop"]:
            failures.append(f"{label}: expected margin-top {EXPECTED_MARGIN_TOP}, got {result['bannerMarginTop']!r}")
        # Pause button must have non-default styling (background should NOT be default UA grey)
        # The CSS specifies background and padding for .coaching-pause; verify padding != "0px"
        if result["pauseButtonPadding"] == "0px" or result["pauseButtonPadding"] == "":
            failures.append(f"{label}: pause button has no padding ({result['pauseButtonPadding']!r}) — CSS not applied")
    else:
        # Unstyled control: should NOT have gradient bg or 12px padding
        if EXPECTED_GRADIENT_HINT in result["bannerBackground"]:
            failures.append(
                f"{label}: control banner unexpectedly has gradient background — coaching styles leaked to document.head"
            )
        if EXPECTED_PADDING_PX in result["bannerPadding"]:
            failures.append(
                f"{label}: control banner unexpectedly has 12px padding — coaching styles leaked to document.head"
            )


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page()

        console_msgs = []
        page.on("console", lambda m: console_msgs.append(f"[{m.type}] {m.text}"))
        page.on("pageerror", lambda e: console_msgs.append(f"[pageerror] {e}"))

        page.goto(URL)
        page.wait_for_load_state("networkidle")

        # Verify the bundle loaded
        ready = page.evaluate("() => !!window.__test && !!window.__test.CoachingBanner")
        if not ready:
            print("PAGE CONSOLE:")
            for m in console_msgs:
                print(f"  {m}")
            print("FAIL: harness did not initialize — CoachingBanner not exposed on window.__test")
            browser.close()
            exit(1)

        # Test 1: render inside pnl-hud shadow (Shadow Mode fallback target)
        result_pnl = page.evaluate("() => window.__test.run('pnl')")
        check("Shadow root via pnl-hud (the case from the bug screenshot)", result_pnl, expect_styled=True)

        # Test 2: render inside buy-hud shadow (Paper Mode primary target)
        result_buy = page.evaluate("() => window.__test.run('buy')")
        check("Shadow root via buy-hud", result_buy, expect_styled=True)

        # Test 3: unstyled control in document.body (proves styles don't leak)
        result_unstyled = page.evaluate("() => window.__test.runUnstyled()")
        check("Control banner in document.body (unstyled)", result_unstyled, expect_styled=False)

        # Take a screenshot for visual verification
        screenshot_path = Path(__file__).parent / "result.png"
        page.screenshot(path=str(screenshot_path), full_page=True)
        print(f"\nScreenshot saved to: {screenshot_path}")

        browser.close()

    if failures:
        print("\n=== FAILURES ===")
        for f in failures:
            print(f"  - {f}")
        exit(1)
    else:
        print("\n=== ALL ASSERTIONS PASS ===")


if __name__ == "__main__":
    main()
