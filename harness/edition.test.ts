import { expect, test } from "bun:test";
import {
  curate,
  design,
  emptyShownLedger,
  homepageChat,
  legacyEdition,
  pageSources,
  parseLayout,
  stories,
} from "@homepage/agent-core";
import { nextRetryAt } from "../apps/extension/lib/auto-rebuild";

test("article selection resolves URLs against the final origin and rejects blocked or private sources", () => {
  const page = {
    url: "https://news.test",
    finalUrl: "https://journal.test/weekly/",
    title: "Weekly",
    html:
      '<a href="item?q=1&amp;t=2">Read <b>this</b></a><a href="//blocked.test/story">Private</a>' +
      '<a href="javascript:void(0)">Go</a><p>' +
      "x".repeat(18000) +
      "</p>",
  };
  const articles = pageSources(page, ["blocked.test"]);
  expect(articles.map((s) => s.url)).toEqual([
    "https://journal.test/weekly/",
    "https://journal.test/weekly/item?q=1&t=2",
  ]);
  expect(articles[1].title).toBe("Read this");
  expect(articles[0].excerpt!.length).toBeLessThan(12000);
  expect(pageSources({ ...page, ip: "192.168.1.6" }, [])).toEqual([]);
});

test("legacy content is read as static links only", () => {
  const raw = {
    timestamp: "2026-01-01",
    code: 'throw Error(); <a href="https://news.test/one">One</a><a href="https://localhost/hidden">Two</a>',
  };
  expect(stories(legacyEdition(raw, [])!).map((s) => [s.title, s.url])).toEqual([
    ["One", "https://news.test/one"],
  ]);
});

test("layouts cannot replace URLs, duplicate slots, fetch resources or introduce active markup", () => {
  const wrap = (css: string, html = '<article data-item="a0"></article>') =>
    parseLayout("<style>" + css + "</style><main>" + html + "</main>", ["a0"]);
  expect(
    wrap("main{color:red}", '<article data-item="a0" onclick="alert(1)" href="/bad"></article>')?.panels[0]
      .children,
  ).toEqual([{ tag: "article", item: "a0", classes: "", children: [] }]);
  expect(
    wrap("main{display:grid}", '<article data-item="a0"></article><article data-item="a0"></article>'),
  ).toBeUndefined();
  for (const css of [
    "@import 'a';",
    "a{background:url(https://news.test)}",
    "a{opacity:0}",
    "a{background:image-set('x' 1x)}",
  ]) {
    expect(wrap(css)).toBeUndefined();
  }
  for (const tag of ["iframe", "img", "svg", "script", "base", "form", "meta"]) {
    expect(wrap("main{color:red}", '<article data-item="a0"></article><' + tag + ">")).toBeUndefined();
  }
});

test("a retired or unknown ID cannot fabricate a URL; design gets no URLs or page evidence", async () => {
  const selection = {
    sources: [{ title: "First", url: "https://news.test/story", excerpt: "Private context" }],
    scrapedDomains: {},
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: { content: string }[] };
      const input = JSON.parse(body.messages[1].content);
      const content = input.candidates
        ? JSON.stringify({
            title: "Morning",
            sections: [
              {
                title: "Reading",
                items: [
                  {
                    id: input.correction ? "a0" : "invented",
                    title: "Story",
                    url: "https://wrong.test",
                  },
                ],
              },
            ],
          })
        : body.messages[1].content.match(/https?:|Private context/)
          ? "leaked"
          : '<style>main{display:grid}</style><main><article data-item="a0"></article></main>';
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  try {
    const chat = homepageChat(
      { baseUrl: server.url.href, model: "test", apiKey: "dummy" },
      new AbortController().signal,
    );
    const edition = await curate(chat, selection, "", [], emptyShownLedger());
    expect(stories(edition)[0].url).toBe("https://news.test/story");
    expect((await design(chat, edition, "https://private.test"))?.css).toBe("main{display:grid}");
  } finally {
    server.stop(true);
  }
});

test("temporary retries are bounded per stage and honor longer server delays", () => {
  expect(nextRetryAt(0, false, 0)).toBe(900000);
  expect(nextRetryAt(2, false, 0, 1200000)).toBe(1200000);
  expect(nextRetryAt(3, false, 0)).toBeUndefined();
  expect(nextRetryAt(0, true, 1000)).toBe(901000);
  expect(nextRetryAt(1, true, 1000)).toBeUndefined();
});

