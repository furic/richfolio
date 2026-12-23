import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildMentionsHtml,
  buildMentionsTelegram,
  fetchMentions,
  formatMentionLine,
  timesUsual,
  toMentionsAsset,
} from "../src/fetchMentions.js";
import type { QuoteData } from "../src/fetchPrices.js";

// Invented numbers. Seven days ending the day before "today" = 2026-03-12 (Thu):
// Wed 4 to Tue 10 March, so the window includes a weekend.
const DATES = ["04", "05", "06", "07", "08", "09", "10"].map((d) => `2026-03-${d}`);

const series = (values: (number | null)[], dates = DATES) =>
  dates.map((date, i) => ({ date, value: values[i] as number }));

const quotes = {
  AAA: { quoteType: "EQUITY" },
  BBB: { quoteType: "ETF" },
  BTC: { quoteType: "CRYPTOCURRENCY" },
} as unknown as Record<string, QuoteData>;

function stub(mentions: (number | null)[], index: (number | null)[]) {
  const calls: URL[] = [];
  const headers: unknown[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push(u);
    headers.push(init?.headers);
    const values = u.searchParams.get("kind") === "index" ? index : mentions;
    return Response.json({ success: true, data: { series: series(values) } });
  }) as typeof fetch;
  return { impl, calls, headers };
}

describe("toMentionsAsset", () => {
  it("maps stocks, ETFs and known coins", () => {
    assert.deepEqual(toMentionsAsset("AAA", "EQUITY"), { class: "stock", identifier: "AAA" });
    assert.deepEqual(toMentionsAsset("BBB", "ETF"), { class: "etf", identifier: "BBB" });
    assert.deepEqual(toMentionsAsset("BTC", "CRYPTOCURRENCY"), {
      class: "crypto",
      identifier: "bitcoin",
    });
  });

  it("skips what it cannot name safely", () => {
    assert.equal(toMentionsAsset("AAA.L", "EQUITY"), null);
    assert.equal(toMentionsAsset("ZZZ", "CRYPTOCURRENCY"), null);
    assert.equal(toMentionsAsset("BTC_CRO", undefined), null);
  });
});

describe("timesUsual", () => {
  it("does not read a weekday after a quiet weekend as a spike", () => {
    const values = [900, 950, 920, 200, 210, 930, 940];
    for (let end = 1; end <= values.length; end++) {
      assert.equal(timesUsual(series(values).slice(0, end), "stock"), null);
    }
  });

  it("does not let two weekend days drag down a short weekday baseline", () => {
    const s = series([900, 100, 100, 950], DATES.slice(2, 6));
    assert.equal(timesUsual(s, "stock"), null);
  });

  it("flags a weekday far above the earlier weekdays", () => {
    assert.equal(timesUsual(series([100, 110, 90, 10, 12, 100, 300]), "stock"), 3);
  });

  it("gives no verdict at the weekend for stocks", () => {
    assert.equal(timesUsual(series([10, 10, 10, 900]).slice(0, 4), "stock"), null);
  });

  it("compares coins across the whole week", () => {
    assert.equal(timesUsual(series([50, 50, 50, 50, 50, 50, 150]), "crypto"), 3);
  });
});

describe("fetchMentions", () => {
  it("does nothing without a key", async () => {
    const { impl, calls } = stub([1], [1]);
    assert.deepEqual(await fetchMentions(["AAA"], quotes, "", impl), {});
    assert.equal(calls.length, 0);
  });

  it("asks for 7 days with a Bearer key and reads the latest day", async () => {
    const { impl, calls, headers } = stub(
      [100, 110, 90, 10, 12, 100, 300],
      [50, 50, 50, 50, 50, 50, 61],
    );
    const result = await fetchMentions(["AAA"], quotes, "test-key", impl);
    assert.deepEqual(result.AAA, { date: "2026-03-10", mentions: 300, tone: 61, timesUsual: 3 });
    assert.deepEqual(
      calls.map((u) => [u.pathname, u.searchParams.get("kind"), u.searchParams.get("days")]),
      [
        ["/api/v2/get_chart_data", "mentions", "7"],
        ["/api/v2/get_chart_data", "index", "7"],
      ],
    );
    assert.deepEqual(headers[0], { Authorization: "Bearer test-key" });
  });

  it("never treats a null day as zero", async () => {
    // Latest mentions day null: fall back to the day before. That day has no tone.
    const { impl } = stub([100, null, 100, 100, 100, 100, null], [40, 40, 40, 40, 40, null, 40]);
    const { AAA } = await fetchMentions(["AAA"], quotes, "k", impl);
    assert.deepEqual(AAA, { date: "2026-03-09", mentions: 100, tone: null, timesUsual: null });
    assert.doesNotMatch(formatMentionLine(AAA), /tone| 0 /);
  });

  it("leaves out a ticker with no data", async () => {
    const { impl } = stub([null, null, null, null, null, null, null], []);
    assert.deepEqual(await fetchMentions(["AAA"], quotes, "k", impl), {});
  });

  it("skips one failing ticker but stops when the allowance is used up", async () => {
    for (const [status, expected] of [
      [422, 2],
      [429, 1],
      [401, 1],
    ]) {
      let calls = 0;
      const impl = (async () => {
        calls++;
        return new Response("{}", { status });
      }) as typeof fetch;
      assert.deepEqual(await fetchMentions(["AAA", "BBB"], quotes, "k", impl), {});
      assert.equal(calls, expected);
    }
  });
});

describe("mention rendering", () => {
  const data = {
    AAA: { date: "2026-03-10", mentions: 1234, tone: 61, timesUsual: 2.5 },
    BBB: { date: "2026-03-10", mentions: 40, tone: null, timesUsual: null },
  };
  const style = { cardBg: "#000", border: "#111", blue: "#222", muted: "#333" };

  it("formats a line", () => {
    assert.equal(
      formatMentionLine(data.AAA),
      "1,234 mentions on Tue 10 Mar, tone 61/100, far above usual (2.5x)",
    );
  });

  it("lists every holding in the email and only unusual ones in Telegram", () => {
    const html = buildMentionsHtml(data, style);
    assert.match(html, /AAA/);
    assert.match(html, /BBB/);
    const telegram = buildMentionsTelegram(data).join("\n");
    assert.match(telegram, /AAA/);
    assert.doesNotMatch(telegram, /BBB/);
  });

  it("renders nothing without data", () => {
    assert.equal(buildMentionsHtml({}, style), "");
    assert.deepEqual(buildMentionsTelegram({}), []);
  });
});
