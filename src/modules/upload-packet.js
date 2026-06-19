/**
 * ZERØ Upload Packet Generator
 * Builds delta-based upload packets from the diagnostics store.
 */

import { DiagnosticsStore } from "./diagnostics-store.js";
import { uuid, SCHEMA_VERSION, EventType } from "./schemas.js";
import { Store } from "./store.js";

const MAX_EVENTS_PER_PACKET = 2000;
const MAX_PAYLOAD_BYTES = 300 * 1024; // 300 KB target

/**
 * Build one or more upload packets from unsynced events.
 * @returns {{ packets: object[], totalEvents: number }}
 */
export function buildUploadPackets() {
  const events = DiagnosticsStore.getEventsDelta();
  if (events.length === 0) return { packets: [], totalEvents: 0 };

  const clientId = DiagnosticsStore.getClientId();
  const version = Store.state?.version || "0.0.0";

  // Split events into chunks if needed
  const chunks = [];
  for (let i = 0; i < events.length; i += MAX_EVENTS_PER_PACKET) {
    chunks.push(events.slice(i, i + MAX_EVENTS_PER_PACKET));
  }

  const packets = chunks.map((chunk) => {
    const packet = {
      uploadId: uuid(),
      clientId,
      createdAt: Date.now(),
      schemaVersion: SCHEMA_VERSION,
      extensionVersion: version,
      eventsDelta: chunk,
    };

    // Check serialized size and trim if needed
    const serialized = JSON.stringify(packet);
    if (serialized.length > MAX_PAYLOAD_BYTES && chunk.length > 100) {
      // Trim to fit — keep newest events
      const trimmed = chunk.slice(-Math.floor(chunk.length * 0.7));
      packet.eventsDelta = trimmed;
      packet._trimmed = true;
    }

    return packet;
  });

  return { packets, totalEvents: events.length };
}

/**
 * Build and enqueue packets into the DiagnosticsStore upload queue.
 * @returns {number} Number of packets enqueued.
 */
export function enqueueUploadPackets() {
  const { packets } = buildUploadPackets();
  for (const pkt of packets) {
    DiagnosticsStore.enqueuePacket(pkt);
  }
  return packets.length;
}

// ---------------------------------------------------------------------------
// Session Summary — logged when a session is archived
// ---------------------------------------------------------------------------

/**
 * Build a SESSION_SUMMARY payload from a completed session and its behavior state.
 * @param {Object} session - The completed session object
 * @param {Object} behavior - The behavior object for that session
 * @param {Object} tradesMap - The trades map (paper or shadow)
 * @param {string} mode - "paper" or "shadow"
 * @returns {Object} payload for SESSION_SUMMARY event
 */
export function buildSessionSummary(session, behavior, tradesMap, mode) {
  const tradeIds = session?.trades || [];
  const trades = tradeIds.map((id) => tradesMap?.[id]).filter(Boolean);
  const sellTrades = trades.filter((t) => t.side === "SELL");
  const wins = sellTrades.filter((t) => (t.realizedPnlSol || 0) > 0).length;
  const losses = sellTrades.filter((t) => (t.realizedPnlSol || 0) < 0).length;

  // Strategy breakdown (anonymized — counts only)
  const strategyCounts = {};
  for (const t of trades) {
    const s = t.strategy || "Unknown";
    strategyCounts[s] = (strategyCounts[s] || 0) + 1;
  }

  // Coaching history snapshot
  const coachingSnapshot = {};
  const ch = Store.state?.coachingHistory;
  if (ch) {
    for (const [triggerId, tracker] of Object.entries(ch)) {
      coachingSnapshot[triggerId] = {
        shown: tracker.shown || 0,
        heeded: tracker.heeded || 0,
        ignored: tracker.ignored || 0,
        correctWarnings: tracker.correctWarnings || 0,
        falseAlarms: tracker.falseAlarms || 0,
        confidence: tracker.confidence || 0.5,
      };
    }
  }

  return {
    mode,
    sessionId: session.id,
    durationMin: session.startTime
      ? Math.floor((Date.now() - session.startTime) / 60000)
      : 0,
    tradeCount: tradeIds.length,
    wins,
    losses,
    winRate: sellTrades.length > 0 ? +(((wins / sellTrades.length) * 100).toFixed(1)) : 0,
    realizedPnlSol: session.realized || 0,
    disciplineScore: session.disciplineScore ?? 100,
    winStreak: session.winStreak || 0,
    lossStreak: session.lossStreak || 0,
    behavior: {
      tiltFrequency: behavior?.tiltFrequency || 0,
      panicSells: behavior?.panicSells || 0,
      fomoTrades: behavior?.fomoTrades || 0,
      sunkCostFrequency: behavior?.sunkCostFrequency || 0,
      overtradingFrequency: behavior?.overtradingFrequency || 0,
      profitNeglectFrequency: behavior?.profitNeglectFrequency || 0,
      strategyDriftFrequency: behavior?.strategyDriftFrequency || 0,
      profile: behavior?.profile || "Unknown",
    },
    strategyCounts,
    coaching: coachingSnapshot,
    tier: Store.getTierLabel(),
  };
}

// ---------------------------------------------------------------------------
// Behavioral Snapshot — periodic behavioral state capture
// ---------------------------------------------------------------------------

/**
 * Build a BEHAVIOR_SNAPSHOT payload from current state.
 * Called periodically (piggybacks on the 15-min upload alarm).
 * @returns {Object} payload for BEHAVIOR_SNAPSHOT event
 */
export function buildBehavioralSnapshot() {
  const state = Store.state;
  if (!state) return null;

  const isShadow = Store.isShadowMode();
  const session = Store.getActiveSession();
  const behavior = Store.getActiveBehavior();

  return {
    mode: isShadow ? "shadow" : "paper",
    disciplineScore: session?.disciplineScore ?? 100,
    tradeCount: session?.tradeCount || 0,
    sessionDurationMin: session?.startTime
      ? Math.floor((Date.now() - session.startTime) / 60000)
      : 0,
    behavior: {
      tiltFrequency: behavior?.tiltFrequency || 0,
      panicSells: behavior?.panicSells || 0,
      fomoTrades: behavior?.fomoTrades || 0,
      sunkCostFrequency: behavior?.sunkCostFrequency || 0,
      overtradingFrequency: behavior?.overtradingFrequency || 0,
      profitNeglectFrequency: behavior?.profitNeglectFrequency || 0,
      strategyDriftFrequency: behavior?.strategyDriftFrequency || 0,
      profile: behavior?.profile || "Unknown",
    },
    tier: Store.getTierLabel(state),
  };
}
