/**
 * Protocol between the new-tab page(s) and the service worker.
 *
 * The worker owns exactly one build at a time and is the single source of truth
 * for its state (see build-manager.ts). Tabs are thin, disposable views: they
 * connect on AGENT_PORT, receive a snapshot, then stream deltas.
 */
import type { RunPhase } from "@homepage/agent-core";
import type { TidyPageMsg, TidyStatus } from "./tidy-manager";

export const AGENT_PORT = "homepage-agent";

/** Live build state. The worker holds the canonical copy; tabs reduce into a mirror. */
export interface BuildState {
  running: boolean;
  phase: RunPhase | null;
  /** High-water index into BUILD_STEPS — only advances, so interleaved phases don't rewind the stepper. */
  stepIndex: number;
  detail: string;
  narration: string;
  logs: string[];
  error: string | null;
}

export const INITIAL_BUILD_STATE: BuildState = {
  running: false,
  phase: null,
  stepIndex: 0,
  detail: "",
  narration: "",
  logs: [],
  error: null,
};

/** How many recent log lines are kept (and shown). */
export const LOG_RETENTION = 40;

// page → worker
export type PageMsg =
  | { kind: "subscribe" } //                    → replies with a snapshot
  | { kind: "opened"; outcome: "openedCurrent" | "openedPrevious" | "openedEmpty" }
  | { kind: "confirm"; version: string; creative: boolean }
  | { kind: "startBuild"; redesign?: boolean } // no-op if one is already running
  | { kind: "cancel" }
  | TidyPageMsg;

// worker → page (broadcast to every connected tab)
export type BuildMsg =
  | { kind: "snapshot"; state: BuildState }
  | { kind: "phase"; phase: RunPhase; stepIndex: number; detail: string }
  | { kind: "text"; chunk: string } // narration delta
  | { kind: "log"; line: string }
  | { kind: "simpleReady" }
  | { kind: "done"; redesign: boolean } // candidate ready, not yet shown
  | { kind: "error"; message: string }
  // bookmark tidy
  | { kind: "tidyStatus"; status: TidyStatus }
  | { kind: "tidyLog"; line: string };

/** Repeated phases map to the same step; errors leave the stepper where it was. */
export const BUILD_STEPS: { label: string; phases: RunPhase[] }[] = [
  { label: "Preparing agent", phases: ["setup"] },
  { label: "Reading history & bookmarks", phases: ["history"] },
  { label: "Opening pages in your browser", phases: ["scraping"] },
  { label: "Analyzing pages", phases: ["analyzing"] },
  { label: "Writing your homepage", phases: ["writing", "done"] },
];

/** Which step a phase belongs to, or `undefined` if it shouldn't move the stepper. */
export function stepForPhase(phase: RunPhase): number | undefined {
  const i = BUILD_STEPS.findIndex((step) => step.phases.includes(phase));
  return i === -1 ? undefined : i;
}
