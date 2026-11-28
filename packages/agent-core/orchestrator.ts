import { buildBookmarkDigest } from "./bookmark-digest";
import {
  DEFAULT_COOLDOWN_DAYS,
  collectReadArticleUrls,
  domainOfUrl,
  extractLinksFromTsx,
  findDuplicateLinks,
  formatDuplicateError,
  pruneShownHistory,
  recentlyScrapedDomainSet,
} from "./dedupe";
import { buildHistoryDigest } from "./history-digest";
import { HOMEPAGE_SYSTEM_PROMPT, buildKickoffMessage } from "./prompt";
import { DEFAULT_BLOCKED_SITES, isAllowedUrl, isBlocked, isPrivateAddress, normalizeBlockList } from "./site-filter";
import {
  DEFAULTS,
  GET_BOOKMARKS_SCHEMA,
  GET_HISTORY_SCHEMA,
  GET_PAGE_HTML_SCHEMA,
  type ToolInputSchema,
} from "./schemas";
import { DONE, LOOP_DONE, credentialNeedle, runToolLoop, type LoopTool } from "./tool-loop";
import type {
  BrowserBridge,
  GetPageHtmlResult,
  HomepageBuildResult,
  RunCallbacks,
  ShownLedger,
} from "./types";

export { credentialNeedle };

const DEFAULT_MAX_DUP_REJECTIONS = 2;

export interface RunOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  bridge: BrowserBridge;
  userSystemPrompt?: string;
  /** Re-read before every tool call so settings saved mid-build take effect. */
  blockedSites?: string[] | (() => Promise<string[]>);
  /** Recently shown links and scraped domains, used to prevent cross-edition repeats. */
  recentExposure?: ShownLedger;
  /** Days to cool down previously shown/read articles. Default 7. */
  cooldownDays?: number;
  /** Max times submitHomepage rejects repeated links before accepting with a log note. Default 2. */
  maxDuplicateRejections?: number;
  /** Optional host-provided source check (e.g. TSX compile) before accepting a submission. */
  validateSource?: (source: string) => string | null;
  callbacks?: RunCallbacks;
  signal?: AbortSignal;
  now?: Date;
}

