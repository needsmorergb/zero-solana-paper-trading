/**
 * Coach Tips Styles - CSS for toast notifications.
 */

export const COACH_TIPS_CSS = `
/* ===== Coach Tips Toast ===== */
.coach-toast {
  position: fixed;
  bottom: 24px;
  left: 24px;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  max-width: 380px;
  background: linear-gradient(145deg, #1e293b, #0f172a);
  border: 1px solid rgba(20, 184, 166, 0.3);
  border-radius: 14px;
  padding: 14px 16px;
  pointer-events: auto;
  z-index: 2147483647;
  animation: coachToastSlideIn 0.3s ease-out;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

.coach-toast * {
  box-sizing: border-box;
}

/* Posture-based styling */
.coach-toast.warn {
  border-color: rgba(239, 68, 68, 0.4);
  box-shadow:
    0 8px 32px rgba(0, 0, 0, 0.4),
    0 0 20px rgba(239, 68, 68, 0.15);
}

.coach-toast.thinking {
  border-color: rgba(139, 92, 246, 0.3);
}

.coach-toast.fade-out {
  animation: coachToastFadeOut 0.3s ease-out forwards;
}

/* Professor image */
.coach-toast .toast-professor {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #14b8a6;
  flex-shrink: 0;
}

.coach-toast.warn .toast-professor {
  border-color: #ef4444;
}

.coach-toast.thinking .toast-professor {
  border-color: #8b5cf6;
}

/* Toast content */
.coach-toast .toast-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.coach-toast .toast-message {
  font-size: 13px;
  color: #e2e8f0;
  line-height: 1.5;
}

.coach-toast .toast-elite {
  font-size: 11px;
  color: #8b5cf6;
  line-height: 1.4;
  padding-top: 4px;
  border-top: 1px solid rgba(139, 92, 246, 0.2);
}

/* Close button */
.coach-toast .toast-close {
  background: none;
  border: none;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
  transition: color 0.2s;
  flex-shrink: 0;
}

.coach-toast .toast-close:hover {
  color: #94a3b8;
}

/* ===== Animations ===== */
@keyframes coachToastSlideIn {
  from {
    opacity: 0;
    transform: translateX(-20px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

@keyframes coachToastFadeOut {
  from {
    opacity: 1;
  }
  to {
    opacity: 0;
  }
}
`;
