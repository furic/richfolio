import { Resend } from "resend";
import { recipientEmail, defaultCurrency } from "./config.js";
import { baselineLabel, type IntradayAlert } from "./intradayCompare.js";
import type { AIBuyRecommendation } from "./aiAnalysis.js";
import type { QuoteData } from "./fetchPrices.js";
import { escapeHtmlAttr, formatMoney } from "./util.js";
import { isMultiAI, formatCompactScores, formatDegradationLabel } from "./providerBreakdown.js";
import { hasStrongBuyVote } from "./aiAggregation.js";

const resend = new Resend(process.env.RESEND_API_KEY);

// Same predicate the daily brief uses, adapted to an alert's `currentAction`:
// any provider's STRONG BUY vote keeps the limit price and the analysis link,
// even when the dissent-distance rule capped the consensus at BUY.
const alertHasStrongBuyVote = (a: IntradayAlert): boolean =>
  hasStrongBuyVote({ action: a.currentAction, providers: a.providers });

// ── Styles (matches email.ts dark theme) ────────────────────────────
const S = {
  bg: "#1a1a2e",
  cardBg: "#16213e",
  text: "#e0e0e0",
  muted: "#8a8a9a",
  accent: "#0f3460",
  green: "#2ecc71",
  red: "#e74c3c",
  yellow: "#f39c12",
  blue: "#3498db",
  border: "#2a2a4a",
} as const;

// ── Helpers ─────────────────────────────────────────────────────────
const fmt$ = (n: number) => formatMoney(n, defaultCurrency);

// Money belonging to a specific alert. A crypto cross-pair is quoted in its own
// coin and never FX-converted, so its prices must not render with a `$`.
const fmtAlert = (a: IntradayAlert, n: number) =>
  formatMoney(n, a.quoteCurrency ?? defaultCurrency);

// The single currency every alert in this email shares, or null when they differ
// (in which case the header must not claim one and each figure speaks for itself).
function sharedCurrency(alerts: IntradayAlert[]): string | null {
  const set = new Set(alerts.map((a) => a.quoteCurrency ?? defaultCurrency));
  return set.size === 1 ? [...set][0] : null;
}

function actionBadge(action: string): string {
  const colors: Record<string, { bg: string; text: string }> = {
    "STRONG BUY": { bg: "#2ecc71", text: "#000" },
    BUY: { bg: "#3498db", text: "#fff" },
    HOLD: { bg: "#95a5a6", text: "#fff" },
    WAIT: { bg: "#e74c3c", text: "#fff" },
  };
  const c = colors[action] || colors.HOLD;
  return `<span style="background:${c.bg};color:${c.text};padding:2px 8px;border-radius:4px;font-size:11px;font-weight:bold;">${action}</span>`;
}

function triggerLabel(a: IntradayAlert): string {
  const who = a.driver ? `${a.driver.providerLabel} ` : "";
  switch (a.triggerType) {
    case "action_upgrade":
      return `${who}upgraded to STRONG BUY`;
    case "action_downgrade":
      return `${who}downgraded from STRONG BUY`;
    case "confidence_change":
      return `${who}confidence changed`;
  }
}

// The vote that raised the alert, when it wasn't the headline consensus.
function driverHtml(a: IntradayAlert): string {
  const d = a.driver;
  if (!d) return "";
  const delta = d.currentConfidence - d.morningConfidence;
  const deltaHtml =
    d.morningAction === d.currentAction
      ? `<span style="color:${delta >= 0 ? S.green : S.red};font-size:12px;"> (${delta >= 0 ? "+" : ""}${delta})</span>`
      : "";
  return `<div style="margin-bottom:6px;font-size:12px;color:${S.text};">${escapeHtmlAttr(d.providerLabel)}: ${d.morningAction} ${d.morningConfidence}% → <b>${d.currentAction} ${d.currentConfidence}%</b>${deltaHtml}</div>`;
}

function priceDeltaHtml(a: IntradayAlert): string {
  const delta = a.priceDelta;
  if (Math.abs(delta) < 0.01) return "";
  const color = delta < 0 ? S.green : S.red; // price drop = green (buying opp)
  const sign = delta > 0 ? "+" : "";
  return `<span style="color:${color};font-size:12px;">Price ${sign}${delta.toFixed(1)}% since ${baselineLabel(a)}</span>`;
}

