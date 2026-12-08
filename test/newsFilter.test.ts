import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { applyRelevanceFilter, buildRelevanceSchema } from "../src/newsFilter.js";
import type { NewsItem } from "../src/fetchNews.js";

function article(title: string): NewsItem {
  return { title, url: `https://example.com/${title}`, source: "Wire", publishedAt: "2026-12-07" };
}

const allNews: Record<string, NewsItem[]> = {
  BTC: [article("btc-a"), article("btc-b"), article("btc-c")],
  MU: [article("mu-a"), article("mu-b")],
  VOO: [],
};

describe("applyRelevanceFilter", () => {
  test("a well-formed verdict keeps only the approved articles", () => {
    const out = applyRelevanceFilter(allNews, [
      {
        ticker: "BTC",
        articles: [{ index: 2, sentiment: "bearish", impact: "high" }],
        overallSentiment: "bearish",
      },
      { ticker: "MU", articles: [], overallSentiment: "neutral" },
    ]);
    assert.deepEqual(
      out.news.BTC.map((a) => [a.title, a.sentiment, a.impact]),
      [["btc-c", "bearish", "high"]],
    );
    assert.deepEqual(out.news.MU, []);
    assert.deepEqual(out.sentiment, { BTC: "bearish", MU: "neutral" });
    assert.deepEqual(out.unjudged, []);
  });

  // The 2026-12-05..07 response: reasoning written into `ticker`, no articles at all.
  test("a degenerate response keeps everything instead of dropping everything", () => {
    const out = applyRelevanceFilter(allNews, [
      { ticker: "BTCid_or_similar_placeholder_BTC_is_implied_from_context_wait" },
    ]);
    assert.deepEqual(out.news, allNews);
    assert.deepEqual(out.unjudged, ["BTC", "MU"]);
    assert.deepEqual(out.sentiment, {});
  });

  test("an entry without an articles array is not a verdict (Dec 2-3 crash)", () => {
    const out = applyRelevanceFilter(allNews, [{ ticker: "MU", overallSentiment: "neutral" }]);
    assert.equal(out.news.MU.length, 2);
    assert.ok(out.unjudged.includes("MU"));
  });

  test("tickers Gemini skipped stay unfiltered while judged ones are filtered", () => {
    const out = applyRelevanceFilter(allNews, [
      { ticker: "MU", articles: [{ index: 0 }], overallSentiment: "bullish" },
    ]);
    assert.equal(out.news.BTC.length, 3);
    assert.deepEqual(
      out.news.MU.map((a) => a.title),
      ["mu-a"],
    );
    assert.deepEqual(out.unjudged, ["BTC"]);
  });

  test("bad indexes, duplicates and unknown labels are sanitised", () => {
    const out = applyRelevanceFilter(allNews, [
      {
        ticker: "BTC",
        articles: [
          { index: 0, sentiment: "euphoric", impact: "huge" },
          { index: 0, sentiment: "bullish", impact: "low" },
          { index: 7 },
          { index: -1 },
          { index: 1.5 },
          null,
        ],
        overallSentiment: "confused",
      },
    ]);
    assert.deepEqual(
      out.news.BTC.map((a) => [a.title, a.sentiment, a.impact]),
      [["btc-a", "neutral", "medium"]],
    );
    assert.equal(out.sentiment.BTC, "neutral");
  });

  test("a ticker that was never sent is ignored", () => {
    const out = applyRelevanceFilter(allNews, [
      { ticker: "TSLA", articles: [], overallSentiment: "bearish" },
    ]);
    assert.equal(out.news.TSLA, undefined);
    assert.equal(out.sentiment.TSLA, undefined);
  });

  test("a non-array response keeps everything", () => {
    const out = applyRelevanceFilter(allNews, { error: "nope" });
    assert.deepEqual(out.news, allNews);
  });
});

describe("buildRelevanceSchema", () => {
  test("constrains ticker to the tickers sent and requires every field", () => {
    const schema = buildRelevanceSchema(["BTC", "MU"]);
    assert.deepEqual(schema.items.properties.ticker.enum, ["BTC", "MU"]);
    assert.deepEqual(schema.items.required, ["ticker", "articles", "overallSentiment"]);
    assert.deepEqual(schema.items.properties.articles.items.required, [
      "index",
      "sentiment",
      "impact",
    ]);
  });
});