test("homepage stream joins partial UTF-8 and SSE data; truncation restarts only the current turn", async () => {
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream: boolean };
      if (!body.stream) return new Response("", { status: 400 });
      count++;
      const event = (content: string, finish_reason: string | null) =>
        "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\r\n\r\n";
      const bytes = new TextEncoder().encode(
        event(count === 1 ? "discard" : "早", null) +
          event("报", count === 1 ? "length" : "stop") +
          "data: [DONE]\n\n",
      );
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  try {
    const chat = homepageChat(
      { baseUrl: server.url.href, model: "test", apiKey: "dummy" },
      new AbortController().signal,
    );
    expect(await chat("news", {})).toBe("早报");
    expect(count).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("fallback is limited to explicit stream incompatibility and partial events are never accepted", async () => {
  const modes: boolean[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream: boolean };
      modes.push(body.stream);
      if (modes.length === 1) return new Response("stream not supported", { status: 400 });
      if (body.stream)
        return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      return Response.json({ choices: [{ message: { content: "simple" } }] });
    },
  });
  try {
    const create = () =>
      homepageChat(
        { baseUrl: server.url.href, model: "test", apiKey: "dummy" },
        new AbortController().signal,
      );
    const chat = create();
    expect(await chat("news", {})).toBe("simple");
    expect(await chat("layout", {})).toBe("simple");
    await expect(create()("news", {})).rejects.toThrow("interrupted");
    expect(modes).toEqual([true, false, false, true, true, true]);
  } finally {
    server.stop(true);
  }
});

test("a disconnected stream is replaced, not concatenated, and diagnostics omit model text", async () => {
  let calls = 0;
  const logs: string[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      if (calls === 1)
        return new Response('data: {"choices":[{"delta":{"content":"sensitive"}}]}\n\n', {
          headers: { "Content-Type": "text/event-stream" },
        });
      return Response.json({ choices: [{ message: { content: "complete" } }] });
    },
  });
  try {
    const chat = homepageChat(
      { baseUrl: api.url.href, model: "test", apiKey: "dummy" },
      new AbortController().signal,
      { onLog: (line) => logs.push(line) },
    );
    expect(await chat("private instructions", {})).toBe("complete");
    expect(calls).toBe(2);
    expect(logs.join(" ")).toContain("incomplete SSE");
    expect(logs.join(" ")).not.toMatch(/sensitive|private instructions|dummy/);
  } finally {
    api.stop(true);
  }
});

test("first response and idle timeouts are distinct; cancellation stops the backoff", async () => {
  for (const idle of [false, true]) {
    let calls = 0;
    const controller = new AbortController();
    const logs: string[] = [];
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls++;
        return new Response(
          new ReadableStream({
            start(stream) {
              if (idle) stream.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      const chat = homepageChat(
        { baseUrl: api.url.href, model: "test", apiKey: "dummy" },
        controller.signal,
        {
          timeouts: { first: 100, idle: 50, total: 500 },
          onLog: (line) => logs.push(line),
          onRetry: async () => {
            setTimeout(() => controller.abort(), 10);
          },
        },
      );
      await expect(chat("news", {})).rejects.toThrow("aborted");
      expect(logs[0]).toContain(idle ? "Response idle timeout" : "First response timeout");
      expect(logs[1]).toContain("2000ms");
      expect(calls).toBe(1);
    } finally {
      api.stop(true);
    }
  }
});

test("total timeout retries once with a shorter prompt", async () => {
  const prompts: string[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const data = (await req.json()) as { messages: { content: string }[] };
      prompts.push(data.messages[0].content);
      return new Response(new ReadableStream({ start() {} }));
    },
  });
  try {
    const chat = homepageChat(
      { baseUrl: api.url.href, model: "test", apiKey: "dummy" },
      new AbortController().signal,
      { timeouts: { first: 500, idle: 500, total: 80 } },
    );
    await expect(chat("news", {})).rejects.toThrow("Total request timeout");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("shorter answer");
  } finally {
    api.stop(true);
  }
});

test("long Retry-After and exhausted shared budget prevent an extra request", async () => {
  let calls = 0;
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("", { status: 429, headers: { "Retry-After": "1800" } });
    },
  });
  try {
    const budget = { calls: 0, elapsedMs: 0 };
    const chat = homepageChat(
      { baseUrl: api.url.href, model: "test", apiKey: "dummy" },
      new AbortController().signal,
      { budget },
    );
    const start = Date.now();
    const error = await chat("news", {}).catch((e) => e);
    expect(error.retryAt).toBeGreaterThanOrEqual(start + 1800000);
    budget.calls = 12;
    await expect(chat("news", {})).rejects.toThrow("budget exhausted");
    budget.calls = 1;
    budget.elapsedMs = 900000;
    await expect(chat("news", {})).rejects.toThrow("budget exhausted");
    expect(calls).toBe(1);
  } finally {
    api.stop(true);
  }
});