export async function runHomepageBuild(opts: RunOptions): Promise<HomepageBuildResult> {
  const { baseUrl, apiKey, model, bridge, callbacks } = opts;
  callbacks?.onPhase?.("setup");

  if (!model.trim()) throw new Error("model must be nonempty");
  if (!apiKey.trim()) throw new Error("apiKey must be nonempty");

  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const cooldownDays = opts.cooldownDays ?? DEFAULT_COOLDOWN_DAYS;
  const maxDupRejections = Math.max(0, opts.maxDuplicateRejections ?? DEFAULT_MAX_DUP_REJECTIONS);
  const prunedExposure = pruneShownHistory(opts.recentExposure, now, cooldownDays);
  const blockedRepeatUrls = new Set<string>(prunedExposure.items.map((item) => item.url));
  const recentScrapedDomains = recentlyScrapedDomainSet(prunedExposure, now);
  const scrapedDomainsThisRun: Record<string, string> = {};
  let dupRejections = 0;

  const readBlockedSites = async () => {
    const listed = typeof opts.blockedSites === "function" ? await opts.blockedSites() : opts.blockedSites;
    return normalizeBlockList(listed ?? DEFAULT_BLOCKED_SITES);
  };
  let code: string | undefined;

  const checkSource = (source: string): string | null => {
    const baseError = homepageSourceError(source, baseUrl, apiKey) ?? opts.validateSource?.(source) ?? null;
    if (baseError) return baseError;

    const duplicates = findDuplicateLinks(source, blockedRepeatUrls);
    if (duplicates.length > 0) {
      if (dupRejections < maxDupRejections) {
        dupRejections += 1;
        callbacks?.onLog?.(
          `dedupe: rejected ${duplicates.length} repeated link(s) (attempt ${dupRejections}/${maxDupRejections})`,
        );
        return formatDuplicateError(duplicates);
      }
      callbacks?.onLog?.(
        `dedupe: accepted with ${duplicates.length} repeated link(s) after ${dupRejections} rejection(s)`,
      );
    }
    return null;
  };

  const registry: Record<string, LoopTool> = {
    getHistory: {
      description: "Returns a ranked digest of the user's most-visited domains. Call this first, once.",
      parameters: GET_HISTORY_SCHEMA,
      async run(input) {
        const daysToAnalyze = clampInt(
          input.daysToAnalyze,
          schemaNumber(GET_HISTORY_SCHEMA, "daysToAnalyze", "minimum"),
          schemaNumber(GET_HISTORY_SCHEMA, "daysToAnalyze", "maximum"),
          DEFAULTS.daysToAnalyze,
        );
        const maxResults = clampInt(
          input.maxResults,
          schemaNumber(GET_HISTORY_SCHEMA, "maxResults", "minimum"),
          schemaNumber(GET_HISTORY_SCHEMA, "maxResults", "maximum"),
          DEFAULTS.maxResults,
        );
        callbacks?.onPhase?.("history", `${daysToAnalyze}d`);
        const { sites, totalSitesSeen } = await bridge.getHistory({ daysToAnalyze, maxResults });
        const blockedSites = await readBlockedSites();
        const allowed = sites.filter((site) => !isBlocked(site.domain, blockedSites));
        const readUrls = collectReadArticleUrls(allowed, now.getTime(), cooldownDays);
        for (const url of readUrls) blockedRepeatUrls.add(url);
        const digest = buildHistoryDigest(allowed, {
          daysToAnalyze,
          maxResults,
          totalSitesSeen: totalSitesSeen - (sites.length - allowed.length),
          recentScrapedDomains,
          now: now.getTime(),
        });
        callbacks?.onLog?.(`history: ${digest.sites.length} of ${digest.totalSitesSeen} domains`);
        return digest;
      },
    },
    getBookmarks: {
      description:
        "Returns a randomized, domain-diverse sample of the user's bookmarks (excluding intranet and blocked sites). Call alongside getHistory.",
      parameters: GET_BOOKMARKS_SCHEMA,
      async run(input) {
        const maxResults = clampInt(
          input.maxResults,
          schemaNumber(GET_BOOKMARKS_SCHEMA, "maxResults", "minimum"),
          schemaNumber(GET_BOOKMARKS_SCHEMA, "maxResults", "maximum"),
          DEFAULTS.bookmarkSampleSize,
        );
        const raw = (await bridge.getBookmarks?.()) ?? [];
        const blockedSites = await readBlockedSites();
        const digest = buildBookmarkDigest(raw, {
          maxResults,
          blockedSites,
          recentUrls: blockedRepeatUrls,
        });
        callbacks?.onLog?.(`bookmarks: ${digest.bookmarks.length} of ${digest.totalBookmarksSeen} bookmarks`);
        return digest;
      },
    },
    getPageHtml: {
      description: "Loads URLs in the user's logged-in browser and returns sanitized HTML inline, possibly truncated, plus failures.",
      parameters: GET_PAGE_HTML_SCHEMA,
      async run(input): Promise<GetPageHtmlResult> {
        if (!Array.isArray(input.urls) || !input.urls.every((url) => typeof url === "string")) {
          throw new Error("getPageHtml requires a urls array of strings");
        }
        const urls = input.urls.slice(0, schemaNumber(GET_PAGE_HTML_SCHEMA, "urls", "maxItems"));
        callbacks?.onPhase?.("scraping", `${urls.length} pages`);
        const blockedSites = await readBlockedSites();
        const allowed: string[] = [];
        const failed: GetPageHtmlResult["failed"] = [];
        for (const url of urls) {
          if (isAllowedUrl(url, blockedSites)) allowed.push(url);
          else failed.push({ url, reason: "blocked by the user's settings" });
        }
        if (failed.length) callbacks?.onLog?.(`blocked: ${failed.length} url(s)`);

        const loaded = allowed.length
          ? await bridge.getPageHtml({
              urls: allowed,
              loadDelayMs: (input.loadDelayMs as number | undefined) ?? DEFAULTS.loadDelayMs,
              onLog: callbacks?.onLog,
            })
          : { pages: [], failed: [] };
        const currentBlockedSites = await readBlockedSites();
        const pages: GetPageHtmlResult["pages"] = [];
        const htmlLimit = 24_000;
        for (const page of loaded.pages) {
          if (!isAllowedUrl(page.finalUrl ?? page.url, currentBlockedSites) || (page.ip && isPrivateAddress(page.ip))) {
            failed.push({ url: page.url, reason: "blocked by the user's settings" });
            continue;
          }
          const scrapedDomain = domainOfUrl(page.finalUrl ?? page.url);
          if (scrapedDomain) scrapedDomainsThisRun[scrapedDomain] = nowIso;
          pages.push({
            url: page.url,
            title: page.title,
            html: page.html.slice(0, htmlLimit),
            truncated: page.html.length > htmlLimit,
          });
        }
        return { pages, failed: [...failed, ...loaded.failed] };
      },
    },
    submitHomepage: {
      description: "Submit the full PersonalizedHomepage React component source. This is the only way to finish the build.",
      parameters: {
        type: "object",
        properties: { source: { type: "string" } },
        required: ["source"],
      },
      async run(input) {
        const raw = typeof input.source === "string" ? input.source : "";
        const source = prepareHomepageSource(raw);
        const error = checkSource(source);
        if (error) return { error };
        code = source;
        callbacks?.onPhase?.("writing");
        return DONE;
      },
    },
  };

  let plainReplyNudges = 0;
  await runToolLoop({
    baseUrl,
    apiKey,
    model,
    systemPrompt: HOMEPAGE_SYSTEM_PROMPT,
    kickoff: buildKickoffMessage({
      now,
      userSystemPrompt: opts.userSystemPrompt,
      recentItems: prunedExposure.items,
    }),
    registry,
    onPlainReply(content) {
      const action = plainReplyAction(content, plainReplyNudges, checkSource);
      if (action.type === "accept") {
        code = action.source;
        callbacks?.onPhase?.("writing");
        return LOOP_DONE;
      }
      if (action.type === "stop") return null;
      plainReplyNudges += 1;
      return action.message;
    },
    stopError: "the model stopped without submitHomepage",
    callbacks: callbacks ? {
      onPhase: callbacks.onPhase,
      onText: callbacks.onText,
      onLog: callbacks.onLog,
    } : undefined,
    signal: opts.signal,
  });
  if (code === undefined) throw new Error("the model stopped without submitHomepage");
  return {
    code,
    exposure: {
      items: extractLinksFromTsx(code, nowIso),
      scrapedDomains: scrapedDomainsThisRun,
    },
  };
}

