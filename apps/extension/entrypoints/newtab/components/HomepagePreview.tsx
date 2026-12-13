import { useLayoutEffect, useRef, useState } from "react";
import { REBUILD_AFTER_MS } from "@/lib/auto-rebuild";
import type { Edition, Panel } from "@homepage/agent-core";

const skeleton = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<style>
*{box-sizing:border-box}body{color:#202a27;background:#faf9f6;font:16px/1.55 system-ui;margin:0 auto;padding:clamp(18px,5vw,84px);padding-bottom:100px;overflow-wrap:anywhere}
h1{font:700 clamp(28px,5vw,60px)/1.1 Georgia,serif;letter-spacing:-.03em;margin:0 0 32px}
h2{font-size:clamp(19px,2.2vw,30px);line-height:1.25;margin:8px 0}a{color:inherit;text-decoration:none}a:hover{text-decoration:underline}
small{font:600 12px system-ui;letter-spacing:.06em;text-transform:uppercase}p{margin:8px 0}
article{padding:20px 0;border-top:1px solid #bbb}
</style></head><body></body></html>`;

function paint(doc: Document, edition: Edition, creative: boolean) {
  const layout = creative && edition.layout;
  const text = (tag: string, value: string) => {
    const node = doc.createElement(tag);
    node.textContent = value;
    return node;
  };
  doc.head.querySelector("[data-art]")?.remove();
  doc.body.replaceChildren(text("h1", edition.title));
  const articles = new Map(
    edition.sections.flatMap((section) => section.items.map((item) => [item.id, { item, section }] as const)),
  );
  function place(parent: HTMLElement, panel: Panel) {
    const el = doc.createElement(panel.tag);
    el.className = panel.classes;
    parent.append(el);
    if (panel.item) {
      const { item, section } = articles.get(panel.item)!;
      const anchor = doc.createElement("a");
      anchor.textContent = item.title;
      anchor.href = item.url;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      const title = doc.createElement("h2");
      title.append(anchor);
      el.append(text("small", section.title), title, text("p", item.summary));
    }
    for (const child of panel.children) place(el, child);
  }
  if (layout) {
    const style = text("style", layout.css);
    style.dataset.art = "";
    doc.head.append(style);
    if (!doc.styleSheets[1]?.cssRules.length) return false;
    for (const panel of layout.panels) place(doc.body, panel);
  } else {
    doc.body.style.maxWidth = "880px";
    for (const id of articles.keys())
      place(doc.body, { tag: "article", classes: "", item: id, children: [] });
  }
  const view = doc.defaultView!;
  const links = [...doc.links];
  if (
    !links.length ||
    links.length !== articles.size ||
    doc.documentElement.scrollWidth > view.innerWidth + 2
  )
    return false;
  // Check actual hit targets, including links below the fold, before accepting.
  for (const link of links) {
    const style = view.getComputedStyle(link);
    let background = "rgb(255, 255, 255)";
    for (let el: Element | null = link; el; el = el.parentElement) {
      const computed = view.getComputedStyle(el);
      if (computed.backgroundImage !== "none") break;
      if (computed.backgroundColor !== "rgba(0, 0, 0, 0)") {
        background = computed.backgroundColor;
        break;
      }
    }
    if (style.color === background || style.webkitTextFillColor === "rgba(0, 0, 0, 0)") return false;
    if (
      parseFloat(style.fontSize) < 12 ||
      style.color === "rgba(0, 0, 0, 0)" ||
      style.visibility !== "visible"
    )
      return false;
    view.scrollTo(0, view.scrollY + link.getBoundingClientRect().top - view.innerHeight / 2);
    const rect = link.getClientRects()[0];
    if (
      !rect ||
      rect.width < 5 ||
      rect.height < 10 ||
      doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== link
    )
      return false;
  }
  view.scrollTo(0, 0);
  return true;
}

export function HomepagePreview({
  edition,
  fallback,
  confirm,
  redesign,
  allowCreative,
  opened,
}: {
  opened: (outcome: "openedCurrent" | "openedPrevious" | "openedEmpty") => void;
  allowCreative: boolean;
  edition: Edition;
  fallback?: Edition;
  confirm: (version: string, creative: boolean) => void;
  redesign: () => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [mode, setMode] = useState<"checking" | "creative" | "simple" | "previous" | "failed">("checking");
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    if (!ready) return;
    const frame = ref.current!;
    const doc = frame.contentDocument!;
    const render = (value: Edition, creative: boolean) => {
      try {
        doc.body.removeAttribute("style");
        return paint(doc, value, creative);
      } catch {
        return false;
      }
    };
    const creative = allowCreative && !!edition.layout && render(edition, true);
    if (!creative && !render(edition, false)) {
      const previous = fallback && render(fallback, false);
      setMode(previous ? "previous" : "failed");
      opened(previous ? "openedPrevious" : "openedEmpty");
      return;
    }
    setMode(creative ? "creative" : "simple");
    const report = () => {
      if (document.visibilityState !== "visible") return;
      confirm(edition.version, creative);
      const old =
        edition.editionId === "legacy" || Date.now() - Date.parse(edition.generatedAt) >= REBUILD_AFTER_MS;
      opened(old ? "openedPrevious" : "openedCurrent");
    };
    const painted = requestAnimationFrame(report);
    document.addEventListener("visibilitychange", report);
    return () => {
      cancelAnimationFrame(painted);
      document.removeEventListener("visibilitychange", report);
    };
  }, [ready, edition, fallback, confirm, allowCreative, opened]);

  return (
    <>
      <iframe
        ref={ref}
        srcDoc={skeleton}
        title="Homepage"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        onLoad={() => setReady(true)}
        style={{
          width: "100%",
          height: "100vh",
          border: "none",
          display: "block",
          opacity: mode === "checking" || mode === "failed" ? 0 : 1,
        }}
      />
      {mode !== "checking" && mode !== "creative" && (
        <div className="edition-mode">
          {mode === "failed"
            ? "Page unavailable. Rebuild or review settings."
            : mode === "previous" || edition.editionId === "legacy"
              ? "Previous edition"
              : "Simple edition"}
          {allowCreative && mode === "simple" && edition.editionId !== "legacy" && (
            <button onClick={redesign}>Redesign</button>
          )}
        </div>
      )}
    </>
  );
}
