/** Static fixture check only. The Chrome harness checks actual layout and exposure. */
import { readFileSync } from "node:fs";
import { DEFAULT_BLOCKED_SITES, safeUrl, stories, type Edition } from "@homepage/agent-core";
import { OUT_PATH } from "./node-bridge";

const edition: Edition = JSON.parse(readFileSync(process.argv[2] ?? OUT_PATH, "utf8"));
const items = stories(edition);
const urls = new Set(items.map((s) => s.url));
if (!edition.title || items.some((s) => !s.title || !safeUrl(s.url, DEFAULT_BLOCKED_SITES))) {
  throw new Error("Missing title or invalid story URL");
}
if (urls.size < 5 || urls.size !== items.length) throw new Error("Expected at least five distinct stories");
if ([...urls].some((h) => /example\.com|placeholder|#$/.test(h))) throw new Error("Placeholder link");
console.log("Verified", urls.size, "links;", edition.layout ? "creative" : "simple", "edition");
