/**
 * Contracts shared by every host that can drive the homepage agent.
 *
 * The orchestrator is deliberately ignorant of *where* it runs. The extension
 * supplies a bridge backed by `chrome.history` / `chrome.tabs`; the Node test
 * harness supplies one backed by fixtures and `fetch`. Nothing in this package
 * may import `chrome`, `browser`, or `node:*`.
 */

/** One domain's worth of browsing history, narrowed to fit in a context window. */
export type SiteBucket = "core" | "recent" | "explore";

export interface SiteDigest {
  domain: string;
  visits: number;
  pages: number;
  /** ISO 8601 — the model reasons about dates, not epoch milliseconds. */
  lastVisit: string;
  score: number;
  bucket?: SiteBucket;
  /** True when this domain was already scraped recently, to encourage rotation. */
  recentlyScraped?: boolean;
  /** Capped. `urls[]` is dropped entirely. */
  sampleTitles: string[];
}

export interface GetHistoryResult {
  windowDays: number;
  /** What the model is *not* seeing. Without this it assumes the digest is exhaustive. */
  totalSitesSeen: number;
  sites: SiteDigest[];
}

/** One raw bookmark leaf as a BrowserBridge returns it — before filtering & sampling. */
export interface RawBookmark {
  title: string;
  url: string;
  folderPath: string;
  dateAdded?: number;
}

/** One sampled bookmark handed to the model. */
export interface BookmarkSample {
  title: string;
  url: string;
  domain: string;
  folderPath: string;
  /** ISO 8601 when available, otherwise null. */
  dateAdded: string | null;
}

export interface GetBookmarksResult {
  /** Eligible (non-blocked, non-intranet) bookmarks in the user's library. */
  totalBookmarksSeen: number;
  bookmarks: BookmarkSample[];
}

export interface GetPageHtmlResult {
  pages: Array<{ url: string; title: string; html: string; truncated: boolean }>;
  /** Surfaced, never swallowed: partial failure is information the model needs. */
  failed: Array<{ url: string; reason: string }>;
}

/** Raw per-domain history, as a BrowserBridge returns it — before `buildHistoryDigest` narrows it. */
export interface RawSiteMetadata {
  domain: string;
  totalVisits: number;
  uniquePages: number;
  lastVisitTime: number;
  averageVisitsPerDay: number;
  titles: string[];
  urls: string[];
  /** Optional subset of `urls` visited within the recent read-dedupe window (e.g. 7d). */
  recentUrls?: string[];
  relevanceScore: number;
}

export interface ScrapedPage {
  url: string;
  /** Where the page ended up after redirects, when the host can tell. */
  finalUrl?: string;
  /** The address the browser connected to for the page, when the host can tell it is not a proxy's. */
  ip?: string;
  title: string;
  html: string;
}

/** The capabilities supplied by the host browser. */
export interface BrowserBridge {
  getHistory(args: {
    daysToAnalyze: number;
    maxResults: number;
  }): Promise<{ sites: RawSiteMetadata[]; totalSitesSeen: number }>;

  /** Optional: raw bookmarks from chrome.bookmarks, before intranet/blocklist filtering. */
  getBookmarks?(): Promise<RawBookmark[]>;

  getPageHtml(args: {
    urls: string[];
    loadDelayMs?: number;
    /** Progress notes from the loader itself, e.g. an anti-bot check it is waiting out. */
    onLog?: (line: string) => void;
  }): Promise<{ pages: ScrapedPage[]; failed: Array<{ url: string; reason: string }> }>;
}

export type RunPhase =
  | "setup"
  | "history"
  | "scraping"
  | "analyzing"
  | "writing"
  | "done"
  | "error";

export interface RunCallbacks {
  onPhase?(phase: RunPhase, detail?: string): void;
  /** Assistant narration, for a progress panel. */
  onText?(text: string): void;
  onLog?(line: string): void;
}

/** One article/link previously featured on a generated homepage. */
export interface ShownItem {
  /** Normalized URL (tracking params, hash, trailing slash stripped) — dedupe key. */
  url: string;
  /** Visible link text or heading when shown, used for prompt context. */
  title: string;
  /** Normalized hostname without leading www. */
  domain: string;
  /** ISO 8601 timestamp when shown. */
  shownAt: string;
}

/** Rolling local ledger of what recent homepages already showed and scraped. */
export interface ShownLedger {
  items: ShownItem[];
  /** Normalized domain -> ISO 8601 timestamp of last scrape. */
  scrapedDomains: Record<string, string>;
}

export interface HomepageBuildResult {
  code: string;
  /** Newly exposed links and scraped domains from this build, ready to merge into storage. */
  exposure: ShownLedger;
}
