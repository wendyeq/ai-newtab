import {
  credentialNeedle,
  emptyShownLedger,
  mergeShownHistory,
  pruneShownHistory,
  runHomepageBuild,
  type ShownItem,
  type ShownLedger,
} from "@homepage/agent-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import { transform } from "sucrase";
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
  let totalRejections = 0;

  mkdirSync(OUT_DIR, { recursive: true });

  for (let edition = 1; edition <= editions; edition++) {
    const now = new Date(Date.now() + (edition - 1) * 6 * 60 * 60 * 1000);
    let editionRejections = 0;
    if (editions > 1) console.log(`\n=== Edition ${edition}/${editions} ===`);

    const result = await runHomepageBuild({
      baseUrl,
      apiKey,
      model,
      bridge: nodeBridge,
      userSystemPrompt: process.env.HOMEPAGE_PROMPT,
      recentExposure: pruneShownHistory(ledger, now),
      now,
      callbacks: {
        onPhase: (phase) => console.log(`[${phase}]`),
        onLog: (line) => {
          if (line.startsWith("dedupe: rejected")) editionRejections += 1;
        },
      },
    });
    if (needle && result.code.includes(needle)) throw new Error("generated source contains the API key");

    const html = executeGeneratedHomepage(result.code);
    if (needle && html.includes(needle)) throw new Error("rendered homepage contains the API key");

    const items = result.exposure.items;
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
    totalRejections += editionRejections;
    for (const it of items) {
      seenUrls.add(it.url);
      priorItems.push(it);
      if (it.domain) allDomains.add(it.domain);
    }
    ledger = mergeShownHistory(ledger, result.exposure, now);

    const tsxPath = editions === 1 ? OUT_PATH : join(OUT_DIR, `homepage-edition-${edition}.tsx`);
    const htmlPath = editions === 1 ? join(OUT_DIR, "homepage.html") : join(OUT_DIR, `homepage-edition-${edition}.html`);
    writeFileSync(tsxPath, result.code);
    writeFileSync(htmlPath, html);
    if (editions > 1 && edition === editions) {
      writeFileSync(OUT_PATH, result.code);
      writeFileSync(join(OUT_DIR, "homepage.html"), html);
    }

    console.log(`${Buffer.byteLength(result.code)} bytes: ${relative(process.cwd(), tsxPath)}`);
    console.log(`${Buffer.byteLength(html)} bytes: ${relative(process.cwd(), htmlPath)}`);
    if (editions > 1) {
      console.log(
        `edition ${edition}: links=${items.length}, urlOverlaps=${urlOverlaps.length}, similarTitles=${similarTitles.length}, rejections=${editionRejections}`,
      );
    }
  }

  if (editions > 1) {
    const overlapRate = totalItems > 0 ? ((totalUrlOverlaps / totalItems) * 100).toFixed(1) : "0.0";
    console.log(
      `\nSummary (${editions} editions): overlapRate=${overlapRate}% (${totalUrlOverlaps}/${totalItems}), similarTitles=${totalSimilarTitles}, uniqueDomains=${allDomains.size}, dedupeRejections=${totalRejections}`,
    );
  }
}

/** Generated source runs as a function. Hide the harness key from `process` and from `globalThis`. */
export function executeGeneratedHomepage(code: string): string {
  const js = transform(code, {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "classic",
  }).code;
  const module_ = { exports: {} as { default?: unknown; PersonalizedHomepage?: unknown } };
  const require_ = (name: string) => {
    if (name === "react") return React;
    throw new Error("component may only import React");
  };
  const keyName = "AI_NEWTAB_API_KEY";
  const saved = process.env[keyName];
  delete process.env[keyName];
  try {
    new Function("require", "module", "exports", "React", "process", js)(
      require_,
      module_,
      module_.exports,
      React,
      { env: {} },
    );
    const Component = module_.exports.default ?? module_.exports.PersonalizedHomepage;
    if (typeof Component !== "function") throw new Error("no default-exported component found");
    return renderToString(React.createElement(Component as React.FunctionComponent));
  } finally {
    if (saved !== undefined) process.env[keyName] = saved;
  }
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
