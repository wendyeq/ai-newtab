import {
  domainOfUrl,
  homepageChat,
  hasChatBudget,
  isSiteRootUrl,
  normalizeBlockList,
  normalizeUrl,
  RequestFailure,
  mergeShownHistory,
  pruneShownHistory,
  collectSources,
  curate,
  design,
  safeUrl,
  stories,
  type Edition,
  type RunPhase,
} from "@homepage/agent-core";
import { nextRetryAt, shouldAutoRebuild } from "./auto-rebuild";
import { browserBridge } from "./browser-bridge";
import {
  INITIAL_BUILD_STATE,
  LOG_RETENTION,
  stepForPhase,
  type BuildMsg,
  type BuildState,
  type PageMsg,
} from "./protocol";
import { armProxyProbe } from "./scraper";
import {
  FAILURE_NOTIFICATION_ID,
  KEYS,
  clearBuildFailure,
  extensionStore,
  loadHomepage,
  loadSettings,
  loadShownHistory,
  saveBuildFailure,
  loadEditions,
  settingsRevision,
  incrementOutcome,
  type Outcome,
  type Recovery,
} from "./storage";

type Port = Parameters<Parameters<typeof browser.runtime.onConnect.addListener>[0]>[0];

/**
 * While a turn is active, ping a cheap chrome API on this interval to reset the
 * ~30s MV3 idle-unload timer.
 */
const KEEPALIVE_INTERVAL_MS = 20_000;

/** Storage snapshots are throttled so narration deltas don't flood chrome.storage. */
const SNAPSHOT_THROTTLE_MS = 2_000;
/** A late-joining tab doesn't need the whole narration, just enough to look alive. */
const NARRATION_STORAGE_CAP = 2_000;

/**
 * Owns the single build. Runs the staged pipeline in the worker, holds live state,
 * enforces a single-flight lock, broadcasts progress to every connected tab,
 * and mirrors a throttled snapshot to storage.
 *
 * There is one instance per service worker — i.e. one per browser profile — so
 * single-flight is per-profile, which is the right grain.
 */
export class BuildManager {
  private state: BuildState = { ...INITIAL_BUILD_STATE };
  private readonly ports = new Set<Port>();
  private controller: AbortController | null = null;
  private running = false;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private lastSnapshotAt = 0;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- port lifecycle ------------------------------------------------------

  attach(port: Port) {
    this.ports.add(port);
    port.onMessage.addListener((raw: unknown) => this.onPageMessage(port, raw as PageMsg));
    port.onDisconnect.addListener(() => this.ports.delete(port));
  }

  private onPageMessage(port: Port, msg: PageMsg) {
    switch (msg.kind) {
      case "subscribe":
        this.send(port, { kind: "snapshot", state: this.state });
        break;
      case "startBuild":
        void this.startBuild(msg.redesign);
        break;
      case "opened":
        if (["openedCurrent", "openedPrevious", "openedEmpty"].includes(msg.outcome)) this.count(msg.outcome);
        break;
      case "confirm":
        this.publications = this.publications
          .then(() => this.confirm(msg.version, msg.creative))
          .catch(() => this.onLog("Could not publish edition"));
        break;
      case "cancel":
        this.cancel();
        break;
    }
  }

  private send(port: Port, msg: BuildMsg) {
    try {
      port.postMessage(msg);
    } catch {
      // Port went away between the has-check and the post; drop it.
      this.ports.delete(port);
    }
  }

  private broadcast(msg: BuildMsg) {
    for (const port of [...this.ports]) this.send(port, msg);
  }

  // ---- heartbeat -----------------------------------------------------------

  private ticking = false;
  private publications = Promise.resolve();

  private count(outcome: Outcome) {
    this.publications = this.publications
      .then(async () => {
        await extensionStore.set(KEYS.metrics, await incrementOutcome(outcome));
      })
      .catch(() => this.onLog("Local counters unavailable"));
  }