const ratingColors: Record<string, string> = {
  A: "#2ecc71",
  B: "#3498db",
  C: "#f39c12",
  D: "#e74c3c",
};

function valueRatingBadge(rating: string | undefined): string {
  if (!rating || rating === "") return "";
  const color = ratingColors[rating] || S.muted;
  return `<span style="background:${color}22;color:${color};padding:1px 6px;border-radius:3px;font-size:10px;font-weight:bold;margin-left:6px;">Value ${rating}</span>`;
}

// ── Multi-AI compact breakdown (mirrors email.ts's daily badges) ─────
// Intraday/refresh are terse "this changed" pings, not the full read the
// daily brief is — so this shows the compact score line only, never the
// per-provider reason rows.
function agreementBadgeHtml(agreement: AIBuyRecommendation["agreement"]): string {
  if (!agreement) return "";
  const colors: Record<string, string> = {
    unanimous: S.green,
    majority: S.yellow,
    split: S.red,
  };
  const c = colors[agreement] ?? S.muted;
  return `<span style="background:${c}22;color:${c};padding:1px 6px;border-radius:3px;font-size:10px;font-weight:bold;margin-left:6px;">${agreement}</span>`;
}

// A degraded run lost the cross-provider agreement STRONG BUY requires, so it
// must NOT look like a verified consensus — this is the load-bearing safety
// signal on this surface: without it a capped BUY (applyDegradedProviderPolicy)
// is indistinguishable from a genuine one. Shown even outside multi-AI
// rendering, matching degradedBadge() in email.ts.
function degradedBadgeHtml(degradation: AIBuyRecommendation["degradation"]): string {
  if (!degradation) return "";
  const label = formatDegradationLabel(degradation);
  const title = escapeHtmlAttr(
    `${degradation.missing.join(", ")} did not respond — cross-provider agreement could not be verified on this run`,
  );
  return `<span title="${title}" style="background:${S.yellow}22;color:${S.yellow};padding:1px 6px;border-radius:3px;font-size:10px;font-weight:bold;margin-left:6px;">⚠ ${label}</span>`;
}

// Compact per-provider score line, e.g. "C BUY 43% · M STRONG BUY 82%". Empty string
// (not shown) outside multi-AI mode.
function compactScoresHtml(rec: Pick<AIBuyRecommendation, "providers">): string {
  if (!isMultiAI(rec)) return "";
  const scores = escapeHtmlAttr(formatCompactScores(rec)!);
  return `<div style="font-size:11px;color:${S.muted};margin-bottom:4px;">${scores}</div>`;
}

function summarizeAlertDirection(alerts: IntradayAlert[]): string {
  const hasStrengthened = alerts.some(
    (a) =>
      a.triggerType === "action_upgrade" ||
      (a.triggerType === "confidence_change" && a.confidenceDelta > 0),
  );
  const hasWeakened = alerts.some(
    (a) =>
      a.triggerType === "action_downgrade" ||
      (a.triggerType === "confidence_change" && a.confidenceDelta < 0),
  );
  if (hasStrengthened && hasWeakened) return "changed";
  if (hasWeakened) return "weakened";
  return "strengthened";
}

