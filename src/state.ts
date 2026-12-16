import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AIBuyRecommendation } from "./aiAnalysis.js";

// ── Types ───────────────────────────────────────────────────────────
export interface MorningBaseline {
  timestamp: string;
  date: string;
  recommendations: AIBuyRecommendation[];
  prices: Record<string, number>;
  /** Ticker → ISO time of the alert that replaced its morning entry (advanceBaseline); absent = morning. */
  alertedAt?: Record<string, string>;
}

export interface ReasoningSnapshot {
  date: string;
  ticker: string;
  /** Which AI produced this snapshot. Required from schema v2 onwards. */
  providerId: string;
  action: string;
  confidence: number;
  reason: string;
  price: number;
}

export interface ReasoningHistory {
  /** Schema version. Bumped from 1 → 2 when per-provider attribution was added. */
  version?: number;
  snapshots: Record<string, ReasoningSnapshot[]>; // date → array of per-ticker-per-provider snapshots
}

const REASONING_SCHEMA_VERSION = 2;

// ── Paths ───────────────────────────────────────────────────────────
const STATE_DIR = resolve(process.cwd(), "state");
const BASELINE_FILE = resolve(STATE_DIR, "morning-baseline.json");
const CRYPTO_BASELINE_FILE = resolve(STATE_DIR, "crypto-baseline.json");

/**
 * Which baseline to read/write. The equity and crypto schedules keep entirely
 * separate files: they run on different cadences, and a crypto run overwriting
 * the equity morning baseline (or vice versa) would silently destroy the other
 * schedule's comparison point.
 */
export type BaselineScope = "equity" | "crypto";

function baselineFile(scope: BaselineScope): string {
  return scope === "crypto" ? CRYPTO_BASELINE_FILE : BASELINE_FILE;
}

/**
 * How old a baseline may be and still be comparable.
 *
 * Equity: 18h. The daily brief anchors at a fixed time and the intraday runs all
 * fall inside the same session.
 *
 * Crypto: 26h. The crypto schedule anchors on the first run of the UTC day, so by
 * the last run of that day the anchor is ~21h old — under an 18h cap it would be
 * judged stale and every late-day comparison would be skipped.
 */
const MAX_BASELINE_AGE_HOURS: Record<BaselineScope, number> = {
  equity: 18,
  crypto: 26,
};
const REASONING_FILE = resolve(STATE_DIR, "reasoning-history.json");
const MAX_REASONING_DAYS = 7;

// ── Save / Load ─────────────────────────────────────────────────────
export function saveBaseline(baseline: MorningBaseline, scope: BaselineScope = "equity"): void {
  if (!existsSync(STATE_DIR)) {
    mkdirSync(STATE_DIR, { recursive: true });
  }
  writeFileSync(baselineFile(scope), JSON.stringify(baseline, null, 2));
  console.log(
    `${scope === "crypto" ? "Crypto" : "Morning"} baseline saved (${baseline.recommendations.length} recs)`,
  );
}

export function loadBaseline(scope: BaselineScope = "equity"): MorningBaseline | null {
  try {
    const raw = readFileSync(baselineFile(scope), "utf-8");
    const data = JSON.parse(raw) as MorningBaseline;

    // Check baseline age instead of date string — works across any timezone
    // (daily at 10pm UTC + intraday at 0-6am UTC straddles midnight in many TZs)
    const maxAge = MAX_BASELINE_AGE_HOURS[scope];
    const ageHours = (Date.now() - new Date(data.timestamp).getTime()) / (1000 * 60 * 60);
    if (ageHours > maxAge) {
      console.log(`Baseline is ${ageHours.toFixed(1)}h old (max ${maxAge}h) — skipping comparison`);
      return null;
    }

    return data;
  } catch {
    return null;
  }
}

// ── Reasoning History ──────────────────────────────────────────────
// Diagnostic record only: feeding past scores back into the prompt anchored the models (see
// CLAUDE.md "Reasoning history"). The orchestrator ensures rec.providers is populated (≥1).
export function saveReasoningHistory(
  recs: AIBuyRecommendation[],
  prices: Record<string, number>,
): void {
  if (!existsSync(STATE_DIR)) {
    mkdirSync(STATE_DIR, { recursive: true });
  }

  const today = new Date().toISOString().slice(0, 10);
  const history = loadReasoningHistory();

  const todaysSnapshots: ReasoningSnapshot[] = [];
  for (const rec of recs) {
    const price = prices[rec.ticker] ?? 0;
    if (rec.providers && rec.providers.length > 0) {
      for (const p of rec.providers) {
        todaysSnapshots.push({
          date: today,
          ticker: rec.ticker,
          providerId: p.providerId,
          action: p.action,
          confidence: p.confidence,
          reason: p.reason,
          price,
        });
      }
    } else {
      // Defensive: if no providers metadata, still save with an "unknown"
      // attribution. This path shouldn't fire from the orchestrator, but
      // direct callers (tests, refresh mode) might bypass.
      todaysSnapshots.push({
        date: today,
        ticker: rec.ticker,
        providerId: "unknown",
        action: rec.action,
        confidence: rec.confidence,
        reason: rec.reason,
        price,
      });
    }
  }
  history.snapshots[today] = todaysSnapshots;
  history.version = REASONING_SCHEMA_VERSION;

  // Prune old entries beyond MAX_REASONING_DAYS
  const dates = Object.keys(history.snapshots).sort();
  while (dates.length > MAX_REASONING_DAYS) {
    const oldest = dates.shift()!;
    delete history.snapshots[oldest];
  }

  writeFileSync(REASONING_FILE, JSON.stringify(history, null, 2));
  console.log(
    `Reasoning history saved (${dates.length} days, ${todaysSnapshots.length} snapshots)`,
  );
}

export function loadReasoningHistory(): ReasoningHistory {
  try {
    const raw = readFileSync(REASONING_FILE, "utf-8");
    const data = JSON.parse(raw) as ReasoningHistory;
    // Schema migration: pre-v2 history has no providerId on snapshots.
    // Per design decision, we clear on upgrade (7 days isn't precious data).
    if ((data.version ?? 1) < REASONING_SCHEMA_VERSION) {
      console.log(
        `Reasoning history schema v${data.version ?? 1} → v${REASONING_SCHEMA_VERSION}; clearing legacy snapshots`,
      );
      return { version: REASONING_SCHEMA_VERSION, snapshots: {} };
    }
    return data;
  } catch {
    return { version: REASONING_SCHEMA_VERSION, snapshots: {} };
  }
}
