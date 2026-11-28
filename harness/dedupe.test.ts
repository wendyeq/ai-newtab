import { describe, expect, test } from "bun:test";
import {
  SHOWN_LEDGER_CAP,
  collectReadArticleUrls,
  extractLinksFromTsx,
  findDuplicateLinks,
  isSiteRootUrl,
  mergeShownHistory,
  normalizeUrl,
  pruneShownHistory,
  recentlyScrapedDomainSet,
  type RawSiteMetadata,
  type ShownLedger,
} from "@homepage/agent-core";

describe("normalizeUrl & isSiteRootUrl", () => {
  test("strips www, hash, tracking params, trailing slashes, and sorts query params", () => {
    expect(
      normalizeUrl("https://www.Example.com/posts/abc/?utm_source=hn&b=2&a=1&fbclid=xyz#comments"),
    ).toBe("https://example.com/posts/abc?a=1&b=2");
    expect(normalizeUrl("https://news.ycombinator.com/item?id=123&ref=front#top")).toBe(
      "https://news.ycombinator.com/item?id=123",
    );
    expect(normalizeUrl("https://WWW.Lobste.rs/")).toBe("https://lobste.rs/");
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
  });

  test("identifies bare site roots without blocking article queries", () => {
    expect(isSiteRootUrl("https://news.ycombinator.com/")).toBe(true);
    expect(isSiteRootUrl("https://news.ycombinator.com/?p=2")).toBe(false);
    expect(isSiteRootUrl("https://news.ycombinator.com/item?id=123")).toBe(false);
  });
});

describe("extractLinksFromTsx", () => {
  test("extracts inline anchor links and data-array article objects while skipping roots and assets", () => {
    const tsx = `
import React from "react";
const stories = [
  { title: "Why B-Trees Win", url: "https://lobste.rs/s/abc123?utm_source=rss" },
  { headline: "Show HN: Local DB", href: "https://news.ycombinator.com/item?id=9001#reply" },
  { title: "Banner", url: "https://cdn.example.com/hero.png" },
];
export default function PersonalizedHomepage() {
  return (
    <main>
      <a href="https://news.ycombinator.com/">Hacker News</a>
      <a href={"https://www.jvns.ca/blog/2026/05/01/dns/"}><span>How DNS</span> works</a>
      <img src="https://example.com/pic.webp" />
      {stories.map((s) => <a key={s.url ?? s.href} href={s.url ?? s.href}>{s.title ?? s.headline}</a>)}
    </main>
  );
}`;
    const links = extractLinksFromTsx(tsx, "2026-11-28T08:00:00.000Z");
    const byUrl = new Map(links.map((it) => [it.url, it]));

    expect([...byUrl.keys()].sort()).toEqual([
      "https://jvns.ca/blog/2026/05/01/dns",
      "https://lobste.rs/s/abc123",
      "https://news.ycombinator.com/item?id=9001",
    ]);
    expect(byUrl.get("https://jvns.ca/blog/2026/05/01/dns")?.title).toBe("How DNS works");
    expect(byUrl.get("https://lobste.rs/s/abc123")?.title).toBe("Why B-Trees Win");
    expect(byUrl.get("https://news.ycombinator.com/item?id=9001")?.title).toBe("Show HN: Local DB");
  });
});

describe("collectReadArticleUrls", () => {
  test("prefers recentUrls when provided and always excludes site roots", () => {
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    const sites: RawSiteMetadata[] = [
      {
        domain: "news.ycombinator.com",
        totalVisits: 20,
        uniquePages: 3,
        lastVisitTime: now - dayMs,
        averageVisitsPerDay: 2,
        titles: ["HN", "Old", "Recent"],
        urls: [
          "https://news.ycombinator.com/",
          "https://news.ycombinator.com/item?id=old",
          "https://news.ycombinator.com/item?id=recent&utm_medium=web",
        ],
        recentUrls: [
          "https://news.ycombinator.com/",
          "https://news.ycombinator.com/item?id=recent&utm_medium=web",
        ],
        relevanceScore: 0.9,
      },
      {
        domain: "old-site.example.com",
        totalVisits: 5,
        uniquePages: 1,
        lastVisitTime: now - 10 * dayMs,
        averageVisitsPerDay: 0.3,
        titles: ["Stale"],
        urls: ["https://old-site.example.com/post-1"],
        relevanceScore: 0.2,
      },
    ];

    const read = collectReadArticleUrls(sites, now, 7);
    expect([...read]).toEqual(["https://news.ycombinator.com/item?id=recent"]);
  });
});