// ── Build HTML ──────────────────────────────────────────────────────
export function buildIntradayEmailHtml(alerts: IntradayAlert[]): string {
  // Scoped to alerts only (not full portfolio) — caveat applies only to limit prices shown in this email.
  // Cross-pairs are excluded: their figures already render in their own quote
  // coin, so a "shown in <report currency>" note would be plainly wrong.
  const hasCrossCurrency = alerts.some(
    (a) => a.assetKind !== "crypto-cross" && a.originalCurrency !== defaultCurrency,
  );
  const headerCurrency = sharedCurrency(alerts);
  const time = new Date().toLocaleTimeString("en-AU", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  const date = new Date().toLocaleDateString("en-AU", {
    weekday: "long",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const alertRows = alerts
    .map(
      (a) => `
  <div style="padding:14px 0;border-bottom:1px solid ${S.border};">
    <div style="margin-bottom:6px;">
      <span style="font-weight:bold;font-size:16px;color:#fff;" title="${escapeHtmlAttr(a.tickerFullName ?? a.ticker)}">${a.ticker}</span>
      &nbsp;${actionBadge(a.currentAction)}${valueRatingBadge(a.valueRating)}${isMultiAI(a) ? agreementBadgeHtml(a.agreement) : ""}${degradedBadgeHtml(a.degradation)}
      <span style="float:right;font-size:11px;color:${S.yellow};text-transform:uppercase;">${triggerLabel(a)}</span>
    </div>
    <div style="margin-bottom:6px;">
      <span style="color:${S.muted};font-size:12px;">${a.sinceAlertAt ? "Last alert" : "Morning"}:</span>
      <span style="font-size:12px;color:${S.text};">${a.morningAction} ${a.morningConfidence}%</span>
      <span style="color:${S.muted};font-size:12px;"> → </span>
      <span style="font-size:13px;font-weight:bold;color:#fff;">${a.currentAction} ${a.currentConfidence}%</span>
      ${
        // Only show the numeric delta when the action stayed the same — comparing
        // confidence across action tiers (STRONG BUY 82% → BUY 67%) is misleading
        // because the calibration scales aren't directly comparable; the action
        // change itself IS the signal, the number adds noise.
        a.morningAction === a.currentAction
          ? `<span style="color:${a.confidenceDelta >= 0 ? S.green : S.red};font-size:12px;"> (${a.confidenceDelta >= 0 ? "+" : ""}${a.confidenceDelta})</span>`
          : ""
      }
    </div>
    ${driverHtml(a)}
    ${compactScoresHtml(a)}
    ${priceDeltaHtml(a) ? `<div style="margin-bottom:6px;">${priceDeltaHtml(a)}</div>` : ""}
    <div style="font-size:12px;color:${S.text};margin-bottom:4px;">${a.reason}</div>
    ${a.suggestedBuyValue > 0 ? `<div style="font-size:13px;font-weight:bold;color:#fff;">Suggested: ${fmtAlert(a, a.suggestedBuyValue)}</div>` : ""}
    ${alertHasStrongBuyVote(a) && a.suggestedLimitPrice && a.suggestedLimitPrice > 0 ? `<div style="font-size:12px;color:${S.green};margin-top:4px;">Limit order: ${fmtAlert(a, a.suggestedLimitPrice)}${a.limitPriceReason ? ` — ${a.limitPriceReason}` : ""}</div>` : ""}
    ${a.bottomSignal && a.bottomSignal !== "" ? `<div style="font-size:11px;color:${S.yellow};margin-top:4px;">Bottom signal: ${a.bottomSignal}</div>` : ""}
    ${alertHasStrongBuyVote(a) && a.analysisUrl ? `<div style="margin-top:8px;"><a href="${a.analysisUrl}" style="display:inline-block;background:#3498db22;color:#3498db;padding:4px 12px;border-radius:4px;font-size:11px;font-weight:bold;text-decoration:none;border:1px solid #3498db44;">More Details &rarr;</a></div>` : ""}
  </div>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:${S.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:${S.text};font-size:14px;">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;padding:20px;">

<!-- Header -->
<tr><td style="padding:20px 24px;background:${S.accent};border-radius:8px 8px 0 0;">
  <h1 style="margin:0;font-size:20px;color:${S.yellow};">Intraday Alert</h1>
  <p style="margin:6px 0 0;color:${S.muted};font-size:13px;">${date} at ${time}</p>
  <p style="margin:4px 0 0;color:${S.text};font-size:12px;">${alerts.length} signal${alerts.length > 1 ? "s" : ""} ${summarizeAlertDirection(alerts)} since ${alerts.every((a) => a.sinceAlertAt) ? "last alert" : "morning brief"}${headerCurrency ? ` · ${headerCurrency}` : ""}</p>
</td></tr>

<!-- Alerts -->
<tr><td style="padding:8px 24px 16px;background:${S.cardBg};">
  ${alertRows}
</td></tr>

<!-- Footer -->
<tr><td style="padding:12px 24px;background:${S.accent};border-radius:0 0 8px 8px;text-align:center;">
  <p style="margin:0;font-size:11px;color:${S.muted};">
    Intraday check · Powered by Richfolio
  </p>
</td></tr>

${
  hasCrossCurrency
    ? `<tr><td style="padding:10px 24px;background:${S.cardBg};border-top:1px solid ${S.border};font-size:11px;color:${S.muted};">
  Limit prices shown in ${defaultCurrency} — check your broker's quote currency before placing an order.
</td></tr>`
    : ""
}

</table>
</body>
</html>`;
}

// ── Send email ──────────────────────────────────────────────────────
export async function sendIntradayAlert(alerts: IntradayAlert[]): Promise<void> {
  const html = buildIntradayEmailHtml(alerts);
  const tickers = alerts.map((a) => a.ticker).join(", ");

  const { error } = await resend.emails.send({
    from: "Richfolio <onboarding@resend.dev>",
    to: recipientEmail,
    subject: `Richfolio Alert: ${tickers} signal ${summarizeAlertDirection(alerts)}`,
    html,
  });

  if (error) {
    throw new Error(`Resend error: ${JSON.stringify(error)}`);
  }

  console.log(`Intraday alert email sent to ${recipientEmail}`);
}

// ── Refresh Analysis Email ──────────────────────────────────────────
export async function sendRefreshEmail(
  ticker: string,
  rec: AIBuyRecommendation,
  quote: QuoteData,
  priceSource: string,
): Promise<void> {
  const time = new Date().toLocaleTimeString("en-AU", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  const date = new Date().toLocaleDateString("en-AU", {
    weekday: "long",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:${S.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:${S.text};font-size:14px;">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;padding:20px;">

<!-- Header -->
<tr><td style="padding:20px 24px;background:${S.accent};border-radius:8px 8px 0 0;">
  <h1 style="margin:0;font-size:20px;color:${S.blue};">Refresh Analysis — ${ticker}</h1>
  <p style="margin:6px 0 0;color:${S.muted};font-size:13px;">${date} at ${time} · ${defaultCurrency}</p>
  <p style="margin:4px 0 0;color:${S.text};font-size:12px;">Updated with ${priceSource} price</p>
</td></tr>

<!-- Content -->
<tr><td style="padding:16px 24px;background:${S.cardBg};">
  <div style="margin-bottom:10px;">
    <span style="font-weight:bold;font-size:18px;color:#fff;" title="${escapeHtmlAttr(quote.longName ?? ticker)}">${ticker}</span>
    &nbsp;${actionBadge(rec.action)}${rec.valueRating ? valueRatingBadge(rec.valueRating) : ""}${isMultiAI(rec) ? agreementBadgeHtml(rec.agreement) : ""}${degradedBadgeHtml(rec.degradation)}
  </div>
  <div style="font-size:13px;color:#fff;margin-bottom:6px;">Confidence: <strong>${rec.confidence}%</strong></div>
  ${compactScoresHtml(rec)}
  <div style="font-size:13px;color:#fff;margin-bottom:8px;">Price: <strong>${fmt$(quote.price)}</strong> <span style="color:${S.muted};">(${priceSource})</span></div>
  <div style="font-size:12px;color:${S.text};margin-bottom:10px;">${rec.reason}</div>
  ${rec.suggestedBuyValue > 0 ? `<div style="font-size:13px;font-weight:bold;color:#fff;margin-bottom:4px;">Suggested: ${fmt$(rec.suggestedBuyValue)}</div>` : ""}
  ${rec.suggestedLimitPrice && rec.suggestedLimitPrice > 0 ? `<div style="font-size:12px;color:${S.green};margin-bottom:4px;">Limit order: ${fmt$(rec.suggestedLimitPrice)}${rec.limitPriceReason ? ` — ${rec.limitPriceReason}` : ""}</div>` : ""}
  ${rec.bottomSignal ? `<div style="font-size:11px;color:${S.yellow};margin-bottom:4px;">Bottom signal: ${rec.bottomSignal}</div>` : ""}
  ${rec.analysisUrl ? `<div style="margin-top:12px;"><a href="${rec.analysisUrl}" style="display:inline-block;background:#3498db22;color:#3498db;padding:6px 16px;border-radius:4px;font-size:12px;font-weight:bold;text-decoration:none;border:1px solid #3498db44;">Full Analysis &rarr;</a></div>` : ""}
</td></tr>

<!-- Footer -->
<tr><td style="padding:12px 24px;background:${S.accent};border-radius:0 0 8px 8px;text-align:center;">
  <p style="margin:0;font-size:11px;color:${S.muted};">
    Refresh analysis · Powered by Richfolio
  </p>
</td></tr>

</table>
</body>
</html>`;

  const { error } = await resend.emails.send({
    from: "Richfolio <onboarding@resend.dev>",
    to: recipientEmail,
    subject: `Richfolio Refresh: ${rec.action} ${ticker} (${rec.confidence}%)`,
    html,
  });

  if (error) {
    throw new Error(`Resend error: ${JSON.stringify(error)}`);
  }

  console.log(`Refresh email sent to ${recipientEmail}`);
}
