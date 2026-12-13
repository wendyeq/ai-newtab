import {
  DEFAULT_BLOCKED_SITES,
  emptyShownLedger,
  type ChatBudget,
  type Edition,
  type Selection,
  type ShownLedger,
} from "@homepage/agent-core";

/**
 * Everything the extension persists, in one place. All of it lives in
 * chrome.storage.local — including the API key, which anyone with access to the
 * browser profile can read. Fine for a tool you run yourself; not for one you
 * distribute (see ARCHITECTURE.md → Privacy).
 */
export const KEYS = {
  baseUrl: "baseUrl",
  apiKey: "apiKey",
  homepage: "homepageData", // legacy, read-only
  active: "activeEdition",
  previous: "previousEdition",
  candidate: "candidateEdition",
  recovery: "homepageRecovery",
  metrics: "homepageMetrics",
  systemPrompt: "systemPrompt",
  blockedSites: "blockedSites",
  model: "model",
  autoRebuild: "autoRebuild",
  creativeLayout: "creativeLayout",
  dailyTidy: "dailyTidy",
  tidyBatchSize: "tidyBatchSize",
  /** ISO timestamp of the last build *attempted* (success or not). */
  lastAutoBuildAttempt: "lastAutoBuildAttempt",
  /** Throttled mirror of the live build state, for tabs that open while the worker sleeps. */
  buildSnapshot: "buildSnapshot",
  /** Last failure still waiting for the user. Cleared on success or dismiss. */
  lastBuildFailure: "lastBuildFailure",
  /** Daily bookmark-tidy run: when it last ran, where the pass stands. */
  lastTidyAttempt: "lastTidyAttempt",
  tidyPass: "tidyPass",
  /** A generated plan waiting for the user to apply or dismiss. */
  tidyPendingPlan: "tidyPendingPlan",
  /** Undo data for the most recent apply. */
  tidyUndo: "tidyUndo",
  /** Last tidy-run failure, cleared on the next successful run. */
  tidyFailure: "tidyFailure",
  /** Rolling 7-day ledger of links shown on recent homepages and scraped domains. */
  shownHistory: "shownHistory",
} as const;

/** Stable id so a new failure replaces the previous notification instead of stacking. */
export const FAILURE_NOTIFICATION_ID = "homepage-build-failure";

export interface BuildFailure {
  message: string;
  /** ISO timestamp of when this failure was recorded. */
  at: string;
  /** False when the build was only interrupted and will retry on its own. */
  needsAttention: boolean;
  configuration?: boolean;
  layout?: boolean;
  retryAt?: number;
  retryNumber?: number;
}

export interface Homepage {
  /** The agent's raw TSX source. */
  code: string;
  /** ISO timestamp of when it was built. */
  timestamp: string;
}

export interface Settings {
  baseUrl: string;
  apiKey: string | null;
  systemPrompt: string;
  blockedSites: string[];
  model: string;
  /** Unset means on — auto-rebuild is opt-out. */
  autoRebuild: boolean;
  creativeLayout: boolean;
  /** Unset means on — tidy a small bookmark batch daily. */
  dailyTidy: boolean;
  /** Bookmarks reviewed per tidy run; default 15, clamped 5–50. */
  tidyBatchSize: number;
}

export const extensionStore = {
  async get<T>(key: string): Promise<T | undefined> {
    const result = await browser.storage.local.get(key);
    return result[key] as T | undefined;
  },
  async set(key: string, value: unknown): Promise<void> {
    await browser.storage.local.set({ [key]: value });
  },
  async remove(key: string): Promise<void> {
    await browser.storage.local.remove(key);
  },
};

export async function loadSettings(): Promise<Settings> {
  const s = await browser.storage.local.get([
    KEYS.baseUrl,
    KEYS.apiKey,
    KEYS.systemPrompt,
    KEYS.blockedSites,
    KEYS.model,
    KEYS.autoRebuild,
    KEYS.creativeLayout,
    KEYS.dailyTidy,
    KEYS.tidyBatchSize,
  ]);
  return {
    baseUrl: (s[KEYS.baseUrl] as string | undefined) ?? "",
    apiKey: (s[KEYS.apiKey] as string | undefined) ?? null,
    systemPrompt: (s[KEYS.systemPrompt] as string | undefined) ?? "",
    blockedSites: (s[KEYS.blockedSites] as string[] | undefined) ?? [...DEFAULT_BLOCKED_SITES],
    model: (s[KEYS.model] as string | undefined) ?? "",
    autoRebuild: s[KEYS.autoRebuild] !== false,
    creativeLayout: s[KEYS.creativeLayout] !== false,
    dailyTidy: s[KEYS.dailyTidy] !== false,
    tidyBatchSize: (s[KEYS.tidyBatchSize] as number | undefined) ?? 15,
  };
}

export async function saveSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  await browser.storage.local.set({ [KEYS[key]]: value });
}

export async function loadHomepage(): Promise<Homepage | undefined> {
  return extensionStore.get<Homepage>(KEYS.homepage);
}

export async function loadBuildFailure(): Promise<BuildFailure | undefined> {
  return extensionStore.get<BuildFailure>(KEYS.lastBuildFailure);
}

export async function saveBuildFailure(failure: BuildFailure): Promise<void> {
  await extensionStore.set(KEYS.lastBuildFailure, failure);
}

export async function clearBuildFailure(): Promise<void> {
  await extensionStore.remove(KEYS.lastBuildFailure);
}

export async function loadShownHistory(): Promise<ShownLedger> {
  const stored = await extensionStore.get<ShownLedger>(KEYS.shownHistory);
  if (
    !stored ||
    !Array.isArray(stored.items) ||
    typeof stored.scrapedDomains !== "object" ||
    !stored.scrapedDomains
  ) {
    return emptyShownLedger();
  }
  return stored;
}

// Local counters only. No URLs, titles, page text or model credentials.
export type Outcome =
  | "updated"
  | "contentFailed"
  | "cancelled"
  | "creative"
  | "simple"
  | "redesigned"
  | "openedCurrent"
  | "openedPrevious"
  | "openedEmpty";

export async function incrementOutcome(outcome: Outcome) {
  const counts = (await extensionStore.get<Partial<Record<Outcome, number>>>(KEYS.metrics)) ?? {};
  counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
}

// Separate keys let a single storage write promote a candidate together with
// its exposure ledger, without resetting retry timers or the generation clock.
export type Recovery = {
  budget?: ChatBudget;
  revision: string;
  attempts: number;
  expiresAt: number;
  nextRetryAt?: number;
  paused?: boolean;
  selection?: Selection;
  edition?: Edition;
};

export async function settingsRevision(s: Settings) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([s.baseUrl, s.model, s.apiKey, s.systemPrompt, s.blockedSites, s.creativeLayout]),
  );
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function loadEditions() {
  const data = await browser.storage.local.get([KEYS.candidate, KEYS.active, KEYS.previous]);
  return {
    candidate: data[KEYS.candidate] as Edition | undefined,
    active: data[KEYS.active] as Edition | undefined,
    previous: data[KEYS.previous] as Edition | undefined,
  };
}
