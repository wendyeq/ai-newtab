# AI Homepage

**A new tab that reads the internet for you.**

AI Homepage replaces Chrome's new-tab page with one that's written for you. An
agent looks at what you've actually been browsing, opens the pages you follow
(signed in as you), and writes a fresh homepage from what it finds there. It
can refresh in the background while Chrome is open.

![An example homepage in a morning-newspaper style](docs/preview.png)
<sub>Illustration. Your homepage is built from your own browsing, so its stories will be different.</sub>

A morning newspaper is just one look. You can suggest a quiet one-column digest, a dense dashboard or a zine. The model works within the extension’s layout and safety limits.

> **Privacy, up front.** To build your homepage, the extension sends a summary of
> your browsing history (top domains, visit counts, a few page titles), a bookmark sample,
> your instructions, and selected titles and text from up to 8 pages to the OpenAI-compatible API at the base URL
> you enter, using your own API key.
> Those pages are loaded in your signed-in browser, so they can include private
> content. Your API key stays in the extension's local storage and is sent only
> to that base URL. More detail in
> [ARCHITECTURE.md](./ARCHITECTURE.md#privacy).

---

## Install

You need Chrome (or another Chromium browser), [Node.js](https://nodejs.org) 20+,
and an API key for an OpenAI-compatible chat completions endpoint.

```bash
git clone https://github.com/ThariqS/ai-newtab.git
cd ai-newtab
npx pnpm@10.11.1 install
npx pnpm@10.11.1 build
```

(If you already have [pnpm](https://pnpm.io), plain `pnpm install && pnpm build` works too.)

Then load it into Chrome:

1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose `apps/extension/.output/chrome-mv3`.

If Chrome asks whether to keep the changed new-tab page, choose **Keep it**.

## Your first homepage

1. Open a new tab and enter the base URL, API key, and model name.
2. Click **Build today's homepage**.
3. Watch it work. The progress view walks through each step: preparing the
   agent, reading your history, opening pages in your browser, analyzing them,
   and writing your homepage.

The first build can take a few minutes. You can close the tab while it runs, since
the build lives in the extension's background worker and appears in any new tab
you open.

## Make it yours

Click **⚙️ Settings** on the new tab.

**Instructions.** The agent receives these preferences on each build. This box sets both the content and the look:

| You write | Example result |
| --- | --- |
| *"A morning newspaper. Serif type, a big masthead, a lead story, a column of briefs."* | A broadsheet front page |
| *"One calm column. No images. Five things worth reading, with one line on why."* | A quiet reading list |
| *"Dense dashboard: GitHub PRs and issues first, then Hacker News, then everything else."* | A work cockpit |
| *"Use monospace headlines and a narrow column."* | A compact reading view |

Click **Save & rebuild** to apply them right away.

**Sites the agent never reads.** Enter one host per line; subdomains are included,
and `*.example.com` is supported. The editable defaults include common webmail,
sign-in and document hosts. **Save & rebuild** saves the list and applies it to
history summaries, bookmarks and page requests. A page that redirects
onto a blocked host is dropped before its content is uploaded. Local-network
addresses (localhost, private IPs, `.local` and `.internal` hosts) are always blocked.

**Base URL and model.** The base URL is an OpenAI-compatible API root, for
example `https://api.openai.com/v1`. The model is the name that endpoint
expects. Both are free text, and you can change them later in Settings. They
take effect from your next build.

**Rebuild automatically.** On by default. While Chrome is open, the extension
rebuilds after 6 hours. Requests can retry up to twice within seconds, even on manual builds.
With automatic rebuilds enabled, persistent failures retry after 15 minutes (or later
if the service requests it), up to three times for content and once for design.
The first build is manual. Authentication failures pause automatic builds until
you update the configuration.

**AI-designed layouts.** Turn this off to use the local reading view and skip
the design request. If a design fails, the local view shows the new stories.
Use **Redesign** to request a new layout without gathering stories again.

**↻ Rebuild** in the bottom-right corner starts a build immediately.

## Good to know

- **Cost.** Each build is a series of chat completions billed by the provider
  behind your base URL. What it costs depends on the model and on how much it
  reads. You can turn off automatic rebuilds to build only when you ask.
- **Links.** The extension resolves article IDs against captured links and
  bookmarks. The model cannot supply its own navigation targets.
- **Interrupted builds.** The previous edition stays available. A retry can
  reuse local source summaries for up to an hour or redesign a saved edition.
- **Updating.** After pulling new code, run `npx pnpm@10.11.1 build` again, then
  click the reload icon on the extension in `chrome://extensions`.

## How it works

1. The model selects up to eight pages from filtered history and bookmarks.
2. The extension extracts article candidates. The model edits a structured edition.
3. A separate request proposes HTML and CSS. The extension checks the layout
   in a script-disabled frame, then confirms the edition and records shown links.

See **[ARCHITECTURE.md](./ARCHITECTURE.md)** for the event flow, the layout, and
the gotchas worth knowing.

## Development

```
packages/agent-core   the agent loop: host-agnostic, no chrome.* or node:*
apps/extension        the MV3 extension (WXT + React)
harness               Bun scripts that run agent-core outside Chrome, and test the built extension
```

```bash
pnpm dev                 # WXT with hot reload
pnpm typecheck           # all packages
pnpm test                # unit tests (no API calls; needs Bun)
pnpm extension:test      # loads the built extension into headless Chrome (no API calls)

cp .env.example .env     # set AI_NEWTAB_BASE_URL, AI_NEWTAB_API_KEY, and AI_NEWTAB_MODEL, then:
pnpm agent:run           # a full build against that API, with fixture history
pnpm agent:verify        # check the saved edition JSON and article links
```

## Status

Early and experimental. It's a tool you run yourself with your own key. Don't
publish it to a store as-is: anyone with access to the browser profile can read
the stored API key.

## License

MIT
