import type { AIBuyRecommendation } from "./aiAnalysis.js";
import type { MorningBaseline } from "./state.js";
import type { IntradayAlertConfig } from "./config.js";
import { findStrongBuyVoter } from "./aiAggregation.js";
import type { ProviderScore } from "./providers/types.js";
import { DEFAULT_RANK } from "./providers/modelRank.js";

// ── Types ───────────────────────────────────────────────────────────
export interface IntradayAlert {
  ticker: string;
  tickerFullName: string | null;
  originalCurrency: string;
  morningAction: string;
  morningConfidence: number;
  currentAction: string;
  currentConfidence: number;
  confidenceDelta: number;
  reason: string;
  suggestedBuyValue: number;
  suggestedLimitPrice?: number;
  limitPriceReason?: string;
  valueRating?: string;
  bottomSignal?: string;
  analysisUrl?: string;
  triggerType: "confidence_change" | "action_upgrade" | "action_downgrade";
  currentPrice: number;
  morningPrice: number;
  priceDelta: number;
  // Carried from the current recommendation this alert was raised against, so
  // intraday renderers can show the same per-AI breakdown / degradation
  // safety badge the daily brief shows. All optional: undefined in
  // single-provider mode, exactly like on AIBuyRecommendation itself.
  providers?: AIBuyRecommendation["providers"];
  agreement?: AIBuyRecommendation["agreement"];
  degradation?: AIBuyRecommendation["degradation"];
  /**
   * Currency of `currentPrice` / `suggestedLimitPrice`. Renderers must format
   * against this, not `defaultCurrency` — a crypto cross-pair is quoted in its
   * own coin. Deliberately NOT `originalCurrency`, which for an equity is the
   * pre-conversion label while the numbers beside it are already converted.
   */
  quoteCurrency?: string;
  /** Set for instruments needing special handling; see AssetKind. */
  assetKind?: AIBuyRecommendation["assetKind"];
  /** True when the ticker is watch-only (no allocation target). */
  isWatching?: boolean;
  /** ISO time of the previous alert this one is measured against; absent = the morning baseline. */
  sinceAlertAt?: string;
  /** Set when the top-ranked model's vote raised the alert while the consensus stayed put. */
  driver?: {
    providerLabel: string;
    providerShortLabel: string;
    morningAction: string;
    morningConfidence: number;
    currentAction: string;
    currentConfidence: number;
  };
}

/** The single highest-ranked provider, when it answered on both runs; null on a rank tie or a miss. */
export function strongBuyAnchor(
  morning: Pick<AIBuyRecommendation, "providers">,
  current: Pick<AIBuyRecommendation, "providers">,
): { morning: ProviderScore; current: ProviderScore } | null {
  const rankOf = (s: ProviderScore) => s.rank ?? DEFAULT_RANK;
  const all = [...(morning.providers ?? []), ...(current.providers ?? [])];
  if (all.length === 0) return null;
  const top = Math.max(...all.map(rankOf));
  const ids = new Set(all.filter((s) => rankOf(s) === top).map((s) => s.providerId));
  if (ids.size !== 1) return null;
  const [id] = ids;
  const m = morning.providers?.find((s) => s.providerId === id);
  const c = current.providers?.find((s) => s.providerId === id);
  return m && c ? { morning: m, current: c } : null;
}

// ── Action ranking for upgrade detection ────────────────────────────
const ACTION_RANK: Record<string, number> = {
  WAIT: 0,
  HOLD: 1,
  BUY: 2,
  "STRONG BUY": 3,
};

