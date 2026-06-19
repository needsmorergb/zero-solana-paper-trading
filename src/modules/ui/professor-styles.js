export const PROFESSOR_CSS = `
/* Professor Trade Critique Popup */
.professor-overlay {
  position: fixed;
  z-index: 2147483647;
  display: flex;
  flex-direction: column;
  pointer-events: auto;
  animation: professorFadeIn 0.3s ease-out;
}

.professor-overlay * {
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

.professor-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 500px;
  animation: professorSlideIn 0.4s ease-out;
}

.professor-image {
  width: 180px;
  height: 180px;
  border-radius: 50%;
  object-fit: cover;
  border: 4px solid #6366f1;
  box-shadow: 0 0 30px rgba(99,102,241,0.4);
  margin-bottom: -20px;
  z-index: 1;
}

.professor-bubble {
  background: linear-gradient(145deg, #1e293b, #0f172a);
  border: 2px solid rgba(99,102,241,0.4);
  border-radius: 20px;
  padding: 25px 30px;
  color: #f1f5f9;
  font-size: 15px;
  line-height: 1.6;
  box-shadow: 0 10px 40px rgba(0,0,0,0.5);
  position: relative;
  text-align: center;
}

.professor-bubble::before {
  content: '';
  position: absolute;
  top: -15px;
  left: 50%;
  transform: translateX(-50%);
  border: 12px solid transparent;
  border-bottom-color: rgba(99,102,241,0.4);
}

.professor-bubble::after {
  content: '';
  position: absolute;
  top: -11px;
  left: 50%;
  transform: translateX(-50%);
  border: 10px solid transparent;
  border-bottom-color: #1e293b;
}

.professor-title {
  font-size: 18px;
  font-weight: 900;
  color: #a5b4fc;
  margin-bottom: 12px;
}

.professor-message {
  margin-bottom: 15px;
  color: #e2e8f0;
}

.professor-stats {
  background: rgba(15,23,42,0.5);
  border-radius: 12px;
  padding: 12px 16px;
  margin: 15px 0;
  font-size: 13px;
  text-align: left;
}

.professor-stats div {
  margin: 4px 0;
  color: #94a3b8;
}

.professor-stats span {
  color: #f1f5f9;
  font-weight: 700;
}

.professor-dismiss {
  margin-top: 15px;
  background: linear-gradient(135deg, #6366f1, #4f46e5);
  border: none;
  color: white;
  padding: 10px 30px;
  border-radius: 10px;
  cursor: pointer;
  font-weight: 700;
  font-size: 14px;
  transition: all 0.2s;
}

.professor-dismiss:hover {
  background: linear-gradient(135deg, #818cf8, #6366f1);
  transform: scale(1.05);
}

/* Tutorial / Walkthrough Mode */
.professor-overlay.tutorial-mode {
  background: transparent !important;
  pointer-events: none !important;
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.professor-overlay.tutorial-mode .professor-container {
  pointer-events: auto !important;
}
.highlight-active {
  outline: 3px solid #14b8a6 !important;
  outline-offset: 4px !important;
  box-shadow: 0 0 30px rgba(20,184,166,0.8) !important;
  animation: highlightGlow 1.5s ease-in-out infinite !important;
}
@keyframes highlightGlow {
  0%, 100% { outline-color: #14b8a6; box-shadow: 0 0 20px rgba(20,184,166,0.6); }
  50% { outline-color: #5eead4; box-shadow: 0 0 40px rgba(20,184,166,1); }
}

/* ===== Professor Posture System (CSS-only emotion simulation) ===== */

/* Neutral: idle breathing, calm presence */
.professor-image.posture-neutral {
  transform: rotate(0deg) translateY(0) scale(1);
  animation: professor-breathe 8s ease-in-out infinite;
}

/* Instruct: slight forward lean, engaged teaching */
.professor-image.posture-instruct {
  transform: rotate(-2deg) translateY(-3px) scale(1.02);
  animation: professor-tilt 10s ease-in-out infinite;
}

/* Thinking: contemplative tilt, slightly dimmed */
.professor-image.posture-thinking {
  transform: rotate(3deg) translateY(2px) scale(0.98);
  opacity: 0.92;
  animation: professor-breathe 6s ease-in-out infinite;
}

/* Encourage: brief micro nod, then settle */
.professor-image.posture-encourage {
  animation: professor-nod 0.4s ease-out, professor-breathe 7s ease-in-out infinite 0.4s;
}

/* Warn: soft red glow, short shake then stop */
.professor-image.posture-warn {
  animation: professor-shake 350ms ease-in-out;
  filter: drop-shadow(0 0 8px rgba(239, 68, 68, 0.5));
  border-color: rgba(239, 68, 68, 0.6);
}

/* Elite: premium crisp outline, purple rim light, minimal movement */
.professor-image.posture-elite {
  transform: rotate(-1deg) translateY(-4px) scale(1.02);
  filter: drop-shadow(0 0 12px rgba(139, 92, 246, 0.6));
  border-color: #8b5cf6;
  animation: professor-tilt 12s ease-in-out infinite;
}

/* ===== Posture Animations ===== */

@keyframes professor-breathe {
  0%, 100% { transform: scale(1) translateY(0); }
  50% { transform: scale(1.015) translateY(-2px); }
}

@keyframes professor-tilt {
  0%, 100% { transform: rotate(-2deg) translateY(-3px) scale(1.02); }
  50% { transform: rotate(2deg) translateY(-1px) scale(1.02); }
}

@keyframes professor-nod {
  0%, 100% { transform: translateY(0) rotate(0deg); }
  30% { transform: translateY(-4px) rotate(-1deg); }
  60% { transform: translateY(-2px) rotate(1deg); }
}

@keyframes professor-shake {
  0%, 100% { transform: translateX(0); }
  15% { transform: translateX(-3px); }
  30% { transform: translateX(3px); }
  45% { transform: translateX(-3px); }
  60% { transform: translateX(3px); }
  75% { transform: translateX(-2px); }
  90% { transform: translateX(2px); }
}
`;
