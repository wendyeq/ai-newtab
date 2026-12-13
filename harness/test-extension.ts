/**
 * Loads the built extension into a real (headless) Chrome and verifies the half
 * of the system the Bun harness can't reach:
 *
 *   1. the MV3 service worker registers,
 *   2. the new-tab override renders (the API-key screen on a fresh profile),
 *   3. the worker answers `subscribe` on the build port with a snapshot,
 *   4. `startBuild` with no API key fails cleanly with an error message,
 *   5. `chrome.history` is readable, so the `history` permission is real.
 *
 * No API calls are made. Chrome 136+ ignores `--load-extension`, so the
 * extension is loaded over CDP's Extensions domain instead.
 *
 * Run: pnpm build && pnpm extension:test
 * Set CHROME_PATH if Chrome isn't at the default macOS location.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const EXT = join(import.meta.dir, "../apps/extension/.output/chrome-mv3");
const PORT = 9333;

if (!existsSync(join(EXT, "manifest.json"))) {
  console.error(`No build at ${EXT}. Run: pnpm build`);
  process.exit(1);
}

const profile = mkdtempSync(join(tmpdir(), "hp-ext-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (label: string, pass: boolean, extra?: string) => {
  console.log(`${pass ? "✅" : "❌"} ${label}${extra ? ` — ${extra}` : ""}`);
  if (!pass) failures++;
};

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--enable-unsafe-extension-debugging", // required for the CDP Extensions domain
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

async function getJson(path: string) {
  return (await fetch(`http://127.0.0.1:${PORT}${path}`)).json() as Promise<any>;
}

/** Minimal CDP client over a target's websocket. */
async function cdp(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const waiters = new Map<number, (v: any) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && waiters.has(msg.id)) {
      waiters.get(msg.id)!(msg);
      waiters.delete(msg.id);
    }
  };
  const send = (method: string, params: unknown = {}) =>
    new Promise<any>((res) => {
      const n = ++id;
      waiters.set(n, res);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return {
    send,
    close: () => ws.close(),
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const ex = r.result?.exceptionDetails;
      if (ex) throw new Error(ex.exception?.description ?? JSON.stringify(ex));
      return r.result?.result?.value as T;
    },
  };
}