  private async confirm(version: string, creative: boolean) {
    const { candidate, active } = await loadEditions();
    if (!candidate || candidate.version !== version) return;
    const settings = await loadSettings();
    const blocked = normalizeBlockList(settings.blockedSites);
    if (!stories(candidate).every((s) => safeUrl(s.url, blocked))) return;
    const writes: Record<string, unknown> = {
      [KEYS.active]: creative ? candidate : { ...candidate, layout: undefined },
      [KEYS.candidate]: null,
    };
    if (active?.editionId !== candidate.editionId) {
      const now = new Date();
      writes[KEYS.metrics] = await incrementOutcome(creative ? "creative" : "simple");
      const items = stories(candidate).flatMap((s) => {
        const url = normalizeUrl(s.url);
        return url && !isSiteRootUrl(url)
          ? [{ url, domain: domainOfUrl(url)!, title: s.title, shownAt: now.toISOString() }]
          : [];
      });
      writes[KEYS.shownHistory] = mergeShownHistory(
        await loadShownHistory(),
        { items, scrapedDomains: candidate.scrapedDomains },
        now,
      );
      if (active) writes[KEYS.previous] = active;
    } else if (creative) {
      writes[KEYS.metrics] = await incrementOutcome("redesigned");
    }
    await browser.storage.local.set(writes);
  }

  private queueCandidate(edition: Edition) {
    const pending = this.publications.then(() => extensionStore.set(KEYS.candidate, edition));
    this.publications = pending.catch(() => {});
    return pending;
  }

  async tick() {
    if (this.running || this.ticking) return;
    this.ticking = true;
    try {
      const interrupted = await this.clearStaleRunningSnapshot();
      const [settings, legacy, { active, candidate }, lastAttempt, recovery] = await Promise.all([
        loadSettings(),
        loadHomepage(),
        loadEditions(),
        extensionStore.get<string>(KEYS.lastAutoBuildAttempt),
        extensionStore.get<Recovery>(KEYS.recovery),
      ]);
      const revision = await settingsRevision(settings);
      if (this.running) return;
      const now = Date.now();
      const timestamp = candidate?.generatedAt ?? active?.generatedAt ?? legacy?.timestamp;
      const enabled =
        settings.autoRebuild && !!timestamp && !!(settings.baseUrl && settings.apiKey && settings.model);
      let resume = recovery;
      if (resume && resume.revision !== revision) {
        await extensionStore.remove(KEYS.recovery);
        resume = undefined;
      }

      if (resume && resume.expiresAt <= now && resume.selection) {
        resume = { ...resume, selection: undefined };
        await extensionStore.set(KEYS.recovery, resume);
      }
      if (resume?.paused) return;
      if (interrupted && !resume?.nextRetryAt) {
        const retryAt =
          (enabled || (settings.autoRebuild && resume?.edition)) &&
          resume &&
          (!resume.budget || hasChatBudget(resume.budget))
            ? nextRetryAt(resume.attempts, !!resume.edition, now)
            : undefined;
        if (resume) {
          if (
            resume.edition &&
            active?.editionId !== resume.edition.editionId &&
            candidate?.editionId !== resume.edition.editionId
          ) {
            const draft = resume.edition;
            await this.queueCandidate(draft);
            this.count("updated");
            this.broadcast({ kind: "done", redesign: false });
          }
          await extensionStore.set(KEYS.recovery, { ...resume, nextRetryAt: retryAt });
        }
        if (!retryAt && !resume?.edition) this.count("contentFailed");
        await this.recordFailure("The build stopped before it finished.", {
          needsAttention: !retryAt,
          retryAt,
          stampAttempt: !resume?.edition,
          layout: !!resume?.edition,
        });
        return;
      }
      if (!enabled) return;
      if (resume?.nextRetryAt) {
        if (now >= resume.nextRetryAt) void this.startBuild(false, true);
        return;
      }
      if (
        shouldAutoRebuild({
          enabled,
          hasApiKey: true,
          isRunning: this.running,
          lastBuildTimestamp: timestamp,
          lastAutoAttemptTimestamp: lastAttempt,
          now: new Date(now),
        })
      ) {
        void this.startBuild();
      }
    } finally {
      this.ticking = false;
    }
  }

