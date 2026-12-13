import { expect, test } from "bun:test";
import { INITIAL_BUILD_STATE, type BuildState } from "../../apps/extension/lib/protocol.ts";

const mem = new Map<string, unknown>();

const browserStub = {
  storage: {
    local: {
      async get(key: string | string[]) {
        if (typeof key === "string") return { [key]: mem.get(key) };
        const out: Record<string, unknown> = {};
        for (const item of key) out[item] = mem.get(item);
        return out;
      },
      async set(values: Record<string, unknown>) {
        for (const [key, value] of Object.entries(values)) mem.set(key, value);
      },
      async remove(key: string) {
        mem.delete(key);
      },
    },
  },
  runtime: {
    async getPlatformInfo() {
      return {};
    },
    getURL(path: string) {
      return path;
    },
  },
  notifications: { create() {} },
};

(globalThis as typeof globalThis & { browser: typeof browserStub }).browser = browserStub;

const { BuildManager } = await import("../../apps/extension/lib/build-manager.ts");

function stuck(): BuildState {
  return {
    ...INITIAL_BUILD_STATE,
    running: true,
    phase: "analyzing",
    stepIndex: 2,
    detail: "stuck",
  };
}

function fakePort() {
  const messages: Array<{ kind: string; state?: BuildState }> = [];
  return {
    messages,
    port: {
      onMessage: { addListener() {} },
      onDisconnect: { addListener() {} },
      postMessage(message: { kind: string; state?: BuildState }) {
        messages.push(message);
      },
    },
  };
}

test("a new worker clears a running snapshot when no build is active", async () => {
  mem.set("buildSnapshot", stuck());
  const manager = new BuildManager();
  const { messages, port } = fakePort();
  manager.attach(port as never);
  await manager.tick();
  const stored = mem.get("buildSnapshot") as BuildState;
  expect(stored.running).toBe(false);
  expect(stored.phase).toBe("error");
  expect(stored.error).toContain("stopped before it finished");
  expect(messages.some((message) => message.kind === "snapshot" && message.state?.running === false)).toBe(true);
});

test("cancel with no controller clears a running snapshot", async () => {
  mem.set("buildSnapshot", stuck());
  const manager = new BuildManager();
  const { messages, port } = fakePort();
  manager.attach(port as never);
  await manager.cancel();
  const stored = mem.get("buildSnapshot") as BuildState;
  expect(stored.running).toBe(false);
  expect(stored.phase).toBeNull();
  expect(messages.at(-1)).toEqual({ kind: "snapshot", state: INITIAL_BUILD_STATE });
});

test("tick leaves an idle snapshot alone", async () => {
  const idle = { ...INITIAL_BUILD_STATE, phase: "error" as const, error: "earlier" };
  mem.set("buildSnapshot", idle);
  const manager = new BuildManager();
  await manager.tick();
  expect(mem.get("buildSnapshot")).toEqual(idle);
});

const { settingsRevision, loadSettings } = await import("../../apps/extension/lib/storage.ts");

const draft = {
  editionId: "edition", version: "draft", generatedAt: new Date().toISOString(),
  title: "Today", scrapedDomains: {}, sections: [{ title: "Lead",
    items: [{ id: "a0", title: "One", summary: "", url: "https://example.org/one" }] }],
};

test("worker interruption during design retains the draft without declaring it shown", async () => {
  mem.clear();
  mem.set("buildSnapshot", stuck());
  mem.set("baseUrl", "https://example.org/api");
  mem.set("apiKey", "dummy");
  mem.set("model", "test");
  mem.set("homepageRecovery", {
    revision: await settingsRevision(await loadSettings()), attempts: 0, edition: draft,
    expiresAt: Date.now() + 3600000,
  });
  const manager = new BuildManager();
  await manager.tick();
  expect(mem.get("candidateEdition")).toEqual(draft);
  expect(mem.has("shownHistory")).toBe(false);
  expect(mem.has("activeEdition")).toBe(false);
  expect((mem.get("homepageRecovery") as any).nextRetryAt).toBeGreaterThan(Date.now());
  await manager.cancel();
  expect(mem.has("homepageRecovery")).toBe(false);
});

test("two tabs cannot republish old versions or refresh exposure on redesign", async () => {
  mem.clear();
  mem.set("candidateEdition", draft);
  const manager = new BuildManager();
  const connect = () => {
    const { port } = fakePort();
    let send!: (msg: object) => void;
    manager.attach({ ...port, onMessage: { addListener(fn: typeof send) { send = fn; } } } as never);
    return (version: string) => send({ kind: "confirm", version, creative: false });
  };
  const one = connect(), two = connect();
  one("stale");
  await Bun.sleep(5);
  expect(mem.has("activeEdition")).toBe(false);
  two("draft");
  one("draft");
  await Bun.sleep(5);
  const exposure = mem.get("shownHistory") as any;
  expect(exposure.items.map((s: {url:string}) => s.url)).toEqual(["https://example.org/one"]);
  mem.set("candidateEdition", { ...draft, version: "redesign" });
  two("draft");
  one("redesign");
  await Bun.sleep(5);
  expect((mem.get("activeEdition") as any).version).toBe("redesign");
  expect(mem.get("shownHistory")).toEqual(exposure);
  expect(mem.has("previousEdition")).toBe(false);
});

test("alarm after a restart spends only the remaining design retry and preserves the active page", async () => {
  mem.clear();
  let requests = 0;
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return new Response("", { status: 503 });
  } });
  try {
    mem.set("baseUrl", api.url.href);
    mem.set("apiKey", "dummy");
    mem.set("model", "test");
    mem.set("activeEdition", draft);
    mem.set("homepageRecovery", {
      revision: await settingsRevision(await loadSettings()), attempts: 0, edition: draft,
      nextRetryAt: Date.now() - 100, expiresAt: Date.now() + 3600000,
    });
    const manager = new BuildManager();
    const { port, messages } = fakePort();
    manager.attach(port as never);
    await Promise.all([manager.tick(), manager.tick()]);
    for (let i = 0; i < 100 && !messages.some(m => m.kind === "done"); i++) await Bun.sleep(10);
    expect(messages.at(-1)?.kind).toBe("done");
    await new BuildManager().tick();
    expect(requests).toBe(1);
    expect(mem.has("homepageRecovery")).toBe(false);
    expect(mem.get("activeEdition")).toEqual(draft);
    expect(mem.has("shownHistory")).toBe(false);
  } finally { api.stop(true); }
});

test("expired or invalidated checkpoints cannot send stored browsing data", async () => {
  mem.clear();
  mem.set("autoRebuild", false);
  const recovery = { revision: await settingsRevision(await loadSettings()), attempts: 1,
    selection: { sources: [{ title: "Old", url: "https://example.org/story" }] } };
  mem.set("homepageRecovery", { ...recovery, expiresAt: Date.now() - 1 });
  await new BuildManager().tick();
  expect((mem.get("homepageRecovery") as any).selection).toBeUndefined();
  mem.set("homepageRecovery", { ...recovery, expiresAt: Date.now() + 60000 });
  mem.set("blockedSites", ["example.org"]);
  await new BuildManager().tick();
  expect(mem.has("homepageRecovery")).toBe(false);
});
