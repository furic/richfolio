import { Type } from "@google/genai";
import type { NewsItem, TickerSentiment } from "./fetchNews.js";

// Pure half of the Gemini news relevance filter: schema + response parsing, no config or I/O.

const SENTIMENTS = ["bullish", "bearish", "neutral"] as const;
const IMPACTS = ["high", "medium", "low"] as const;
const OVERALL = ["bullish", "bearish", "neutral", "mixed"] as const;

// Every field required and the ticker an enum: unconstrained, Gemini once wrote its own
// reasoning into `ticker` and omitted `articles`, which read as "all irrelevant".
export function buildRelevanceSchema(tickers: string[]) {
  return {
    type: Type.ARRAY,
    items: {
      type: Type.OBJECT,
      properties: {
        ticker: { type: Type.STRING, enum: tickers },
        articles: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              index: { type: Type.INTEGER, description: "0-based index of the article" },
              sentiment: { type: Type.STRING, enum: [...SENTIMENTS] },
              impact: { type: Type.STRING, enum: [...IMPACTS] },
            },
            required: ["index", "sentiment", "impact"],
          },
          description: "Relevant articles with sentiment and impact assessment",
        },
        overallSentiment: { type: Type.STRING, enum: [...OVERALL] },
      },
      required: ["ticker", "articles", "overallSentiment"],
    },
  };
}

export interface RelevanceFilterResult {
  news: Record<string, NewsItem[]>;
  sentiment: Record<string, TickerSentiment>;
  /** Tickers sent for filtering that got no usable verdict, so kept unfiltered. */
  unjudged: string[];
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

// Only a well-formed verdict for a ticker may drop its articles; anything else keeps them.
export function applyRelevanceFilter(
  allNews: Record<string, NewsItem[]>,
  parsed: unknown,
): RelevanceFilterResult {
  const verdicts = new Map<string, { articles: unknown[]; overallSentiment: unknown }>();
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const { ticker, articles, overallSentiment } = entry as Record<string, unknown>;
      if (typeof ticker !== "string" || !Array.isArray(articles)) continue;
      if (!allNews[ticker] || verdicts.has(ticker)) continue;
      verdicts.set(ticker, { articles, overallSentiment });
    }
  }

  const news: Record<string, NewsItem[]> = {};
  const sentiment: Record<string, TickerSentiment> = {};
  const unjudged: string[] = [];
  for (const [ticker, original] of Object.entries(allNews)) {
    const verdict = verdicts.get(ticker);
    if (!verdict) {
      news[ticker] = original;
      if (original.length > 0) unjudged.push(ticker);
      continue;
    }
    const seen = new Set<number>();
    const kept: NewsItem[] = [];
    for (const a of verdict.articles) {
      if (!a || typeof a !== "object") continue;
      const { index, sentiment: s, impact } = a as Record<string, unknown>;
      if (typeof index !== "number" || !Number.isInteger(index)) continue;
      if (index < 0 || index >= original.length || seen.has(index)) continue;
      seen.add(index);
      kept.push({
        ...original[index],
        sentiment: pick(s, SENTIMENTS, "neutral"),
        impact: pick(impact, IMPACTS, "medium"),
      });
    }
    news[ticker] = kept;
    sentiment[ticker] = pick(verdict.overallSentiment, OVERALL, "neutral");
  }
  return { news, sentiment, unjudged };
}
