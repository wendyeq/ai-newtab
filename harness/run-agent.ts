import {
  credentialNeedle,
  emptyShownLedger,
  mergeShownHistory,
  pruneShownHistory,
  collectSources,
  curate,
  DEFAULT_BLOCKED_SITES,
  design,
  domainOfUrl,
  homepageChat,
  stories,
  type Edition,
  type ShownItem,
  type ShownLedger,
} from "@homepage/agent-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import { OUT_DIR, OUT_PATH, nodeBridge } from "./node-bridge";

const apiKey = process.env.AI_NEWTAB_API_KEY;

function parseEditionCount(argv: string[]): number {
  const idx = argv.indexOf("--editions");
  const raw = idx >= 0 ? argv[idx + 1] : process.env.AI_NEWTAB_EDITIONS;
  const parsed = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, 10) : 1;
}

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );
}

function titleSimilarity(a: string, b: string): number {
  const sa = titleTokens(a);
  const sb = titleTokens(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

async function main() {
  const baseUrl = process.env.AI_NEWTAB_BASE_URL;
  const model = process.env.AI_NEWTAB_MODEL;
  if (!baseUrl || !apiKey || !model) {
    throw new Error("Set AI_NEWTAB_BASE_URL, AI_NEWTAB_API_KEY, and AI_NEWTAB_MODEL");
  }

  const editions = parseEditionCount(process.argv.slice(2));
  const needle = credentialNeedle(baseUrl, apiKey);
  let ledger: ShownLedger = emptyShownLedger();
  const seenUrls = new Set<string>();
  const priorItems: ShownItem[] = [];
  const allDomains = new Set<string>();
  let totalItems = 0;
  let totalUrlOverlaps = 0;
  let totalSimilarTitles = 0;
  const signal = new AbortController().signal;
  const chat = homepageChat({ baseUrl, apiKey, model }, signal);
  const prompt = process.env.HOMEPAGE_PROMPT ?? "";

  mkdirSync(OUT_DIR, { recursive: true });

  for (let edition = 1; edition <= editions; edition++) {
    const now = new Date(Date.now() + (edition - 1) * 6 * 60 * 60 * 1000);
    if (editions > 1) console.log(`\n=== Edition ${edition}/${editions} ===`);

    const shown = pruneShownHistory(ledger, now);
    const selection = await collectSources(
      nodeBridge,
      chat,
      shown,
      DEFAULT_BLOCKED_SITES,
      prompt,
      (phase) => console.log(phase),
      signal,
    );
    const draft = await curate(chat, selection, prompt, DEFAULT_BLOCKED_SITES, shown);
    draft.layout = await design(chat, draft, prompt).catch(() => undefined);
    const json = JSON.stringify(draft, null, 2);
    if (needle && json.includes(needle)) throw new Error("Edition contains the API key");
    const html = renderEdition(draft);
    const items = stories(draft).map((s) => ({
      ...s,
      domain: domainOfUrl(s.url)!,
      shownAt: now.toISOString(),
    }));
    const urlOverlaps = items.filter((it) => seenUrls.has(it.url));
    const similarTitles = items.filter(
      (it) =>
        it.title &&
        !seenUrls.has(it.url) &&
        priorItems.some((prev) => prev.title && titleSimilarity(prev.title, it.title) >= 0.7),
    );
    totalItems += items.length;
    totalUrlOverlaps += urlOverlaps.length;
    totalSimilarTitles += similarTitles.length;
    for (const it of items) {
      seenUrls.add(it.url);
      priorItems.push(it);
      if (it.domain) allDomains.add(it.domain);
    }
    ledger = mergeShownHistory(ledger, { items, scrapedDomains: draft.scrapedDomains }, now);

    const jsonPath = editions === 1 ? OUT_PATH : join(OUT_DIR, `homepage-edition-${edition}.json`);
    const htmlPath =
      editions === 1 ? join(OUT_DIR, "homepage.html") : join(OUT_DIR, `homepage-edition-${edition}.html`);
    writeFileSync(jsonPath, json);
    writeFileSync(htmlPath, html);
    if (editions > 1 && edition === editions) {
      writeFileSync(OUT_PATH, json);
      writeFileSync(join(OUT_DIR, "homepage.html"), html);
    }

    console.log(`${Buffer.byteLength(json)} bytes: ${relative(process.cwd(), jsonPath)}`);
    console.log(`${Buffer.byteLength(html)} bytes: ${relative(process.cwd(), htmlPath)}`);
    if (editions > 1) {
      console.log(
        `edition ${edition}: links=${items.length}, urlOverlaps=${urlOverlaps.length}, similarTitles=${similarTitles.length}`,
      );
    }
  }

  if (editions > 1) {
    const overlapRate = totalItems > 0 ? ((totalUrlOverlaps / totalItems) * 100).toFixed(1) : "0.0";
    console.log(
      `\nSummary (${editions} editions): overlapRate=${overlapRate}% (${totalUrlOverlaps}/${totalItems}), similarTitles=${totalSimilarTitles}, uniqueDomains=${allDomains.size}`,
    );
  }
}

/** A static local reading copy, never an evaluator for model output. */
export function renderEdition(edition: Edition) {
  const el = React.createElement;
  return renderToString(
    el(
      "main",
      null,
      el("h1", null, edition.title),
      ...stories(edition).map((s) =>
        el(
          "article",
          { key: s.id },
          el("a", { href: s.url, rel: "noopener noreferrer", target: "_blank" }, s.title),
          el("p", null, s.summary),
        ),
      ),
    ),
  );
}

if (import.meta.main) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "unknown error";
    const baseUrl = process.env.AI_NEWTAB_BASE_URL;
    const needle = baseUrl && apiKey ? credentialNeedle(baseUrl, apiKey) : "";
    console.error(`build failed: ${needle ? message.split(needle).join("[redacted]") : message}`);
    process.exit(1);
  });
}
