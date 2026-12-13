import { useCallback, useEffect, useState } from "react";
import { DEFAULT_BLOCKED_SITES, normalizeBlockList, legacyEdition, safeUrl, stories, type Edition } from "@homepage/agent-core";
import { BUILD_STEPS } from "@/lib/protocol";
import {
  FAILURE_NOTIFICATION_ID,
  KEYS,
  clearBuildFailure,
  loadBuildFailure,
  loadHomepage, loadEditions,
  loadSettings,
  saveSetting,
  type BuildFailure,
} from "@/lib/storage";
import { ApiKeySetup } from "./components/ApiKeySetup";
import { BuildFailureBanner } from "./components/BuildFailureBanner";
import { BuildProgress } from "./components/BuildProgress";
import { HomepagePreview } from "./components/HomepagePreview";
import { SettingsModal } from "./components/SettingsModal";
import { TidyCard } from "./components/TidyCard";
import { btn } from "./components/ui";
import { useHomepageBuild } from "./useHomepageBuild";

export default function App() {
  const [loading, setLoading] = useState(true);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [blockedSites, setBlockedSites] = useState<string[]>(DEFAULT_BLOCKED_SITES);
  const [model, setModel] = useState("");
  const [creativeLayout, setCreativeLayout] = useState(true);
  const [autoRebuild, setAutoRebuild] = useState(true);
  const [dailyTidy, setDailyTidy] = useState(true);
  const [tidyBatchSize, setTidyBatchSize] = useState(15);
  const [edition, setEdition] = useState<Edition>();
  const [fallback, setFallback] = useState<Edition>();
  const [showSettings, setShowSettings] = useState(false);
  /** Expand the full progress view over an existing homepage. */
  const [viewProgress, setViewProgress] = useState(false);
  /** Failure kept in storage, so it is still here after the worker restarts. */
  const [failure, setFailure] = useState<BuildFailure | null>(null);

  const refresh = useCallback(async (redesign = false) => {
    if (redesign) return;
    const [{ active, previous, candidate }, legacy, settings] = await Promise.all([
      loadEditions(), loadHomepage(), loadSettings(),
    ]);
    const blocked = normalizeBlockList(settings.blockedSites);
    const eligible = [candidate, active, previous].filter((e): e is Edition =>
      !!e && stories(e).length > 0 && stories(e).every(s => safeUrl(s.url, blocked)));
    const saved = legacy && legacyEdition(legacy, blocked);
    // Background redesign never interrupts a reader already on the simple edition.
    setCreativeLayout(settings.creativeLayout);
    setEdition(eligible[0] ?? saved);
    setFallback(eligible[1] ?? saved);
  }, []);

  const { state, build, cancel, tidy, tidySend, confirm, opened } = useHomepageBuild(refresh);

  useEffect(() => {
    if (!loading && !edition && !state.running) opened("openedEmpty");
  }, [loading, edition, state.running, opened]);

  // Once a build finishes, drop back to the homepage view.
  useEffect(() => {
    if (!state.running) setViewProgress(false);
  }, [state.running]);

  // Scheduled rebuilds are driven by the worker's alarm, not by opening a tab;
  // useHomepageBuild surfaces any build already in flight.
  useEffect(() => {
    (async () => {
      try {
        const [settings] = await Promise.all([loadSettings(), refresh()]);
        setBaseUrl(settings.baseUrl);
        setApiKey(settings.apiKey);
        setSystemPrompt(settings.systemPrompt);
        setBlockedSites(settings.blockedSites);
        setModel(settings.model);
        setAutoRebuild(settings.autoRebuild);
        setDailyTidy(settings.dailyTidy);
        setTidyBatchSize(settings.tidyBatchSize);

      } finally {
        setLoading(false);
      }
    })();
  }, [refresh]);

  const saveKey = useCallback(async (settings: { baseUrl: string; apiKey: string; model: string }) => {
    await Promise.all([
      saveSetting("baseUrl", settings.baseUrl),
      saveSetting("apiKey", settings.apiKey),
      saveSetting("model", settings.model),
    ]);
    setBaseUrl(settings.baseUrl);
    setApiKey(settings.apiKey);
    setModel(settings.model);
  }, []);

  const savePrompt = useCallback(
    async (next: { prompt: string; blockedSites: string[]; baseUrl: string; model: string; apiKey: string }) => {
      const writes = [
        saveSetting("systemPrompt", next.prompt),
        saveSetting("blockedSites", next.blockedSites),
        saveSetting("baseUrl", next.baseUrl),
        saveSetting("model", next.model),
      ];
      if (next.apiKey) writes.push(saveSetting("apiKey", next.apiKey));
      await Promise.all(writes);
      setBaseUrl(next.baseUrl);
      setModel(next.model);
      if (next.apiKey) setApiKey(next.apiKey);
      setBlockedSites(next.blockedSites);
      setSystemPrompt(next.prompt);
      setShowSettings(false);
      await refresh();
      build();
    },
    [build, refresh],
  );

  const toggleAutoRebuild = useCallback(async (next: boolean) => {
    setAutoRebuild(next);
    await saveSetting("autoRebuild", next);
  }, []);

  const toggleDailyTidy = useCallback(async (next: boolean) => {
    setDailyTidy(next);
    await saveSetting("dailyTidy", next);
  }, []);

  const changeTidyBatchSize = useCallback(async (next: number) => {
    setTidyBatchSize(next);
    await saveSetting("tidyBatchSize", next);
  }, []);

  useEffect(() => {
    let gone = false;
    void loadBuildFailure().then((found) => {
      if (!gone) setFailure(found ?? null);
    });
    const onChange = (changes: { [key: string]: { newValue?: unknown } }, area: string) => {
      if (area !== "local") return;
      if (KEYS.creativeLayout in changes) setCreativeLayout(changes[KEYS.creativeLayout].newValue !== false);
      if (KEYS.blockedSites in changes) void refresh();
      if (!(KEYS.lastBuildFailure in changes)) return;
      setFailure((changes[KEYS.lastBuildFailure]?.newValue as BuildFailure | undefined) ?? null);
    };
    browser.storage.onChanged.addListener(onChange);
    return () => {
      gone = true;
      browser.storage.onChanged.removeListener(onChange);
    };
  }, [refresh]);

  const dismissFailure = useCallback(() => {
    setFailure(null);
    void clearBuildFailure();
    void browser.notifications.clear(FAILURE_NOTIFICATION_ID).catch(() => undefined);
  }, []);

  const failureBanner =
    failure && !state.running ? (
      <BuildFailureBanner failure={failure} onRetry={() => failure.configuration ? setShowSettings(true) : build(failure.layout)} onDismiss={dismissFailure} />
    ) : null;

  if (loading) return <div style={{ padding: 20, textAlign: "center" }}>Loading…</div>;
  if (!baseUrl.trim() || !apiKey?.trim() || !model.trim()) return <ApiKeySetup onSave={saveKey} />;

  // With no homepage to fall back to, a running build takes over the tab.
  if (state.running && (!edition || viewProgress)) {
    return (
      <BuildProgress
        state={state}
        onCancel={cancel}
        onBack={edition ? () => setViewProgress(false) : undefined}
      />
    );
  }

  const settingsModal = showSettings && (
        <SettingsModal
          initialPrompt={systemPrompt}
          blockedSites={blockedSites}
          baseUrl={baseUrl}
          model={model}
          creativeLayout={creativeLayout}
          onToggleCreativeLayout={async value => {
            await saveSetting("creativeLayout", value);
            setCreativeLayout(value);
          }}
          autoRebuild={autoRebuild}
          onToggleAutoRebuild={toggleAutoRebuild}
          dailyTidy={dailyTidy}
          tidyBatchSize={tidyBatchSize}
          onToggleDailyTidy={toggleDailyTidy}
          onTidyBatchSize={changeTidyBatchSize}
          onClose={() => setShowSettings(false)}
          onSave={savePrompt}
        />
  );

  if (!edition) {
    return (
      <div style={{ maxWidth: 560, margin: "14vh auto", padding: 24, fontFamily: "system-ui" }}>
        <h1 style={{ fontSize: 26 }}>Build your homepage</h1>
        <p style={{ color: "#555", lineHeight: 1.6 }}>
          The agent uses your browsing history and bookmarks to select stories and design a personal edition.
        </p>
        {settingsModal}
        {failureBanner}
        <div style={{ display: "flex", gap: 12, marginTop: 16 }}>
          <button style={btn} onClick={() => build()}>
            Build today’s homepage
          </button>
        </div>
        <TidyCard tidy={tidy} send={tidySend} />
      </div>
    );
  }

  return (
    <div style={{ height: "100vh", width: "100vw" }}>
      {failureBanner}
      <div className={state.running ? "dock busy" : "dock"}>
        {state.running ? (
          // A build is running in the background (from here, another tab, or the
          // scheduled rebuild). Let the user watch it without losing this page.
          <button className="dock-btn" onClick={() => setViewProgress(true)} title="View build progress">
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: "#0a7",
                animation: "hb-pulse 1.2s ease-in-out infinite",
              }}
            />
            Building… {Math.min(state.stepIndex + 1, BUILD_STEPS.length)}/{BUILD_STEPS.length}
          </button>
        ) : (
          <button className="dock-btn" onClick={() => build()} title="Rebuild now" aria-label="Rebuild now">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 4v5h-5" />
            </svg>
          </button>
        )}
        <button
          className="dock-btn"
          onClick={() => setShowSettings(true)}
          title="Customize homepage"
          aria-label="Customize homepage"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>

      <HomepagePreview opened={opened} allowCreative={creativeLayout} edition={edition} fallback={fallback} confirm={confirm} redesign={() => build(true)} />

      <TidyCard tidy={tidy} send={tidySend} />

      {settingsModal}
    </div>
  );
}