describe("pruneShownHistory & mergeShownHistory", () => {
  const now = new Date("2026-11-28T12:00:00.000Z");

  test("drops expired entries beyond 7 days and enforces cap", () => {
    const ledger: ShownLedger = {
      items: [
        {
          url: "https://example.com/expired",
          title: "Expired",
          domain: "example.com",
          shownAt: "2026-11-20T11:59:59.000Z",
        },
        {
          url: "https://www.example.com/fresh/?utm_source=x",
          title: "Fresh",
          domain: "example.com",
          shownAt: "2026-11-27T12:00:00.000Z",
        },
      ],
      scrapedDomains: {
        "expired.com": "2026-11-19T00:00:00.000Z",
        "WWW.Fresh.com": "2026-11-28T06:00:00.000Z",
      },
    };

    const pruned = pruneShownHistory(ledger, now, 7);
    expect(pruned.items.map((i) => i.url)).toEqual(["https://example.com/fresh"]);
    expect(Object.keys(pruned.scrapedDomains)).toEqual(["fresh.com"]);

    const recentDomains = recentlyScrapedDomainSet(pruned, now, 24);
    expect([...recentDomains]).toEqual(["fresh.com"]);

    const huge: ShownLedger = {
      items: Array.from({ length: SHOWN_LEDGER_CAP + 40 }, (_, i) => ({
        url: `https://example.com/p/${i}`,
        title: `Post ${i}`,
        domain: "example.com",
        shownAt: new Date(now.getTime() - i * 60_000).toISOString(),
      })),
      scrapedDomains: {},
    };
    const capped = pruneShownHistory(huge, now, 7);
    expect(capped.items).toHaveLength(SHOWN_LEDGER_CAP);
    expect(capped.items[0]?.url).toBe("https://example.com/p/0");
  });

  test("merges editions keeping latest timestamp and non-empty title", () => {
    const prev: ShownLedger = {
      items: [
        {
          url: "https://example.com/a",
          title: "Original Title",
          domain: "example.com",
          shownAt: "2026-11-27T08:00:00.000Z",
        },
      ],
      scrapedDomains: { "example.com": "2026-11-27T08:00:00.000Z" },
    };
    const next: ShownLedger = {
      items: [
        {
          url: "https://example.com/a",
          title: "",
          domain: "example.com",
          shownAt: "2026-11-28T08:00:00.000Z",
        },
        {
          url: "https://example.com/b",
          title: "Second",
          domain: "example.com",
          shownAt: "2026-11-28T08:00:00.000Z",
        },
      ],
      scrapedDomains: { "example.com": "2026-11-28T08:00:00.000Z", "lobste.rs": "2026-11-28T08:00:00.000Z" },
    };

    const merged = mergeShownHistory(prev, next, now, 7);
    expect(merged.items.map((i) => i.url)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(merged.items[0]?.title).toBe("Original Title");
    expect(merged.scrapedDomains["example.com"]).toBe("2026-11-28T08:00:00.000Z");
    expect(merged.scrapedDomains["lobste.rs"]).toBe("2026-11-28T08:00:00.000Z");
  });
});

describe("findDuplicateLinks", () => {
  test("detects normalized duplicates including tracking param variants", () => {
    const tsx = `
import React from "react";
export default function PersonalizedHomepage() {
  return (
    <main>
      <a href="https://www.example.com/old/?utm_source=twitter">Old Story</a>
      <a href="https://example.com/new">New Story</a>
    </main>
  );
}`;
    const dups = findDuplicateLinks(tsx, new Set(["https://example.com/old"]));
    expect(dups.map((d) => d.url)).toEqual(["https://example.com/old"]);
  });
});
