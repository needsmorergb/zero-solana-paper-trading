/**
 * Market Context View Model Builder
 * Transforms ContextResponseV1 + SocialXProfile into a renderable view model.
 *
 * Guarantee: No field in the output ever contains "Data unavailable".
 * Every field has a deterministic { display, status } pair based on FieldStatus.
 *
 * @typedef {import('../socialx/types.js').FieldStatus} FieldStatus
 * @typedef {import('../socialx/types.js').SocialXProfile} SocialXProfile
 * @typedef {import('./client.js').ContextResponseV1} ContextResponseV1
 */

import { FIELD_STATUS } from "../socialx/types.js";
import { statusToText } from "./statusText.js";

/**
 * @typedef {Object} VMField
 * @property {*} value - Raw value (may be null)
 * @property {string} display - User-facing display string (never "Data unavailable")
 * @property {FieldStatus} status - Field-level status
 */

/**
 * @typedef {Object} MarketContextVM
 * @property {{ handle: VMField, url: VMField, age: VMField, followers: VMField, bio: VMField, caInBio: VMField, caInPinned: VMField, recentTweets: VMField, caMentions: VMField, renameCount: VMField, botScore: VMField, listedCount: VMField, followingCount: VMField, communities: { items: Array<{ name: string, url: string, display: string }>, status: FieldStatus, statusDisplay: string } }} xAccount
 * @property {{ domain: VMField, url: VMField, domainAge: VMField, contentSummary: VMField, narrativeConsistency: VMField }} website
 * @property {{ knownLaunches: VMField, recentLaunches: VMField, historicalSummary: VMField }} developer
 * @property {{ confidence: string, score: number|null, availableSignals: number, totalSignals: number, criticalChecks: Array<{ label: string, detail: string, status: string }>, surfaceSignals: Array<{ label: string, detail: string, status: string }>, trustDrivers: Array<{ label: string, detail: string, status: string }> }|null} confidence
 * @property {string|null} lastUpdated
 */

/**
 * Create a VMField.
 * @param {*} value
 * @param {string} display
 * @param {FieldStatus} status
 * @returns {VMField}
 */
function field(value, display, status) {
  return { value, display, status };
}

/**
 * Create a VMField for a "not supported" Phase 1 field.
 * @returns {VMField}
 */
function phase1NotFetched() {
  return field(null, "Not fetched in Phase 1", FIELD_STATUS.NOT_SUPPORTED);
}

/**
 * Create a VMField whose status depends on enrichment availability.
 * @param {FieldStatus} enrichmentStatus
 * @returns {VMField}
 */
function enrichmentField(enrichmentStatus) {
  return field(
    null,
    statusToText(enrichmentStatus || FIELD_STATUS.NOT_SUPPORTED),
    enrichmentStatus || FIELD_STATUS.NOT_SUPPORTED
  );
}

/**
 * Truncate a URL for display.
 * @param {string} url
 * @returns {string}
 */
function truncateUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.pathname.length > 1 ? u.pathname.slice(0, 20) + "..." : "");
  } catch (_) {
    return url.slice(0, 30) + "...";
  }
}

/**
 * Truncate a Solana address for display.
 * @param {string} addr
 * @returns {string}
 */
function truncateAddress(addr) {
  if (!addr || addr.length < 12) return addr || "";
  return addr.slice(0, 6) + "\u2026" + addr.slice(-4);
}

/**
 * Format a large number with K/M suffix.
 * @param {number} n
 * @returns {string}
 */
