import { expect, test } from "bun:test";
import { renderEdition } from "./run-agent";

test("the local reading copy treats model content as text and never evaluates it", () => {
  const html = renderEdition({
    editionId: "e1",
    version: "1",
    title: "News",
    generatedAt: "",
    scrapedDomains: {},
    sections: [
      {
        title: "Top",
        items: [
          {
            id: "a0",
            url: "https://example.org/article",
            title: "A <script> tag",
            summary: "<script>globalThis.process.env.AI_NEWTAB_API_KEY</script>",
          },
        ],
      },
    ],
  });
  expect(html).toContain('href="https://example.org/article"');
  expect(html).toContain("&lt;script&gt;globalThis.process.env.AI_NEWTAB_API_KEY&lt;/script&gt;");
  expect(html).not.toContain("<script>");
});
