// Import and re-export IDS from separate file
export { IDS } from "./ids.js";

// Import all style modules
import { COMMON_CSS } from "./common-styles.js";
import { BANNER_CSS } from "./banner-styles.js";
import { PNL_HUD_CSS } from "./pnl-hud-styles.js";
import { BUY_HUD_CSS } from "./buy-hud-styles.js";
import { MODALS_CSS } from "./modals-styles.js";
import { PROFESSOR_CSS } from "./professor-styles.js";
import { THEME_OVERRIDES_CSS } from "./theme-overrides.js";
import { ELITE_CSS } from "./elite-styles.js";
import { SETTINGS_PANEL_CSS } from "./settings-panel-styles.js";
import { MODES_CSS } from "./modes-styles.js";
import { SHADOW_INSIGHTS_CSS } from "./shadow-insights-styles.js";
import { SHADOW_HUD_CSS } from "./shadow-hud-styles.js";
import { MARKET_CONTEXT_CSS } from "./market-context-styles.js";
import { PROFESSOR_MODAL_CSS } from "./professor-modal-styles.js";
// Onboarding & Coach Tips (v4)
import { ONBOARDING_CSS } from "./onboarding-styles.js";
import { COACH_TIPS_CSS } from "./coach-tips-styles.js";
import { AFTER_ACTION_REVIEW_CSS } from "./after-action-review.js";
import { ELITE_NUDGE_CSS } from "./elite-nudge.js";

// Concatenate all CSS modules
export const CSS =
  COMMON_CSS +
  BANNER_CSS +
  PNL_HUD_CSS +
  BUY_HUD_CSS +
  MODALS_CSS +
  PROFESSOR_CSS +
  THEME_OVERRIDES_CSS +
  ELITE_CSS +
  SETTINGS_PANEL_CSS +
  MODES_CSS +
  SHADOW_INSIGHTS_CSS +
  SHADOW_HUD_CSS +
  MARKET_CONTEXT_CSS +
  PROFESSOR_MODAL_CSS +
  ONBOARDING_CSS +
  COACH_TIPS_CSS +
  AFTER_ACTION_REVIEW_CSS +
  ELITE_NUDGE_CSS;