  async startBuild(redesign = false, automaticRetry = false) {
    if (this.running) return;
    this.running = true;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.state = { ...INITIAL_BUILD_STATE, running: true, phase: "setup" };
    this.broadcast({ kind: "snapshot", state: this.state });
    this.startKeepalive();
    let recovery: Recovery | undefined;
    let canRetry = false;
    try {
      const settings = await loadSettings();
      const { baseUrl, apiKey, model, systemPrompt } = settings;
      // Missing local settings are a preflight error, not a failed edition.
      if (!baseUrl.trim() || !apiKey?.trim() || !model.trim()) {
        await this.recordFailure(
          "Missing base URL, API key, or model. Complete your API settings and try again.",
          {
            configuration: true,
            stampAttempt: false,
          },
        );
        return;
      }
      const revision = await settingsRevision(settings);
      const { candidate, active } = await loadEditions();
      const old = await extensionStore.get<Recovery>(KEYS.recovery);
      canRetry = settings.autoRebuild && !!(active || candidate || (await loadHomepage()));
      const prior = old?.revision === revision && !old.paused ? old : undefined;
      const edition = redesign ? (candidate ?? active) : automaticRetry ? prior?.edition : undefined;
      if (automaticRetry && (!prior?.nextRetryAt || !canRetry)) throw new Error("aborted");
      if (redesign && !edition) throw new Error("No edition to redesign");
      const now = Date.now();
      const budget = (automaticRetry ? prior?.budget : undefined) ?? { calls: 0, elapsedMs: 0 };
      recovery = {
        budget,
        revision,
        edition,
        selection: !edition && prior && prior.expiresAt > now ? prior.selection : undefined,
        expiresAt: prior && prior.expiresAt > now ? prior.expiresAt : now + 3600000,
        attempts: automaticRetry ? prior!.attempts + 1 : 0,
      };
      if (!edition) await extensionStore.set(KEYS.lastAutoBuildAttempt, new Date().toISOString());
      await extensionStore.set(KEYS.recovery, recovery);
      await this.clearFailureNotice();
      await this.mirror(true);
      const blocked = normalizeBlockList(settings.blockedSites);
      const guard = async () => {
        if ((await settingsRevision(await loadSettings())) !== revision) throw new Error("aborted");
        signal.throwIfAborted();
      };
      let simplePublished = false;
      const chat = homepageChat({ baseUrl, apiKey, model }, signal, {
        budget,
        // The alarm already represents a retry. A subsequent, new phase
        // (e.g. design after successful curation) gets its own fast attempts.
        delayed: () => automaticRetry && Boolean(edition) === Boolean(recovery?.edition),
        beforeRequest: async () => {
          await guard();
          await extensionStore.set(KEYS.recovery, recovery);
        },
        onLog: (line) => this.onLog(this.state.phase + " " + line),
        onRetry: async () => {
          const draft = recovery?.edition;
          if (edition || !draft || simplePublished) return;
          await guard();
          await this.queueCandidate(draft);
          simplePublished = true;
          this.count("updated");
          this.broadcast({ kind: "simpleReady" });
        },
      });
      const ask: typeof chat = async (system, input) => {
        const reply = await chat(system, input);
        await guard();
        return reply;
      };
      if (!recovery.edition) {
        const shown = pruneShownHistory(await loadShownHistory());
        if (!recovery.selection) {
          armProxyProbe(baseUrl);
          recovery.selection = await collectSources(
            browserBridge,
            ask,
            shown,
            blocked,
            systemPrompt,
            (phase) => this.onPhase(phase),
            signal,
          );
          await guard();
          await extensionStore.set(KEYS.recovery, recovery);
        }
        this.onPhase("analyzing");
        const draft = await curate(ask, recovery.selection, systemPrompt, blocked, shown);
        await guard();
        recovery = { revision, budget, attempts: 0, edition: draft, expiresAt: Date.now() + 3600000 };
        await extensionStore.set(KEYS.recovery, recovery);
      }
      this.onPhase("writing");
      const draft = recovery.edition!;
      if (!stories(draft).every((s) => safeUrl(s.url, blocked))) throw new Error("aborted");
      const result: Edition = { ...draft, layout: undefined, version: crypto.randomUUID() };
      let failure: unknown;
      try {
        if (settings.creativeLayout) result.layout = await design(ask, draft, systemPrompt);
      } catch (error) {
        failure = error;
      }
      await guard();
      // Persist content before dropping its checkpoint, including on a first-run
      // design failure. A failed redesign must not displace a usable edition.
      if (result.layout || (!simplePublished && (!edition || (!active && !candidate)))) {
        await this.queueCandidate(result);
      }
      if (!edition && !simplePublished) this.count("updated");
      if (failure) {
        await this.handleFailure(failure, recovery, settings.autoRebuild, true);
      } else {
        await extensionStore.remove(KEYS.recovery);
      }
      this.state = { ...this.state, running: false, phase: "done" };
      this.broadcast({ kind: "done", redesign: !!edition && automaticRetry });
      await this.mirror(true);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.message === "aborted")) {
        this.count("cancelled");
        await extensionStore.remove(KEYS.recovery);
        this.state = { ...INITIAL_BUILD_STATE };
        this.broadcast({ kind: "snapshot", state: this.state });
        await this.mirror(true);
      } else if (recovery) {
        await this.handleFailure(error, recovery, canRetry, false);
      } else {
        await this.recordFailure("Could not prepare homepage storage.");
      }
    } finally {
      this.running = false;
      this.controller = null;
      this.stopKeepalive();
    }
  }

  private async handleFailure(error: unknown, recovery: Recovery, enabled: boolean, layout: boolean) {
    const failure = error instanceof RequestFailure ? error : undefined;
    const paused = failure?.kind === "configuration";
    const retryAt =
      failure?.kind === "temporary" && enabled && (!recovery.budget || hasChatBudget(recovery.budget))
        ? nextRetryAt(recovery.attempts, layout, Date.now(), failure.retryAt)
        : undefined;
    if (!layout && !retryAt) this.count("contentFailed");
    if (layout && !retryAt && !paused) await extensionStore.remove(KEYS.recovery);
    else await extensionStore.set(KEYS.recovery, { ...recovery, paused, nextRetryAt: retryAt });
    const message = error instanceof Error ? error.message : "Could not build homepage";
    if (!layout || paused || retryAt) {
      await this.recordFailure((layout ? "Layout unavailable. " : "") + message, {
        retryAt,
        retryNumber: recovery.attempts + 1,
        configuration: paused,
        needsAttention: !retryAt,
        stampAttempt: !layout,
        layout,
      });
    }
  }

  async cancel() {
    if (this.controller) {
      this.controller.abort();
      await extensionStore.remove(KEYS.recovery);
      return;
    }
    await extensionStore.remove(KEYS.recovery);
    await this.publishIdle();
  }

  // ---- callback fan-out ----------------------------------------------------

  private onPhase(phase: RunPhase, detail?: string) {
    const mapped = stepForPhase(phase);
    const stepIndex = mapped === undefined ? this.state.stepIndex : Math.max(this.state.stepIndex, mapped);
    this.state = { ...this.state, phase, stepIndex, detail: detail ?? "" };
    this.broadcast({ kind: "phase", phase, stepIndex, detail: detail ?? "" });
    const activity: Partial<Record<RunPhase, string>> = {
      history: "Selecting sources from history and saved links.",
      scraping: "Collecting articles from the selected sites.",
      analyzing: "Checking sources and editing this edition.",
      writing: "Designing a layout for the selected stories.",
    };
    const status = activity[phase];
    if (status) this.onLog(status);
    void this.mirror(false);
  }

  private onLog(line: string) {
    this.state = { ...this.state, logs: [...this.state.logs.slice(-LOG_RETENTION), line] };
    this.broadcast({ kind: "log", line });
    void this.mirror(false);
  }

  // A killed worker never reaches the build's catch, so storage can still say running.
  private async clearStaleRunningSnapshot(): Promise<boolean> {
    if (this.running || this.controller) return false;
    const snap = await extensionStore.get<BuildState>(KEYS.buildSnapshot);
    if (this.running || this.controller || !snap?.running) return false;
    await this.publishIdle();
    return true;
  }

  private async publishIdle() {
    if (this.running || this.controller) return;
    const idle: BuildState = { ...INITIAL_BUILD_STATE };
    this.state = idle;
    this.broadcast({ kind: "snapshot", state: idle });
    await extensionStore.set(KEYS.buildSnapshot, idle);
    if (this.running) await this.mirror(true);
  }

  // ---- storage mirror ------------------------------------------------------

  /**
   * Mirror a lightweight snapshot to storage so a tab that opens while the worker
   * is asleep paints last-known state instantly; the heartbeat then revives the
   * live run. Deltas go over the port; storage only gets a throttled snapshot.
   */
  private async mirror(force: boolean) {
    const now = Date.now();
    if (!force && now - this.lastSnapshotAt < SNAPSHOT_THROTTLE_MS) {
      this.snapshotTimer ??= setTimeout(() => {
        this.snapshotTimer = null;
        void this.mirror(true);
      }, SNAPSHOT_THROTTLE_MS);
      return;
    }

    this.lastSnapshotAt = now;
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }

    const trimmed: BuildState = {
      ...this.state,
      narration: this.state.narration.slice(-NARRATION_STORAGE_CAP),
      logs: this.state.logs.slice(-LOG_RETENTION),
    };
    await extensionStore.set(KEYS.buildSnapshot, trimmed);
  }

  // ---- worker keepalive ----------------------------------------------------

  private startKeepalive() {
    this.keepalive ??= setInterval(() => {
      // A cheap chrome API call resets the ~30s idle-unload timer while a turn is
      // in flight (the in-flight model fetch does most of the work; this covers
      // the gaps between requests).
      void browser.runtime.getPlatformInfo();
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepalive() {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  // ---- failure surfacing ---------------------------------------------------

  private async recordFailure(
    message: string,
    options?: {
      stampAttempt?: boolean;
      title?: string;
      needsAttention?: boolean;
      configuration?: boolean;
      retryAt?: number;
      retryNumber?: number;
      layout?: boolean;
    },
  ) {
    const needsAttention = options?.needsAttention !== false;
    if (options?.stampAttempt !== false) {
      await extensionStore.set(KEYS.lastAutoBuildAttempt, new Date().toISOString());
    }
    await saveBuildFailure({
      message,
      at: new Date().toISOString(),
      layout: options?.layout,
      retryNumber: options?.retryNumber,
      configuration: options?.configuration,
      retryAt: options?.retryAt,
      needsAttention,
    });
    if (options?.layout && this.running) {
      if (needsAttention) this.notifyFailure(message, "Homepage layout unavailable");
      return;
    }
    this.state = { ...this.state, running: false, phase: "error", error: message };
    this.broadcast({ kind: "error", message });
    await this.mirror(true);
    if (needsAttention) this.notifyFailure(message, options?.title ?? "Homepage build failed");
  }

  private async clearFailureNotice() {
    await clearBuildFailure();
    try {
      await browser.notifications.clear(FAILURE_NOTIFICATION_ID);
    } catch {
      // The notification API or this id may already be gone.
    }
  }

  private notifyFailure(message: string, title: string) {
    try {
      browser.notifications.create(FAILURE_NOTIFICATION_ID, {
        type: "basic",
        iconUrl: browser.runtime.getURL("/icon/128.png"),
        title,
        message: message.slice(0, 220),
        requireInteraction: true,
        priority: 2,
      });
    } catch {
      // notifications permission missing or API unavailable — the new tab still shows it.
    }
  }
}