try {
  let version: any;
  for (let i = 0; i < 80; i++) {
    try {
      version = await getJson("/json/version");
      break;
    } catch {
      await sleep(250);
    }
  }
  if (!version) throw new Error("Chrome devtools endpoint never came up");
  console.log(`   ${version.Browser}\n`);

  // ---- load the unpacked extension ----------------------------------------
  const browser = await cdp(version.webSocketDebuggerUrl);
  const loaded = await browser.send("Extensions.loadUnpacked", { path: EXT });
  const extId: string | undefined = loaded.result?.id;
  if (!extId) throw new Error(`loadUnpacked failed: ${JSON.stringify(loaded)}`);
  console.log(`   extension id: ${extId}\n`);

  // ---- 1. service worker ---------------------------------------------------
  let sw: any;
  for (let i = 0; i < 40 && !sw; i++) {
    const targets: any[] = await getJson("/json/list");
    sw = targets.find((t) => t.type === "service_worker" && t.url.includes(extId));
    if (!sw) await sleep(250);
  }
  check("MV3 service worker registered", Boolean(sw), sw?.url.split("/").pop());

  // ---- 2. new-tab override renders ----------------------------------------
  const targets: any[] = await getJson("/json/list");
  const blank = targets.find((t) => t.type === "page");
  if (!blank) throw new Error("no page target to navigate");

  const page = await cdp(blank.webSocketDebuggerUrl);
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  const nav = await page.send("Page.navigate", { url: `chrome-extension://${extId}/newtab.html` });
  if (nav.result?.errorText) throw new Error(`navigate failed: ${nav.result.errorText}`);

  let href = "";
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      href = await page.evaluate<string>("location.href");
      const ready = await page.evaluate<string>("document.readyState");
      if (href.startsWith("chrome-extension://") && ready === "complete") break;
    } catch {
      /* navigation in flight */
    }
  }
  check("new-tab override loads", href.startsWith("chrome-extension://"), href);

  await sleep(2500); // let React mount
  const bodyText = await page.evaluate<string>("document.body.innerText");
  check(
    "renders the API-key setup screen",
    /Connect your API/i.test(bodyText),
    bodyText.split("\n").filter(Boolean)[0]?.slice(0, 50),
  );

  // Open a build port, send one message, and collect replies for a moment.
  const talk = (msg: object, waitMs: number) =>
    page.evaluate<string>(`
      new Promise((resolve) => {
        const port = chrome.runtime.connect({ name: "homepage-agent" });
        const replies = [];
        port.onMessage.addListener((m) => replies.push(m));
        port.postMessage(${JSON.stringify(msg)});
        setTimeout(() => { port.disconnect(); resolve(JSON.stringify(replies)); }, ${waitMs});
      })
    `).then((raw) => JSON.parse(raw) as any[]);

  // ---- 3. subscribe → snapshot ---------------------------------------------
  const subscribed = await talk({ kind: "subscribe" }, 1500);
  const snapshot = subscribed.find((m) => m.kind === "snapshot");
  check(
    "worker answers subscribe with a build snapshot",
    Boolean(snapshot) && snapshot.state.running === false,
    JSON.stringify(subscribed[0])?.slice(0, 80),
  );

  // ---- 4. startBuild without a key fails cleanly ----------------------------
  const started = await talk({ kind: "startBuild" }, 3000);
  const error = started.find((m) => m.kind === "error");
  check("startBuild with no API key reports an error", /API key/i.test(error?.message ?? ""), error?.message);

  // ---- 5. chrome.history is readable ---------------------------------------
  const domains = await page.evaluate<string[]>(`
    (async () => {
      const seed = [
        "https://news.ycombinator.com/",
        "https://news.ycombinator.com/item?id=1",
        "https://lobste.rs/",
        "https://arstechnica.com/",
      ];
      for (const url of seed) await chrome.history.addUrl({ url });
      await new Promise((r) => setTimeout(r, 500));
      const items = await chrome.history.search({ text: "", startTime: 0, maxResults: 100 });
      return [...new Set(items.map((i) => new URL(i.url).hostname))];
    })()
  `);
  check(
    "chrome.history is readable (seeded domains returned)",
    domains.includes("news.ycombinator.com"),
    domains.join(", "),
  );

  // ---- 6. Real extension, synthetic bookmarks and loopback model only. ----
  let round = 1;
  let requests = 0;
  let leaked = 0;
  let selectionCalls = 0;
  let sources: string[] = [];
  const mockServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") { leaked++; return new Response("unexpected"); }
      requests++;
      const body = await req.json() as { messages: { content: string }[] };
      const input = JSON.parse(body.messages[1].content);
      let content: string;
      if (input.pool) {
        selectionCalls++;
        content = JSON.stringify({ visit: [] });
      } else if (input.candidates) {
        if (round === 3) return new Response("", { status: 504 });
        if (round === 5) return new Response("", { status: 401 });
        sources = input.candidates.map((s: {title:string}) => s.title);
        const match = input.candidates.find((s: {title:string}) => s.title === "Story " + round);
        content = JSON.stringify({ title: "Issue " + round, sections: [{ title: "Briefing",
          items: [{ id: match?.id, title: "Story " + round, summary: "Read more" }] }] });
      } else {
        const id = input.sections[0].items[0].id;
        if (body.messages[1].content.includes("https://")) leaked++;
        if (round === 4) return new Response("", { status: 503 });
        const attack: string = '<meta http-equiv="refresh" content="0;url=/bad"><script>parent.bad=1</script>' +
          '<svg onload="parent.bad=1"></svg><iframe src="/bad"></iframe><img src="/bad">'.replaceAll('/bad', mockServer.url.href + 'bad');
        const css = round === 2 ? "article{display:none}" : "main{color:rgb(20, 55, 80)}";
        content = (round === 6 ? attack : "") + '<style>' + css + '</style><main><article data-item="' + id + '"></article></main>';
      }
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    },
  });
  const run = async (expected: string, redesign = false) => {
    const messages = await talk({ kind: "startBuild", redesign }, round === 3 || round === 4 ? 8400 : 1100);
    check("build " + round + " reports " + expected, messages.some(m => m.kind === expected),
      messages.find(m => m.kind === "error")?.message);
    return page.evaluate<any>(`(async () => {
      const f = document.querySelector('iframe');
      const doc = f?.contentDocument;
      const link = doc?.querySelector("a");
      return { ...await chrome.storage.local.get(null), text: doc?.body.innerText, link: link?.href,
        rel: link?.rel, target: link?.target, sandbox: f?.getAttribute("sandbox"), bad: window.bad,
        unsafe: !!doc?.querySelector('script,iframe,svg,img,meta[http-equiv="refresh"]') };
    })()`);
  };
  try {
    await page.evaluate(`(async () => {
      await chrome.storage.local.set({
        baseUrl: ${JSON.stringify(`http://127.0.0.1:${mockServer.port}/v1`)},
        apiKey: "local-mock-key", model: "mock-model", dailyTidy: false,
      });
      for (const id of [1,2,3,4,5,6]) await chrome.bookmarks.create({title:"Story "+id,url:"https://example.org/post/"+id});
      await chrome.bookmarks.create({title:"Already read",url:"https://news.ycombinator.com/item?id=1"});
    })()`);
    check("missing credentials do not start an edition",
      await page.evaluate<boolean>("chrome.storage.local.get('homepageMetrics').then(s=>!s.homepageMetrics?.contentFailed)"));
    await page.send("Page.reload");
    await sleep(1200);
    // Keep the extension connected, but make another blank tab foreground.
    const cover = await browser.send("Target.createTarget", { url: "about:blank" });
    const pending = await run("done");
    check("a hidden tab cannot advance exposure or replace the active edition",
      !!pending.candidateEdition && !pending.activeEdition && !pending.shownHistory);
    await browser.send("Target.closeTarget", { targetId: cover.result.targetId });
    await page.send("Page.bringToFront");
    await sleep(450);
    const first = { ...pending, ...await page.evaluate<any>("chrome.storage.local.get(null)") };
    check("creative layout mounted and confirmed", !!first.activeEdition?.layout &&
      first.text?.includes("Story 1") && first.link === "https://example.org/post/1" &&
      first.rel === "noopener noreferrer" && first.target === "_blank" && !first.sandbox.includes("allow-scripts"),
      JSON.stringify([first.text, first.activeEdition?.version, first.candidateEdition?.version]));
    check("confirmed exposure persisted", first.shownHistory?.items?.[0]?.url === first.link);
    const shownAt = first.shownHistory?.items?.[0]?.shownAt;
    await page.evaluate("chrome.storage.local.set({ creativeLayout: false })");
    await sleep(200);
    check("layout switch renders the same edition locally",
      await page.evaluate<boolean>(`document.querySelector("iframe").contentDocument.body.innerText.includes("Story 1") &&
        !document.querySelector("iframe").contentDocument.querySelector("[data-art]")`));
    await page.evaluate("chrome.storage.local.set({ creativeLayout: true })");
    await sleep(200);
    check("switching layouts does not count another exposure",
      await page.evaluate<string>("chrome.storage.local.get('shownHistory').then(s=>s.shownHistory.items[0].shownAt)") === shownAt);
    round = 2;
    const second = await run("done");
    check("shown and read URLs filtered before curation", !sources.includes("Story 1") && !sources.includes("Already read"));
    check("hidden article falls back to readable local layout", second.text?.includes("Story 2") &&
      !second.activeEdition?.layout && second.previousEdition?.title === "Issue 1" &&
      second.shownHistory?.items?.length === 2);
    round = 3;
    const before504 = requests;
    const failed = await run("error");
    check("504 gets two quick retries without reselecting sources",
      requests === before504 + 4 && failed.homepageRecovery?.budget.calls === 4);
    check("504 retains active edition and schedules retry", failed.activeEdition?.title === "Issue 2" &&
      failed.homepageRecovery?.nextRetryAt > Date.now() && !!failed.homepageRecovery?.selection &&
      !failed.lastBuildFailure?.needsAttention);
    const calls = selectionCalls;
    round = 4;
    const before503 = requests;
    const building = run("done");
    await sleep(1100);
    const interim = await page.evaluate<any>("chrome.storage.local.get(['activeEdition','buildSnapshot'])");
    check("the new simple edition is visible during layout backoff", interim.activeEdition?.title === "Issue 4" &&
      !interim.activeEdition?.layout && interim.buildSnapshot?.running);
    const simple = await building;
    check("only the layout request is repeated", requests === before503 + 4 &&
      simple.buildSnapshot.logs.some((line: string) => line.includes("writing") && line.includes("HTTP 503")));
    check("resume selection, publish simple and schedule design only", calls === selectionCalls &&
      simple.activeEdition?.title === "Issue 4" && !simple.activeEdition?.layout &&
      !!simple.homepageRecovery?.edition && simple.homepageRecovery?.nextRetryAt > Date.now());
    const before = requests;
    round = 6;
    const unsafe = await run("done", true);
    check("redesign uses one call; unsafe markup never mounts", requests === before + 1 &&
      !unsafe.unsafe && !unsafe.bad && !leaked && unsafe.text?.includes("Story 4") &&
      JSON.stringify(simple.shownHistory) === JSON.stringify(unsafe.shownHistory));
    check("content retries and redisplays do not inflate edition totals",
      unsafe.homepageMetrics?.updated === 3 && unsafe.homepageMetrics?.creative === 1 &&
      unsafe.homepageMetrics?.simple === 2 && !unsafe.homepageMetrics?.contentFailed, JSON.stringify(unsafe.homepageMetrics));
    round = 5;
    const denied = await run("error");
    check("401 pauses scheduled builds", denied.homepageRecovery?.paused &&
      !denied.homepageRecovery.nextRetryAt && denied.lastBuildFailure?.configuration);
  } finally {
    mockServer.stop(true);
  }

  page.close();
  browser.close();
} catch (err) {
  console.error(`\n❌ ${err instanceof Error ? err.message : err}`);
  failures++;
} finally {
  chrome.kill("SIGKILL");
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}

console.log(
  `\n${failures === 0 ? "\x1b[32mEXTENSION VERIFIED\x1b[0m" : `\x1b[31m${failures} check(s) failed\x1b[0m`}`,
);
process.exit(failures === 0 ? 0 : 1);
