import type { RawSiteMetadata, ShownItem, ShownLedger } from "./types";

export const DEFAULT_COOLDOWN_DAYS = 7;
export const SHOWN_LEDGER_CAP = 300;
export const PROMPT_RECENT_ITEMS_CAP = 60;
export const DOMAIN_COOLDOWN_HOURS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Tracking query keys stripped during URL normalization so the same article shares one key. */
const TRACKING_PARAMS =
  /^(?:utm_[a-z0-9_]+|ref|ref_src|ref_url|fbclid|gclid|yclid|mc_cid|mc_eid|igshid|spm|si|s|t_?src|source)$/i;

/** Asset extensions excluded when scanning TSX strings for article links. */
const ASSET_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|woff2?|ttf|eot|mp4|webm|mp3|wav)$/i;

const ASSET_HOSTS = new Set([
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
]);

export function emptyShownLedger(): ShownLedger {
  return { items: [], scrapedDomains: {} };
}

/**
 * Normalize an HTTP(S) URL for deduplication: lowercase host without `www.`,
 * drop `#hash`, strip common tracking parameters, sort remaining query params,
 * and drop trailing slashes on non-root paths.
 */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  u.hash = "";
  const toDelete: string[] = [];
  u.searchParams.forEach((_value, key) => {
    if (TRACKING_PARAMS.test(key)) toDelete.push(key);
  });
  for (const key of toDelete) u.searchParams.delete(key);
  u.searchParams.sort();
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const search = u.search;
  return `${u.origin}${path}${search}`;
}

/** Site roots (e.g. `https://news.ycombinator.com/`) are navigation/source hubs, not articles. */
export function isSiteRootUrl(normalizedUrl: string): boolean {
  try {
    const u = new URL(normalizedUrl);
    return (u.pathname === "/" || u.pathname === "") && !u.search;
  } catch {
    return false;
  }
}

export function domainOfUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function isLikelyAssetUrl(normalizedUrl: string): boolean {
  try {
    const u = new URL(normalizedUrl);
    if (ASSET_HOSTS.has(u.hostname)) return true;
    return ASSET_EXT.test(u.pathname);
  } catch {
    return false;
  }
}

function stripJsxText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\{[^}]*\}/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Extract non-root external article links from generated PersonalizedHomepage TSX.
 * Handles both inline `<a href="...">Title</a>` and data arrays like
 * `{ title: "...", url: "https://..." }`.
 */
export function extractLinksFromTsx(source: string, shownAt = new Date().toISOString()): ShownItem[] {
  const byUrl = new Map<string, ShownItem>();

  const record = (rawUrl: string, rawTitle: string) => {
    const url = normalizeUrl(rawUrl);
    if (!url || isSiteRootUrl(url) || isLikelyAssetUrl(url)) return;
    const domain = domainOfUrl(url);
    if (!domain) return;
    const title = rawTitle.trim().slice(0, 120);
    const existing = byUrl.get(url);
    if (!existing) {
      byUrl.set(url, { url, title, domain, shownAt });
    } else if (!existing.title && title) {
      existing.title = title;
    }
  };

  // Pass 1: inline <a ... href="..." ...>inner text</a>
  const anchorRe =
    /<a\b[^>]*\bhref\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)'|\{\s*["'`](https?:\/\/[^"'`]+)["'`]\s*\})[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of source.matchAll(anchorRe)) {
    const rawUrl = m[1] ?? m[2] ?? m[3] ?? "";
    const inner = stripJsxText(m[4] ?? "");
    record(rawUrl, inner);
  }

  // Pass 2: object literals with url/href/link fields (e.g. stories arrays)
  const objectBlockRe = /\{[^{}]{10,1200}\}/g;
  const objUrlRe = /\b(?:url|href|link)\s*:\s*["'`](https?:\/\/[^"'`\s]+)["'`]/i;
  const objTitleRe = /\b(?:title|headline|name|text|label|summary)\s*:\s*["'`]([^"'`\n]{2,140})["'`]/i;
  for (const m of source.matchAll(objectBlockRe)) {
    const block = m[0];
    const urlMatch = objUrlRe.exec(block);
    if (!urlMatch) continue;
    const titleMatch = objTitleRe.exec(block);
    record(urlMatch[1]!, titleMatch?.[1] ?? "");
  }

  // Pass 3: standalone href="https://..." (including self-closing or dynamic children)
  const hrefRe = /\bhref\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)'|\{\s*["'`](https?:\/\/[^"'`]+)["'`]\s*\})/gi;
  for (const m of source.matchAll(hrefRe)) {
    record(m[1] ?? m[2] ?? m[3] ?? "", "");
  }

  return [...byUrl.values()];
}

/**
 * Collect normalized article URLs the user already visited in their browser
 * within `windowDays`, excluding bare site roots.
 */
