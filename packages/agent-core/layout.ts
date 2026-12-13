import { Parser } from "htmlparser2";

export type Panel = { tag: string; classes: string; item?: string; children: Panel[] };
export type Layout = { css: string; panels: Panel[] };

const tags = new Set(["main", "header", "section", "article", "aside", "div", "footer", "span", "hr"]);

// Parse without a browser DOM: no network loads, URL resolution, executable
// markup or model-supplied text. The only text in the frame comes from stories.
export function parseLayout(html: string, ids: string[]): Layout | undefined {
  if (!html || html.length > 64000 || !html.includes("</main>")) return;
  const missing = new Set(ids);
  const panels: Panel[] = [];
  const stack: Panel[] = [];
  let css = "";
  let inStyle = false;
  let invalid = false;
  let count = 0;
  new Parser({
    onopentag(tag, attrs) {
      if (++count > 250 || stack.length > 12) invalid = true;
      if (invalid) return;
      if (tag === "style") {
        inStyle = true;
        return;
      }
      if (["html", "head", "body"].includes(tag)) return;
      if (!tags.has(tag) || stack.at(-1)?.item) {
        invalid = true;
        return;
      }
      const item = attrs["data-item"];
      if (item !== undefined && (tag !== "article" || !missing.delete(item))) {
        invalid = true;
        return;
      }
      const panel: Panel = { tag, classes: attrs.class ?? "", children: [] };
      if (item) panel.item = item;
      (stack.at(-1)?.children ?? panels).push(panel);
      stack.push(panel);
    },
    ontext(value) {
      if (inStyle) css += value;
    },
    onclosetag(tag) {
      if (tag === "style") inStyle = false;
      if (tags.has(tag)) stack.pop();
    },
  }).end(html);
  // Remove complete comments before checking CSS. Reject unfinished ones.
  css = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  // No escapes, external resources, generated text or dynamic CSS.
  // Only simple responsive media rules may introduce an at-keyword.
  if (
    invalid ||
    missing.size ||
    !css.trim() ||
    /[\\<\x00-\x08]|\/\*|url\s*\(|image\s*\(|image-set\s*\(|(?:^|[;{\s])(?:content|animation|transition|behavior|position|opacity|filter|transform|clip-path|pointer-events|visibility|mask|cursor|text-indent|overflow)\s*:/i.test(
      css,
    ) ||
    /@(?!media\b)/i.test(css)
  )
    return;
  return { panels, css };
}