function schemaNumber(schema: ToolInputSchema, key: string, field: string): number {
  const prop = schema.properties[key];
  if (!prop || typeof prop !== "object") throw new Error(`missing schema for ${key}`);
  const value = (prop as Record<string, unknown>)[field];
  if (typeof value !== "number") throw new Error(`missing schema ${key}.${field}`);
  return value;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

const MAX_PLAIN_REPLY_NUDGES = 2;
const SUBMIT_NUDGE = "只调用 submitHomepage，把完整源码放进 source";
const REACT_IMPORT = /(?:from\s*["']react(?:\/[^"']*)?["']|import\s+React\b)/;

function plainReplyAction(
  content: string | null,
  nudgesUsed: number,
  checkSource: (source: string) => string | null,
): { type: "accept"; source: string } | { type: "nudge"; message: string } | { type: "stop" } {
  const source = prepareHomepageSource(content ?? "");
  const looksLike = looksLikeHomepageSource(source);
  const error = looksLike ? checkSource(source) : null;
  if (looksLike && !error) return { type: "accept", source };
  if (nudgesUsed >= MAX_PLAIN_REPLY_NUDGES) return { type: "stop" };
  return { type: "nudge", message: error ? `${error}\n${SUBMIT_NUDGE}` : SUBMIT_NUDGE };
}

function homepageSourceError(source: string, baseUrl: string, apiKey: string): string | null {
  const problems: string[] = [];
  if (!source.includes("PersonalizedHomepage")) problems.push("missing PersonalizedHomepage");
  if (!REACT_IMPORT.test(source)) problems.push("missing react import");
  const needle = credentialNeedle(baseUrl, apiKey);
  if (needle && source.includes(needle)) problems.push("contains the API key");
  if (!problems.length) return null;
  return `source rejected: ${problems.join("; ")}`;
}

function looksLikeHomepageSource(source: string): boolean {
  return /(?:function|class|const|let|var)\s+PersonalizedHomepage\b|\bPersonalizedHomepage\s*=/.test(source);
}

function prepareHomepageSource(raw: string): string {
  return sliceToCode(extractFenced(raw) ?? raw).trim();
}

function extractFenced(text: string): string | null {
  const trimmed = text.trim();
  const open = /```[^\r\n`]*\r?\n/.exec(trimmed);
  if (!open) return null;
  const start = open.index + open[0].length;
  const end = trimmed.lastIndexOf("```");
  if (end < start) return trimmed.slice(start).trim();
  return trimmed.slice(start, end).trim();
}

function sliceToCode(text: string): string {
  const lines = text.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && !codeLine(lines[start] ?? "")) start += 1;
  if (start === lines.length) return text.trim();
  let end = lines.length - 1;
  while (end > start && !codeLine(lines[end] ?? "")) end -= 1;
  return lines.slice(start, end + 1).join("\n");
}

function codeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("```")) return false;
  return /^(?:import\b|export\b|function\b|const\b|let\b|var\b|class\b|return\b|if\b|for\b|while\b|switch\b|type\b|interface\b|\/\/|\/\*|\*\/|[{}();<])/.test(trimmed)
    || trimmed.includes("PersonalizedHomepage")
    || trimmed.includes("=>");
}
