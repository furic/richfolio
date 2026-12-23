// Optional step for the daily brief: how often each holding was mentioned in
// posts, and in what tone (AssetFeed, https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=richfolio).
// Informational only: nothing here reaches the AI prompt or the guards.
// Pure module (no config.js import) so it can be unit-tested.
import type { QuoteData } from "./fetchPrices.js";
import { escapeHtmlText } from "./util.js";

const API_URL = "https://api.assetfeed.com/api/v2/get_chart_data";

/** "Far above usual" = at least this many times the median of comparable days. */
const SPIKE_RATIO = 2;
/** Below this count a high ratio is just a handful of posts. */
const SPIKE_MIN_MENTIONS = 20;

// Coins are addressed by slug, not by ticker.
const CRYPTO_SLUGS: Record<string, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  XRP: "xrp",
  ADA: "cardano",
  DOGE: "dogecoin",
};

export interface MentionsAsset {
  class: "stock" | "etf" | "crypto";
  identifier: string;
}

export interface MentionStats {
  date: string;
  mentions: number;
  /** 0 (very bearish) to 100 (very bullish); null when too few posts to tell. */
  tone: number | null;
  /** Set only when the day stands far above comparable earlier days. */
  timesUsual: number | null;
}

interface Point {
  date: string;
  value: number;
}

/** Null when the holding has no safe AssetFeed identifier. */
export function toMentionsAsset(
  ticker: string,
  quoteType: string | undefined,
): MentionsAsset | null {
  if (quoteType === "CRYPTOCURRENCY") {
    const slug = CRYPTO_SLUGS[ticker.replace(/-USD$/, "")];
    return slug ? { class: "crypto", identifier: slug } : null;
  }
  // Exchange-suffixed tickers (AZN.L) could resolve to a different company.
  if (ticker.includes(".")) return null;
  if (quoteType === "EQUITY") return { class: "stock", identifier: ticker };
  if (quoteType === "ETF") return { class: "etf", identifier: ticker };
  return null;
}

function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Stock and ETF mentions drop sharply at weekends, so their weekdays are only
 * compared with weekdays and weekend days with weekend days. Coins trade all
 * week and use every earlier day. Fewer than three comparable days: no verdict.
 */
export function timesUsual(series: Point[], cls: MentionsAsset["class"]): number | null {
  const latest = series.at(-1);
  if (!latest || latest.value < SPIKE_MIN_MENTIONS) return null;
  const earlier = series
    .slice(0, -1)
    .filter((p) => cls === "crypto" || isWeekend(p.date) === isWeekend(latest.date));
  if (earlier.length < 3) return null;
  const usual = median(earlier.map((p) => p.value));
  if (usual <= 0) return null;
  const ratio = latest.value / usual;
  return ratio >= SPIKE_RATIO ? ratio : null;
}

class StopError extends Error {}

/** Days with a value, oldest first. Null days are dropped, never read as zero. */
async function fetchSeries(
  asset: MentionsAsset,
  kind: "mentions" | "index",
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<Point[]> {
  const params = new URLSearchParams({
    class: asset.class,
    identifier: asset.identifier,
    kind,
    days: "7",
  });
  const res = await fetchImpl(`${API_URL}?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  // A rejected key or a used-up allowance fails every later request too.
  if (res.status === 401 || res.status === 403 || res.status === 429) {
    throw new StopError(`HTTP ${res.status}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { series?: { date: string; value: number | null }[] };
  };
  return (body.data?.series ?? [])
    .filter((p): p is Point => typeof p.value === "number")
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Never throws: a ticker without data is left out, and the brief goes on. */
export async function fetchMentions(
  tickers: string[],
  prices: Record<string, QuoteData>,
  apiKey: string | undefined = process.env.ASSETFEED_API_KEY,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, MentionStats>> {
  const result: Record<string, MentionStats> = {};
  if (!apiKey) return result;

  for (const ticker of tickers) {
    const asset = toMentionsAsset(ticker, prices[ticker]?.quoteType);
    if (!asset) continue;
    try {
      const mentions = await fetchSeries(asset, "mentions", apiKey, fetchImpl);
      const latest = mentions.at(-1);
      if (!latest) continue;
      const stats: MentionStats = {
        date: latest.date,
        mentions: latest.value,
        tone: null,
        timesUsual: timesUsual(mentions, asset.class),
      };
      result[ticker] = stats;
      // Same day as the count, so the line never mixes two dates.
      const index = await fetchSeries(asset, "index", apiKey, fetchImpl);
      stats.tone = index.find((p) => p.date === latest.date)?.value ?? null;
    } catch (err) {
      console.warn(`  Post mentions for ${ticker} unavailable: ${(err as Error).message}`);
      if (err instanceof StopError) break;
    }
  }
  return result;
}

export function formatMentionLine(s: MentionStats): string {
  const day = new Date(`${s.date}T00:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  return (
    `${s.mentions.toLocaleString("en-US")} mentions on ${day}` +
    (s.tone != null ? `, tone ${Math.round(s.tone)}/100` : "") +
    (s.timesUsual != null ? `, far above usual (${s.timesUsual.toFixed(1)}x)` : "")
  );
}

/** Email block: one row per holding with data; empty string when there is none. */
export function buildMentionsHtml(
  mentions: Record<string, MentionStats>,
  style: { cardBg: string; border: string; blue: string; muted: string },
): string {
  const entries = Object.entries(mentions);
  if (entries.length === 0) return "";
  const rows = entries
    .map(
      ([ticker, s]) =>
        `<div style="font-size:12px;margin-bottom:3px;"><b>${escapeHtmlText(ticker)}</b>: ${escapeHtmlText(formatMentionLine(s))}</div>`,
    )
    .join("\n  ");
  return `
<tr><td style="padding:20px 24px 16px;background:${style.cardBg};border-top:1px solid ${style.border};">
  <h2 style="margin:0 0 8px;font-size:16px;color:${style.blue};">Post Mentions</h2>
  ${rows}
  <div style="font-size:11px;color:${style.muted};margin-top:8px;">Tone: 0 very bearish, 100 very bullish. Source: AssetFeed. Not part of the recommendations.</div>
</td></tr>
`;
}

/** Telegram has a 4096-character limit, so only the unusual days are listed. */
export function buildMentionsTelegram(mentions: Record<string, MentionStats>): string[] {
  const unusual = Object.entries(mentions).filter(([, s]) => s.timesUsual != null);
  if (unusual.length === 0) return [];
  return [
    "",
    "💬 <b>Unusual post activity:</b>",
    ...unusual.map(
      ([ticker, s]) => `<b>${escapeHtmlText(ticker)}</b>: ${escapeHtmlText(formatMentionLine(s))}`,
    ),
  ];
}