// ── Compare current AI recs against morning baseline ────────────────
export function compareWithBaseline(
  currentRecs: AIBuyRecommendation[],
  currentPrices: Record<string, number>,
  baseline: MorningBaseline,
  config: IntradayAlertConfig,
): IntradayAlert[] {
  const alerts: IntradayAlert[] = [];

  const baselineMap = new Map(baseline.recommendations.map((r) => [r.ticker, r]));

  for (const rec of currentRecs) {
    const morning = baselineMap.get(rec.ticker);
    const morningAction = morning?.action ?? "N/A";
    const morningConfidence = morning?.confidence ?? 0;
    const morningPrice = baseline.prices[rec.ticker] ?? 0;
    const currentPrice = currentPrices[rec.ticker] ?? 0;
    const priceDelta = morningPrice > 0 ? ((currentPrice - morningPrice) / morningPrice) * 100 : 0;

    // "At STRONG BUY" = the headline consensus or the top-ranked model's own vote, judged
    // identically on both sides; a lower-ranked model's lone STRONG BUY never alerts.
    const anchor = morning ? strongBuyAnchor(morning, rec) : null;
    const consensusWas = morning?.action === "STRONG BUY";
    const consensusIs = rec.action === "STRONG BUY";
    const anchorWas = anchor?.morning.action === "STRONG BUY";
    const anchorIs = anchor?.current.action === "STRONG BUY";
    const wasStrongBuy = consensusWas || anchorWas;
    const isStrongBuy = consensusIs || anchorIs;

    // Delta on whichever measure held STRONG BUY on both sides — not a BUY consensus's mean.
    const measuredOnAnchor = !(consensusWas && consensusIs) && anchorWas && anchorIs;
    const confidenceDelta = measuredOnAnchor
      ? anchor!.current.confidence - anchor!.morning.confidence
      : rec.confidence - morningConfidence;

    let triggerType: IntradayAlert["triggerType"] | null = null;

    // Trigger 1: Downgraded FROM STRONG BUY to any other level
    if (wasStrongBuy && !isStrongBuy) {
      triggerType = "action_downgrade";
    }

    // Trigger 2: Upgraded TO STRONG BUY from any other level
    if (!wasStrongBuy && isStrongBuy) {
      triggerType = "action_upgrade";
    }

    // Trigger 3: Confidence changed ≥ threshold while staying STRONG BUY
    if (
      wasStrongBuy &&
      isStrongBuy &&
      Math.abs(confidenceDelta) >= config.confidenceIncreaseThreshold
    ) {
      triggerType = "confidence_change";
    }

    // Frozen-data guard: intraday technicals are computed from daily candles
    // that only update at the US close, and every intraday run fires while the
    // US market is shut — so the indicators are identical between runs. An
    // action/confidence flip with no material price move is AI scoring noise,
    // not a real signal, so suppress it. Fail open when we lack both prices
    // (can't prove it's noise) or when the threshold is disabled (0).
    if (
      triggerType &&
      config.minPriceMovePctToAlert > 0 &&
      morningPrice > 0 &&
      currentPrice > 0 &&
      Math.abs(priceDelta) < config.minPriceMovePctToAlert
    ) {
      triggerType = null;
    }

    // Skip alerts below minimum confidence threshold
    // Confidence gate — measured on the SAME thing the trigger fired on.
    //
    // The triggers above are vote-aware (hasStrongBuyVote: does ANY provider say
    // STRONG BUY?), so the gate has to be too. Comparing the threshold against
    // `rec.confidence` — the mean across every provider — mixes units: averaging
    // compresses toward the middle, so one confident model can never clear a bar
    // calibrated for a single model's own conviction. With three providers a
    // Claude STRONG BUY at 82 alongside a Gemini BUY at 45 averages to 66, and
    // an 80 threshold silently rejects it.
    //
    // That is exactly what happened: across ten consecutive intraday runs
    // (2026-08-12→14) the highest consensus confidence was 76, so every
    // non-downgrade trigger was discarded and no intraday alert fired for a
    // week. Adding the third provider in v1.10 made the averaging harsher.
    //
    // So gate on the STRONG BUY voter's own confidence when there is one, and
    // fall back to the consensus otherwise (single-provider runs, or a trigger
    // with no STRONG BUY vote behind it). 80 keeps its original meaning: one
    // model is at least 80% confident.
    //
    // findStrongBuyVoter prefers rank: the anchor's own confidence, never hotter Mistral's.
    const voter = isStrongBuy ? findStrongBuyVoter(rec) : null;
    const gateConfidence = voter?.confidence ?? rec.confidence;

    if (
      triggerType &&
      triggerType !== "action_downgrade" &&
      gateConfidence < config.minConfidenceToAlert
    ) {
      triggerType = null;
    }

    if (triggerType) {
      alerts.push({
        ticker: rec.ticker,
        tickerFullName: rec.tickerFullName ?? null,
        originalCurrency: rec.originalCurrency,
        morningAction,
        morningConfidence,
        currentAction: rec.action,
        currentConfidence: rec.confidence,
        confidenceDelta,
        reason: rec.reason,
        suggestedBuyValue: rec.suggestedBuyValue,
        suggestedLimitPrice: rec.suggestedLimitPrice,
        limitPriceReason: rec.limitPriceReason,
        valueRating: rec.valueRating,
        bottomSignal: rec.bottomSignal,
        analysisUrl: rec.analysisUrl,
        triggerType,
        currentPrice,
        morningPrice,
        priceDelta,
        providers: rec.providers,
        agreement: rec.agreement,
        degradation: rec.degradation,
        quoteCurrency: rec.quoteCurrency,
        assetKind: rec.assetKind,
        isWatching: rec.isWatching,
        sinceAlertAt: baseline.alertedAt?.[rec.ticker],
        // Names the vote that moved when the headline didn't cross STRONG BUY.
        driver:
          anchor && consensusWas === consensusIs && (anchorWas !== anchorIs || measuredOnAnchor)
            ? {
                providerLabel: anchor.current.providerLabel,
                providerShortLabel: anchor.current.providerShortLabel,
                morningAction: anchor.morning.action,
                morningConfidence: anchor.morning.confidence,
                currentAction: anchor.current.action,
                currentConfidence: anchor.current.confidence,
              }
            : undefined,
      });
    }
  }

  // Strongest signals first
  alerts.sort((a, b) => b.currentConfidence - a.currentConfidence);

  return alerts;
}

/** What an alert's "before" side is: the morning baseline, or the previous alert for that ticker. */
export function baselineLabel(alert: Pick<IntradayAlert, "sinceAlertAt">): string {
  return alert.sinceAlertAt ? "last alert" : "morning";
}

// Alerted tickers now compare against the state they were alerted on, so one change can't re-alert every run.
// Per ticker, not the whole baseline (that would reset others' slow drift); timestamp kept for the max-age check.
export function advanceBaseline(
  baseline: MorningBaseline,
  alerts: Pick<IntradayAlert, "ticker">[],
  currentRecs: AIBuyRecommendation[],
  currentPrices: Record<string, number>,
  now: string,
): MorningBaseline {
  const alerted = new Set(alerts.map((a) => a.ticker));
  const current = new Map(
    currentRecs.filter((r) => alerted.has(r.ticker)).map((r) => [r.ticker, r]),
  );
  const recommendations = baseline.recommendations
    .filter((r) => !current.has(r.ticker))
    .concat([...current.values()]);
  const prices = { ...baseline.prices };
  const alertedAt = { ...baseline.alertedAt };
  for (const ticker of current.keys()) {
    if (currentPrices[ticker] !== undefined) prices[ticker] = currentPrices[ticker];
    alertedAt[ticker] = now;
  }
  return { ...baseline, recommendations, prices, alertedAt };
}