function formatCount(n) {
  if (n == null) return "";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

/**
 * Build the complete Market Context view model.
 * @param {ContextResponseV1|null} context
 * @param {SocialXProfile|null} social
 * @param {import('../rugcheck/client.js').RugcheckResult|null} rugcheck
 * @param {{ score: number|null, confidence: string, availableSignals: number, totalSignals: number, penalties?: string[] }|null} scoring
 * @returns {MarketContextVM}
 */
export function buildMarketContextViewModel(context, social, rugcheck = null, scoring = null) {
  return {
    xAccount: _buildXAccountVM(context, social),
    website: _buildWebsiteVM(context),
    developer: _buildDeveloperVM(context),
    confidence: _buildConfidenceVM(context, social, rugcheck, scoring),
    lastUpdated: context?.fetchedAt || null,
    fetchedAt: context?.fetchedAt || null,
  };
}

/**
 * Build X Account tab VM.
 * Maps enriched twitter154 fields when available.
 * Falls back to status-driven text for unenriched fields.
 */
function _buildXAccountVM(context, social) {
  const presence = social?.presence || false;
  const xStatus = context?.links?.x?.status || FIELD_STATUS.MISSING_IDENTIFIER;
  const profile = context?.x?.profile;
  const enrichStatus = profile?.enrichmentStatus || FIELD_STATUS.NOT_SUPPORTED;
  const isEnriched = enrichStatus === FIELD_STATUS.OK || enrichStatus === FIELD_STATUS.STALE_CACHED;

  // X Communities from context API
  const xComm = context?.x?.communities;
  const commStatus = xComm?.status || FIELD_STATUS.NOT_SUPPORTED;
  const commItems = (xComm?.items || []).map((item) => ({
    name: item.name || "X Community",
    url: item.url || "",
    display: item.name || "X Community",
    memberCount: item.memberCount ?? null,
    activityLevel: item.activityLevel || "unknown",
  }));

  // Age: from twitter154 enrichment or fallback
  let ageField;
  if (isEnriched && profile.accountAgeDays != null) {
    const days = profile.accountAgeDays;
    const display = days >= 365 ? `${(days / 365).toFixed(1)} years` : `${days} days`;
    ageField = field(days, display, enrichStatus);
  } else {
    ageField = enrichmentField(enrichStatus);
  }

  // Followers: from twitter154 enrichment
  let followersField;
  if (isEnriched && profile.followerCount != null) {
    followersField = field(profile.followerCount, formatCount(profile.followerCount), enrichStatus);
  } else {
    followersField = enrichmentField(enrichStatus);
  }

  // CA mentions: from twitter154 enrichment
  let caMentionsField;
  if (isEnriched && profile.caMentionCount != null) {
    const cnt = profile.caMentionCount;
    const display =
      cnt === 0
        ? "None found in recent tweets"
        : `${cnt} mention${cnt !== 1 ? "s" : ""} in recent tweets`;
    caMentionsField = field(cnt, display, enrichStatus);
  } else {
    caMentionsField = enrichmentField(enrichStatus);
  }

  // Rename count: from KV tracking
  let renameCountField;
  if (isEnriched && profile.renameCount != null) {
    const cnt = profile.renameCount;
    const display =
      cnt === 0 ? "No renames observed" : `${cnt} rename${cnt !== 1 ? "s" : ""} observed`;
    renameCountField = field(cnt, display, enrichStatus);
  } else {
    renameCountField = enrichmentField(enrichStatus);
  }

  // Bot likelihood score: from twitter154 enrichment
  let botScoreField;
  const botScore = profile?.botLikelihoodScore;
  if (botScore != null) {
    const display =
      botScore < 20
        ? "Organic"
        : botScore < 50
          ? botScore + " — Moderate"
          : botScore + " — High Risk";
    const status = FIELD_STATUS.OK; // Always OK — risk level conveyed in display string, not status
    botScoreField = field(botScore, display, status);
  } else {
    botScoreField = enrichmentField(enrichStatus);
  }

  // Listed count: from twitter154 enrichment
  let listedCountField;
  const listedCount = profile?.listedCount;
  const followerCountForRatio = profile?.followerCount;
  if (listedCount != null) {
    let display = formatCount(listedCount) + " listed";
    if (followerCountForRatio != null && followerCountForRatio > 0) {
      const ratio = ((listedCount / followerCountForRatio) * 100).toFixed(2);
      display = formatCount(listedCount) + " listed (" + ratio + "%)";
    }
    listedCountField = field(listedCount, display, FIELD_STATUS.OK);
  } else {
    listedCountField = enrichmentField(enrichStatus);
  }

  // Following count: from twitter154 enrichment
  let followingCountField;
  const followingCount = profile?.followingCount;
  if (followingCount != null) {
    followingCountField = field(followingCount, formatCount(followingCount), FIELD_STATUS.OK);
  } else {
    followingCountField = enrichmentField(enrichStatus);
  }

  let bioField;
  const description = profile?.description;
  if (isEnriched && description != null) {
    const trimmed = description.trim();
    const display =
      trimmed.length > 120 ? trimmed.slice(0, 120).trimEnd() + "..." : (trimmed || "No bio");
    bioField = field(description, display, FIELD_STATUS.OK);
  } else {
    bioField = enrichmentField(enrichStatus);
  }

  let caInBioField;
  const caInBio = profile?.caInBio;
  if (caInBio === true) {
    caInBioField = field(true, "CA found in bio", FIELD_STATUS.OK);
  } else if (caInBio === false) {
    caInBioField = field(false, "Not in bio", FIELD_STATUS.OK);
  } else {
    caInBioField = enrichmentField(enrichStatus);
  }

  return {
    handle: field(
      social?.handle || null,
      social?.handle || statusToText(social?.status || FIELD_STATUS.MISSING_IDENTIFIER),
      presence ? FIELD_STATUS.OK : FIELD_STATUS.MISSING_IDENTIFIER
    ),
    url: field(
      social?.url || null,
      social?.url ? truncateUrl(social.url) : statusToText(xStatus),
      social?.url ? FIELD_STATUS.OK : xStatus
    ),
    age: ageField,
    followers: followersField,
    bio: bioField,
    caInBio: caInBioField,
    caInPinned: phase1NotFetched(),
    recentTweets: phase1NotFetched(),
    caMentions: caMentionsField,
    renameCount: renameCountField,
    botScore: botScoreField,
    listedCount: listedCountField,
    followingCount: followingCountField,
    communities: {
      items: commItems,
      status: commStatus,
      statusDisplay: statusToText(commStatus),
    },
  };
}

/**
 * Build Website tab VM.
 * Domain and URL come from the Context API.
 * Domain age, content summary come from the API when available.
 * Narrative consistency requires CF worker (NOT_SUPPORTED in Phase 1).
 */
function _buildWebsiteVM(context) {
  const ws = context?.website;
  const hasUrl = !!ws?.url;

  return {
    domain: field(
      ws?.domain || null,
      ws?.domain || statusToText(FIELD_STATUS.MISSING_IDENTIFIER),
      ws?.domain ? FIELD_STATUS.OK : FIELD_STATUS.MISSING_IDENTIFIER
    ),
    url: field(
      ws?.url || null,
      ws?.url ? truncateUrl(ws.url) : statusToText(FIELD_STATUS.MISSING_IDENTIFIER),
      hasUrl ? FIELD_STATUS.OK : FIELD_STATUS.MISSING_IDENTIFIER
    ),
    domainAge: field(
      ws?.domainAgeDays ?? null,
      ws?.domainAgeDays != null
        ? `${ws.domainAgeDays} days`
        : statusToText(hasUrl ? FIELD_STATUS.NOT_SUPPORTED : FIELD_STATUS.MISSING_IDENTIFIER),
      ws?.domainAgeDays != null
        ? FIELD_STATUS.OK
        : hasUrl
          ? FIELD_STATUS.NOT_SUPPORTED
          : FIELD_STATUS.MISSING_IDENTIFIER
    ),
    contentSummary: field(
      ws?.title || ws?.metaDescription || null,
      ws?.title ||
        ws?.metaDescription ||
        statusToText(hasUrl ? FIELD_STATUS.NOT_SUPPORTED : FIELD_STATUS.MISSING_IDENTIFIER),
      ws?.title || ws?.metaDescription
        ? FIELD_STATUS.OK
        : hasUrl
          ? FIELD_STATUS.NOT_SUPPORTED
          : FIELD_STATUS.MISSING_IDENTIFIER
    ),
    narrativeConsistency: field(
      null,
      statusToText(FIELD_STATUS.NOT_SUPPORTED),
      FIELD_STATUS.NOT_SUPPORTED
    ),
  };
}

/**
 * Build Developer tab VM.
 * Helius enrichment provides authority signals, deployer info, and token history.
 */
function _buildDeveloperVM(context) {
  const dev = context?.dev;
  const devStatus = dev?.status || FIELD_STATUS.NOT_SUPPORTED;
  // When devStatus is OK but a field is null, the API queried successfully
  // but couldn't determine the value — show a meaningful fallback, not "".
  const nullFallback = devStatus === FIELD_STATUS.OK ? "Unknown" : statusToText(devStatus);
  const nullStatus = devStatus === FIELD_STATUS.OK ? FIELD_STATUS.NOT_SUPPORTED : devStatus;

  // --- Authority fields (Tier 1) ---
  // mintAuthority: null = revoked (safe), string = active (risk), undefined = not fetched
  let mintAuthField;
  if (dev?.mintAuthority === null) {
    mintAuthField = field(null, "Revoked", FIELD_STATUS.OK);
  } else if (typeof dev?.mintAuthority === "string") {
    mintAuthField = field(
      dev.mintAuthority,
      `Active \u2014 ${truncateAddress(dev.mintAuthority)}`,
      FIELD_STATUS.OK
    );
  } else {
    mintAuthField = field(null, nullFallback, nullStatus);
  }

  let freezeAuthField;
  if (dev?.freezeAuthority === null) {
    freezeAuthField = field(null, "Revoked", FIELD_STATUS.OK);
  } else if (typeof dev?.freezeAuthority === "string") {
    freezeAuthField = field(
      dev.freezeAuthority,
      `Active \u2014 ${truncateAddress(dev.freezeAuthority)}`,
      FIELD_STATUS.OK
    );
  } else {
    freezeAuthField = field(null, nullFallback, nullStatus);
  }

  let metadataField;
  if (dev?.metadataMutable === false) {
    metadataField = field(false, "Immutable", FIELD_STATUS.OK);
  } else if (dev?.metadataMutable === true) {
    metadataField = field(true, "Mutable", FIELD_STATUS.OK);
  } else {
    metadataField = field(null, nullFallback, nullStatus);
  }

  // --- Holdings field (Tier 1b) ---
  let devHoldingsField;
  if (dev?.devHoldingsPct != null) {
    const pct = dev.devHoldingsPct;
    const display = pct < 0.01 ? "< 0.01%" : pct < 1 ? `${pct.toFixed(2)}%` : `${pct.toFixed(1)}%`;
    devHoldingsField = field(pct, display, FIELD_STATUS.OK);
  } else {
    devHoldingsField = field(null, nullFallback, nullStatus);
  }

  // --- Deployer balance (Tier 2) ---
  let deployerBalanceField;
  if (dev?.deployerBalanceSol != null) {
    const sol = dev.deployerBalanceSol;
    const display = sol < 0.01 ? "< 0.01 SOL" : `${sol.toFixed(2)} SOL`;
    deployerBalanceField = field(sol, display, FIELD_STATUS.OK);
  } else {
    deployerBalanceField = field(null, nullFallback, nullStatus);
  }

  // --- Deployer wallet age (Tier 2) ---
  let deployerAgeField;
  if (dev?.deployerAgeDays != null) {
    const days = dev.deployerAgeDays;
    const display =
      days >= 365 ? `${(days / 365).toFixed(1)} years` : days === 0 ? "< 1 day" : `${days} days`;
    deployerAgeField = field(days, display, FIELD_STATUS.OK);
  } else {
    deployerAgeField = field(null, nullFallback, nullStatus);
  }

  // --- Recent mints in 7 days (Tier 2) ---
  let recentMints7dField;
  if (dev?.recentMints7d != null) {
    const cnt = dev.recentMints7d;
    recentMints7dField = field(cnt, `${cnt} token${cnt !== 1 ? "s" : ""} in 7d`, FIELD_STATUS.OK);
  } else {
    recentMints7dField = field(null, nullFallback, nullStatus);
  }

  // --- Holder concentration (Tier 3, top-10 wallets % of supply) ---
  let holderConcentrationField;
  if (dev?.holderConcentrationPct != null) {
    const pct = dev.holderConcentrationPct;
    const display = pct < 1 ? "< 1%" : `${pct.toFixed(1)}%`;
    holderConcentrationField = field(pct, display, FIELD_STATUS.OK);
  } else {
    // Use literal 'Unavailable' — NOT nullFallback. "Not detected" implies a search
    // came up empty; "Unavailable" accurately conveys the data was not provided.
    holderConcentrationField = field(null, "Unavailable", FIELD_STATUS.NOT_SUPPORTED);
  }

  // --- Deployer reputation label (derived from existing mint count fields, no new RPC) ---
  let deployerReputationField;
  const recent7 = typeof dev?.recentMints7d === "number" ? dev.recentMints7d : null;
  const total30 = typeof dev?.deployerMints30d === "number" ? dev.deployerMints30d : null;
  if (recent7 == null && total30 == null) {
    deployerReputationField = field(null, "Unavailable", FIELD_STATUS.NOT_SUPPORTED);
  } else {
    let label;
    if ((recent7 ?? 0) >= 5) {
      label = "Serial Launcher";
    } else if ((total30 ?? 0) >= 3) {
      label = "Experienced";
    } else if ((total30 ?? 0) >= 1) {
      label = "Active";
    } else {
      label = "New";
    }
    deployerReputationField = field(label, label, FIELD_STATUS.OK);
  }

  return {
    // Identity
    knownLaunches: field(
      dev?.deployer || null,
      dev?.deployer ? truncateAddress(dev.deployer) : nullFallback,
      dev?.deployer ? FIELD_STATUS.OK : nullStatus
    ),
    // Tier 1: Authority signals
    mintAuthority: mintAuthField,
    freezeAuthority: freezeAuthField,
    metadataMutable: metadataField,
    // Tier 1b: Holdings
    devHoldings: devHoldingsField,
    // Tier 2: Deployer context
    deployerBalance: deployerBalanceField,
    deployerAge: deployerAgeField,
    // History
    recentLaunches: field(
      dev?.deployerMints30d ?? null,
      dev?.deployerMints30d != null ? `${formatCount(dev.deployerMints30d)} tokens` : nullFallback,
      dev?.deployerMints30d != null ? FIELD_STATUS.OK : nullStatus
    ),
    recentMints7d: recentMints7dField,
    holderConcentration: holderConcentrationField,
    deployerReputation: deployerReputationField,
    historicalSummary: field(
      dev?.mintAgeDays ?? null,
      dev?.mintAgeDays != null ? `Token created ${dev.mintAgeDays} days ago` : nullFallback,
      dev?.mintAgeDays != null ? FIELD_STATUS.OK : nullStatus
    ),
  };
}

/**
 * Build Confidence/Signals VM.
 * @param {ContextResponseV1|null} context
 * @param {SocialXProfile|null} social
 * @param {import('../rugcheck/client.js').RugcheckResult|null} rugcheck
 * @param {{ score: number|null, confidence: string, availableSignals: number, totalSignals: number, penalties?: string[] }|null} scoring
 */
function _buildConfidenceVM(context, social, rugcheck, scoring) {
  if (!context && !social && !rugcheck && !scoring) return null;

  const dev = context?.dev;
  const profile = context?.x?.profile;

  const criticalChecks = [];
  const surfaceSignals = [];
  const trustDrivers = [];

  const addItem = (list, label, detail, status) => {
    list.push({ label, detail, status });
  };

  // --- Critical checks ---
  if (dev?.mintAuthority === null) {
    addItem(criticalChecks, "Mint authority", "Revoked", "positive");
  } else if (typeof dev?.mintAuthority === "string") {
    addItem(criticalChecks, "Mint authority", "Active", "negative");
  } else {
    addItem(criticalChecks, "Mint authority", "Unknown", "unavailable");
  }

  if (dev?.freezeAuthority === null) {
    addItem(criticalChecks, "Freeze authority", "Revoked", "positive");
  } else if (typeof dev?.freezeAuthority === "string") {
    addItem(criticalChecks, "Freeze authority", "Active", "negative");
  } else {
    addItem(criticalChecks, "Freeze authority", "Unknown", "unavailable");
  }

  if (rugcheck?.lpBurned === true) {
    addItem(criticalChecks, "LP status", "Burned", "positive");
  } else if (rugcheck?.lpLocked === true) {
    const lockDays = rugcheck?.lpLockDurationDays != null ? ` (${rugcheck.lpLockDurationDays}d)` : "";
    addItem(criticalChecks, "LP status", `Locked${lockDays}`, "positive");
  } else if (rugcheck?.lpLocked === false && rugcheck?.lpBurned === false) {
    addItem(criticalChecks, "LP status", "Not locked", "negative");
  } else {
    addItem(criticalChecks, "LP status", "Unknown", "unavailable");
  }

  if (rugcheck?.transferFeePct != null) {
    if ((rugcheck.transferFeePct || 0) === 0) {
      addItem(criticalChecks, "Transfer fee", "No transfer fee", "positive");
    } else {
      addItem(
        criticalChecks,
        "Transfer fee",
        `${rugcheck.transferFeePct.toFixed(2)}% fee`,
        "negative"
      );
    }
  } else {
    addItem(criticalChecks, "Transfer fee", "Unknown", "unavailable");
  }

  // --- Surface signals ---
  if (social?.presence === true) {
    addItem(surfaceSignals, "X account", "Detected", "positive");
  } else {
    addItem(surfaceSignals, "X account", "Not detected", "neutral");
  }

  const websiteStatus = context?.links?.website?.status;
  if (websiteStatus === FIELD_STATUS.OK || websiteStatus === FIELD_STATUS.STALE_CACHED) {
    addItem(surfaceSignals, "Website", "Detected", "positive");
  } else if (websiteStatus === FIELD_STATUS.MISSING_IDENTIFIER) {
    addItem(surfaceSignals, "Website", "Not detected", "neutral");
  } else {
    addItem(surfaceSignals, "Website", "Unavailable", "unavailable");
  }

  const linkCount =
    (context?.links?.x?.status === FIELD_STATUS.OK ? 1 : 0) +
    (context?.links?.website?.status === FIELD_STATUS.OK ? 1 : 0);
  if (linkCount >= 2) {
    addItem(surfaceSignals, "Links", "Multiple detected", "positive");
  } else if (linkCount === 1) {
    addItem(surfaceSignals, "Links", "Single link detected", "neutral");
  } else {
    addItem(surfaceSignals, "Links", "No links detected", "neutral");
  }

  if (context?.token?.hasImage) {
    addItem(surfaceSignals, "Token image", "Detected", "positive");
  } else {
    addItem(surfaceSignals, "Token image", "Not detected", "neutral");
  }

  // --- Trust drivers ---
  if (profile?.accountAgeDays != null) {
    addItem(
      trustDrivers,
      "X account age",
      profile.accountAgeDays > 30 ? "Established" : "New account",
      profile.accountAgeDays > 30 ? "positive" : "neutral"
    );
  } else {
    addItem(trustDrivers, "X account age", "Unknown", "unavailable");
  }

  if (profile?.caMentionCount != null) {
    addItem(
      trustDrivers,
      "CA mentions",
      profile.caMentionCount > 0 ? "Mentioned in recent tweets" : "No recent mentions",
      profile.caMentionCount > 0 ? "positive" : "neutral"
    );
  } else {
    addItem(trustDrivers, "CA mentions", "Unknown", "unavailable");
  }

  if (profile?.caInBio === true) {
    addItem(trustDrivers, "CA in bio", "Present", "positive");
  } else if (profile?.caInBio === false) {
    addItem(trustDrivers, "CA in bio", "Not present", "neutral");
  } else {
    addItem(trustDrivers, "CA in bio", "Unknown", "unavailable");
  }

  if (profile?.botLikelihoodScore != null) {
    const score = profile.botLikelihoodScore;
    const status = score < 30 ? "positive" : score > 60 ? "negative" : "neutral";
    const detail = score < 30 ? "Low bot likelihood" : score > 60 ? "High bot likelihood" : "Moderate bot likelihood";
    addItem(trustDrivers, "Bot likelihood", detail, status);
  } else {
    addItem(trustDrivers, "Bot likelihood", "Unknown", "unavailable");
  }

  if (dev?.devHoldingsPct != null) {
    const pct = dev.devHoldingsPct;
    const detail = pct < 0.01 ? "< 0.01%" : pct < 1 ? `${pct.toFixed(2)}%` : `${pct.toFixed(1)}%`;
    addItem(
      trustDrivers,
      "Dev holdings",
      pct < 10 ? `Low (${detail})` : `High (${detail})`,
      pct < 10 ? "positive" : "negative"
    );
  } else {
    addItem(trustDrivers, "Dev holdings", "Unknown", "unavailable");
  }

  if (rugcheck?.graphInsidersDetected != null) {
    addItem(
      trustDrivers,
      "Insider networks",
      rugcheck.graphInsidersDetected === 0
        ? "None detected"
        : `${rugcheck.graphInsidersDetected} detected`,
      rugcheck.graphInsidersDetected === 0 ? "positive" : "negative"
    );
  } else {
    addItem(trustDrivers, "Insider networks", "Unknown", "unavailable");
  }

  if (rugcheck?.creatorRuggedTokens != null) {
    addItem(
      trustDrivers,
      "Creator history",
      rugcheck.creatorRuggedTokens === 0
        ? "No rugged tokens"
        : `${rugcheck.creatorRuggedTokens} rugged token${rugcheck.creatorRuggedTokens === 1 ? "" : "s"}`,
      rugcheck.creatorRuggedTokens === 0 ? "positive" : "negative"
    );
  } else {
    addItem(trustDrivers, "Creator history", "Unknown", "unavailable");
  }

  return {
    confidence: scoring?.confidence || "low",
    score: scoring?.score ?? null,
    availableSignals: scoring?.availableSignals ?? 0,
    totalSignals: scoring?.totalSignals ?? 0,
    // v2 fields — surfaced for telemetry and future UI band/state usage
    band: scoring?.band ?? null,
    tier0Reason: scoring?.tier0Reason ?? null,
    multiplier: scoring?.multiplier ?? null,
    coverage: scoring?.coverage ?? null,
    formulaVersion: scoring?.formulaVersion ?? null,
    criticalChecks,
    surfaceSignals,
    trustDrivers,
  };
}
