// Plan 37-05 — Recap modal styles.
// Visual language matches buy-hud / pnl-hud: dark #0d1117 background, teal #14b8a6 accent.

export const RECAP_MODAL_STYLES = `
#zeroRecapModal {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(4px);
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 13px;
  color: #e6edf3;
  pointer-events: auto;
}

#zeroRecapModal .recapCard {
  position: relative;
  width: min(440px, calc(100vw - 32px));
  background: #0d1117;
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 14px;
  padding: 28px 26px 24px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(20, 184, 166, 0.08);
  animation: zeroRecapEnter 180ms ease-out;
}

@keyframes zeroRecapEnter {
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

#zeroRecapModal .recapClose {
  position: absolute;
  top: 10px;
  right: 12px;
  width: 28px;
  height: 28px;
  border: 0;
  background: transparent;
  color: #6e7681;
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  border-radius: 6px;
  transition: background 120ms, color 120ms;
}

#zeroRecapModal .recapClose:hover {
  background: rgba(255, 255, 255, 0.06);
  color: #e6edf3;
}

#zeroRecapModal .recapHeadline {
  font-size: 18px;
  font-weight: 700;
  color: #e6edf3;
  letter-spacing: -0.01em;
  margin: 0 0 12px 0;
  padding-right: 24px;
}

#zeroRecapModal .recapBody {
  font-size: 13px;
  line-height: 1.55;
  color: #b1bac4;
  margin: 0 0 22px 0;
}

#zeroRecapModal .recapPrimary {
  display: block;
  width: 100%;
  padding: 12px 16px;
  background: #14b8a6;
  color: #0d1117;
  border: 0;
  border-radius: 10px;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
  transition: background 120ms, transform 80ms;
  margin: 0 0 10px 0;
}

#zeroRecapModal .recapPrimary:hover {
  background: #2dd4bf;
}

#zeroRecapModal .recapPrimary:active {
  transform: translateY(1px);
}

#zeroRecapModal .recapSecondary {
  display: block;
  width: 100%;
  padding: 11px 16px;
  background: transparent;
  color: #e6edf3;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background 120ms, border-color 120ms;
  margin: 0 0 12px 0;
}

#zeroRecapModal .recapSecondary:hover {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(20, 184, 166, 0.4);
}

#zeroRecapModal .recapTertiary {
  display: block;
  text-align: center;
  font-size: 12px;
  color: #14b8a6;
  text-decoration: none;
  padding: 6px;
  cursor: pointer;
  background: transparent;
  border: 0;
  width: 100%;
}

#zeroRecapModal .recapTertiary:hover {
  text-decoration: underline;
  color: #2dd4bf;
}
`;