export function collectReadArticleUrls(
  sites: RawSiteMetadata[],
  nowMs = Date.now(),
  windowDays = DEFAULT_COOLDOWN_DAYS,
): Set<string> {
  const cutoff = nowMs - windowDays * DAY_MS;
  const read = new Set<string>();

  for (const site of sites) {
    const urls =
      site.recentUrls !== undefined
        ? site.recentUrls
        : site.lastVisitTime >= cutoff
          ? site.urls
          : [];
    for (const raw of urls) {
      const norm = normalizeUrl(raw);
      if (!norm || isSiteRootUrl(norm) || isLikelyAssetUrl(norm)) continue;
      read.add(norm);
    }
  }
  return read;
}

/** Drop entries older than `cooldownDays` and cap the item list at `SHOWN_LEDGER_CAP`. */
export function pruneShownHistory(
  ledger: ShownLedger | undefined,
  now = new Date(),
  cooldownDays = DEFAULT_COOLDOWN_DAYS,
): ShownLedger {
  if (!ledger) return emptyShownLedger();
  const cutoffMs = now.getTime() - cooldownDays * DAY_MS;

  const items: ShownItem[] = [];
  const seen = new Set<string>();
  const sorted = [...(ledger.items ?? [])].sort((a, b) => Date.parse(b.shownAt) - Date.parse(a.shownAt));

  for (const item of sorted) {
    const ts = Date.parse(item.shownAt);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const norm = normalizeUrl(item.url);
    if (!norm || isSiteRootUrl(norm) || seen.has(norm)) continue;
    seen.add(norm);
    items.push({
      url: norm,
      title: (item.title ?? "").trim().slice(0, 120),
      domain: item.domain || domainOfUrl(norm) || "",
      shownAt: item.shownAt,
    });
    if (items.length >= SHOWN_LEDGER_CAP) break;
  }

  const scrapedDomains: Record<string, string> = {};
  for (const [domain, iso] of Object.entries(ledger.scrapedDomains ?? {})) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const clean = domain.toLowerCase().replace(/^www\./, "");
    if (clean) scrapedDomains[clean] = iso;
  }

  return { items, scrapedDomains };
}

/** Merge newly generated exposure into the existing ledger, pruning expired rows. */
export function mergeShownHistory(
  prev: ShownLedger | undefined,
  next: ShownLedger | undefined,
  now = new Date(),
  cooldownDays = DEFAULT_COOLDOWN_DAYS,
): ShownLedger {
  const base = pruneShownHistory(prev, now, cooldownDays);
  const incoming = pruneShownHistory(next, now, cooldownDays);

  const byUrl = new Map<string, ShownItem>();
  for (const item of base.items) byUrl.set(item.url, item);
  for (const item of incoming.items) {
    const existing = byUrl.get(item.url);
    if (!existing || Date.parse(item.shownAt) >= Date.parse(existing.shownAt)) {
      byUrl.set(item.url, {
        ...item,
        title: item.title || existing?.title || "",
      });
    }
  }

  const scrapedDomains: Record<string, string> = { ...base.scrapedDomains };
  for (const [domain, iso] of Object.entries(incoming.scrapedDomains)) {
    const prevIso = scrapedDomains[domain];
    if (!prevIso || Date.parse(iso) >= Date.parse(prevIso)) {
      scrapedDomains[domain] = iso;
    }
  }

  return pruneShownHistory({ items: [...byUrl.values()], scrapedDomains }, now, cooldownDays);
}

/** Domains scraped within the last `domainCooldownHours` — deprioritized in explore rotation. */
export function recentlyScrapedDomainSet(
  ledger: ShownLedger | undefined,
  now = new Date(),
  domainCooldownHours = DOMAIN_COOLDOWN_HOURS,
): Set<string> {
  const result = new Set<string>();
  if (!ledger?.scrapedDomains) return result;
  const cutoff = now.getTime() - domainCooldownHours * HOUR_MS;
  for (const [domain, iso] of Object.entries(ledger.scrapedDomains)) {
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts >= cutoff) {
      result.add(domain.toLowerCase().replace(/^www\./, ""));
    }
  }
  return result;
}

/** Return generated article links that collide with recently shown or read URLs. */
export function findDuplicateLinks(source: string, blockedUrls: ReadonlySet<string>): ShownItem[] {
  if (blockedUrls.size === 0) return [];
  return extractLinksFromTsx(source).filter((item) => blockedUrls.has(item.url));
}

export function formatDuplicateError(duplicates: ShownItem[]): string {
  const sample = duplicates
    .slice(0, 8)
    .map((d) => (d.title ? `- ${d.title} (${d.url})` : `- ${d.url}`))
    .join("\n");
  const extra = duplicates.length > 8 ? `\n...and ${duplicates.length - 8} more` : "";
  return [
    `source rejected: ${duplicates.length} link(s) were already shown recently or already read by the user:`,
    sample + extra,
    `Replace them with fresh, unread stories from the scraped pages or bookmarks. If covering a concrete new development on the same topic, link to the new post/release URL instead.`,
  ].join("\n");
}
