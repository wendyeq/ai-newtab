# Architecture

There is no server of ours. The extension talks to the OpenAI-compatible API at the base URL you set.

### Homepage pipeline

The service worker (`apps/extension/lib/build-manager.ts`) owns one build at a time.
Closing the tab does not cancel it. A normal creative build uses three separate
chat requests. The extension never runs model-generated JavaScript.

1. **Selection.** Send a filtered history digest and bookmark sample. Resolve
   selected indices locally, then open up to eight pages in a background window.
2. **Curation.** Extract titles, URLs and text locally. Send candidate IDs, domains,
   titles and excerpts. Bind each accepted ID to its original URL. Retain a local
   checkpoint for retries, replacing source material with the edition after curation.
3. **Design.** Send the edition text and preferences without the source table.
   Parse the response into allowed elements, classes, item slots and screened CSS.
   If the request or design fails, use the same articles in the local layout.

### Keeping the worker alive

An MV3 service worker is torn down after ~30s idle, and a build spends most of its
wall clock waiting on the model. Three things keep it alive or bring it back:

- **During a turn**, the in-flight completion request plus a 20s self-ping
  (`runtime.getPlatformInfo`) reset the idle timer.
- **A 1-minute alarm** checks for interrupted work and due builds. The normal
  interval is six hours. Temporary errors allow three content retries or one
  design retry at least 15 minutes apart. HTTP 401/403 pause automatic work
  until configuration changes. Cancellation clears the recovery record.

### Tabs are views

Each new tab connects on a port (`lib/protocol.ts`), receives a snapshot of the
build state, then streams phase/text/log deltas. Every open tab shows the same live
run. A throttled snapshot is also mirrored to storage so a tab opened while the
worker is asleep paints instantly.

The worker stores a candidate, not a new active edition. The new tab builds DOM
nodes in a script-disabled iframe with a static CSP. It checks link geometry,
hit targets and horizontal overflow, falling back to local layout when needed.
Only a visible tab confirms a candidate version. The worker serializes receipts,
ignores stale versions and writes the active edition and exposure ledger together.
A redesign retains the edition ID and does not refresh the exposure timestamps.

## Layout

```
packages/agent-core/      host-agnostic agent loop — imports no chrome.*, browser.*, or node:*
  edition.ts              source selection, curation, layout request and legacy link recovery
  homepage-chat.ts        streaming chat and bounded truncation recovery
  layout.ts               static layout parser
  orchestrator.ts         legacy TSX tool-loop API, not used by the extension
  schemas.ts              tool input schemas and defaults
  history-digest.ts       narrows raw history to fit a tool result
  site-filter.ts          blocklist, private-host, and address checks
  types.ts                BrowserBridge, RunPhase, digest and scrape types

apps/extension/           MV3 extension (WXT + React)
  entrypoints/
    background.ts         service worker: hosts BuildManager, alarm heartbeat
    scraper.content.ts    injected into scraped tabs: scroll, return HTML
    newtab/               the new-tab UI (thin client onto the worker)
  lib/
    build-manager.ts      single-flight build host, broadcast, keepalive
    browser-bridge.ts     BrowserBridge over chrome.history / chrome.tabs
    history.ts            getHistory: group and rank chrome.history by domain
    scraper.ts            getPageHtml: load URLs in a background window, sanitize HTML
    protocol.ts           page ↔ worker messages and the five UI build steps
    auto-rebuild.ts       when to rebuild on a schedule
    storage.ts            every chrome.storage key, settings, saved homepage

harness/                  Bun scripts: drive agent-core with a fixture/fetch bridge, test the extension
```

## Verification

| Command | Proves |
|---|---|
| `pnpm test` | The history digest, the blocklist, and the chat tool loop (local mock, no API calls) |
| `pnpm agent:run` | Full build against the configured API: selection, curation and design; writes `harness/out` |
| `pnpm agent:verify` | Static checks on edition JSON and links |
| `pnpm extension:test` | In headless Chrome: worker registers, new tab renders, layout fallback, exposure and failure recovery |

`pnpm agent:run` needs `AI_NEWTAB_BASE_URL`, `AI_NEWTAB_API_KEY`, and `AI_NEWTAB_MODEL`
in the environment and spends API credits. The
harness's bridge uses fixture history and a plain `fetch`, so it can't see
logged-in pages — that's the whole reason `getPageHtml` runs in your browser.

## Request limits

Homepage requests allow 90 seconds for the first body chunk, 60 seconds
between chunks and 300 seconds overall. Temporary failures normally retry
after 2 and 5 seconds. Broken streams restart immediately. A total timeout
allows one shorter response. A long Retry-After defers to the alarm.
One build and its scheduled retries share 12 model calls and 15 minutes of
active request time including short backoffs. The alarm wait does not count.

The source budget is 12,000 characters per page and 96,000 across candidate
records. Prompts and response tokens are separate. On a model context error,
curation can retry with fewer candidates and no excerpts. Streams are buffered
until complete. Only an explicit incompatibility switches to non-streaming.

## Bookmark tidy

A separate tool loop (`agent-core/tool-loop.ts`) powers a second agent that tidies
bookmarks a little each day (`agent-core/tidy.ts`, `lib/tidy-manager.ts`). Once
every 20 hours — and only while Chrome is open — it reads the bookmark tree,
hands the model the folder digest plus a small batch of bookmarks (oldest
first, tracked by a cursor in `tidyPass`), and stores the submitted plan in
`tidyPendingPlan`. Nothing moves without a click: the new-tab card shows the
plan, and Apply executes it over `chrome.bookmarks` while recording an undo
log (`tidyUndo`). A waiting plan blocks the next run, so the queue never gets
ahead of the user. Batch size (5–50, default 15) and the whole feature are in
Settings.

## Privacy

The editable blocked-sites list is enforced in agent-core's source filters, not
just the prompt: blocked domains are excluded from history digests and their
counts, and blocked or non-HTTP(S) page requests never reach the browser bridge.
Each scraped page's final URL is checked again before curation, so a redirect onto
a blocked host is dropped: the browser still loads it, but nothing it read is
sent. Loopback, private-IP and local-network hosts are always blocked, whatever
the list says. A name can still resolve to a private address (`fritz.box`, an
intranet name), so the scraper also records the address each page was served
from (`webRequest`, observe only) and the page is dropped before curation when it is
private. That address is only reported when the extension's own API requests
connect to a public address; behind a proxy at a private address, or when Chrome
reports no address, the name check is all there is. History digests still list
such a domain. Subresource loads are not intercepted.

The configured API receives your instructions, history digest, bookmark sample
and extracted article text. Local recovery stores selected titles, URLs and
excerpts for up to one hour, cleaned on the next idle heartbeat. Active and
previous editions remain in local storage.
There is no managed session and no uploaded file to delete afterwards. What that
provider retains is its own policy. Confirm that before distributing this.

The API key lives in `chrome.storage.local`, readable by anyone with access to the
browser profile. Fine for a tool you run yourself; **do not ship this to the Web Store**
without moving the key behind a proxy.
