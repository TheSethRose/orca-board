import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "../src/markdown";

describe("renderMarkdown", () => {
  test("renders bold and italic", () => {
    expect(renderMarkdown("**bold** and *italic*")).toBe(
      "<p><strong>bold</strong> and <em>italic</em></p>",
    );
  });

  test("renders inline code without formatting inside it", () => {
    expect(renderMarkdown("Run `**not bold**` now")).toBe(
      "<p>Run <code>**not bold**</code> now</p>",
    );
  });

  test("renders a fenced code block escaped", () => {
    expect(renderMarkdown("```\n<b>x</b>\n**y**\n```")).toBe(
      "<pre><code>&lt;b&gt;x&lt;/b&gt;\n**y**</code></pre>",
    );
  });

  test("renders paragraphs and line breaks", () => {
    expect(renderMarkdown("one\ntwo\n\nthree")).toBe("<p>one<br>\ntwo</p>\n<p>three</p>");
  });

  test("renders a bulleted list", () => {
    expect(renderMarkdown("- one\n- two **b**")).toBe(
      "<ul>\n<li>one</li>\n<li>two <strong>b</strong></li>\n</ul>",
    );
  });

  test("renders a numbered list", () => {
    expect(renderMarkdown("1. one\n2. two")).toBe("<ol>\n<li>one</li>\n<li>two</li>\n</ol>");
  });

  test("renders an unchecked task item as a disabled checkbox with no brackets", () => {
    const html = renderMarkdown("- [ ] do the thing");
    expect(html).toContain('<input type="checkbox" disabled');
    expect(html).not.toContain(" checked");
    expect(html).not.toContain("[ ]");
    expect(html).toContain("do the thing");
  });

  test.each(["x", "X"])("renders a [%s] task item as a checked disabled checkbox", (marker) => {
    const html = renderMarkdown(`- [${marker}] done thing`);
    expect(html).toContain('<input type="checkbox" checked disabled');
    expect(html).not.toContain(`[${marker}]`);
    expect(html).toContain("done thing");
  });

  test("renders inline formatting after a task marker", () => {
    const html = renderMarkdown("- [x] **bold** and `code` and [link](https://example.test/a)");
    expect(html).toContain('<input type="checkbox" checked disabled');
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain('<a href="https://example.test/a"');
    expect(html).toContain(">link</a>");
  });

  test("keeps a task marker in the middle of a line as plain text", () => {
    expect(renderMarkdown("Looks done [ ] maybe")).toBe("<p>Looks done [ ] maybe</p>");
    expect(renderMarkdown("[ ] not a list item")).toBe("<p>[ ] not a list item</p>");
    expect(renderMarkdown("- not yet [ ] done")).toBe("<ul>\n<li>not yet [ ] done</li>\n</ul>");
  });

  test("keeps task syntax inside code spans and code blocks literal", () => {
    expect(renderMarkdown("Run `[ ] not a task` now")).toBe(
      "<p>Run <code>[ ] not a task</code> now</p>",
    );
    expect(renderMarkdown("- `[ ] in code`")).toBe(
      "<ul>\n<li><code>[ ] in code</code></li>\n</ul>",
    );
    expect(renderMarkdown("```\n- [ ] in a fence\n```")).toBe(
      "<pre><code>- [ ] in a fence</code></pre>",
    );
  });

  test("keeps HTML in a task item escaped", () => {
    const html = renderMarkdown("- [ ] <img src=x onerror=alert(1)>");
    expect(html).toContain('<input type="checkbox" disabled');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
  });

  test("renders indented task items as list items after their parent", () => {
    const html = renderMarkdown("- parent\n  - [x] child task\n- [ ] sibling task");
    expect(html).toContain("<li>parent</li>");
    expect(html).toContain('<li style="list-style:none"><input type="checkbox" checked disabled');
    expect(html).toContain('<li style="list-style:none"><input type="checkbox" disabled');
    expect(html).not.toContain("[x]");
    expect(html).not.toContain("[ ]");
    expect(html.indexOf("parent")).toBeLessThan(html.indexOf("child task"));
    expect(html.indexOf("child task")).toBeLessThan(html.indexOf("sibling task"));
  });

  test.each(["http://example.test/a", "https://example.test/a?b=1&c=2"])(
    "allows an %s link in a new tab",
    (url) => {
      const html = renderMarkdown(`[site](${url})`);
      expect(html).toContain(`href="${url.replaceAll("&", "&amp;")}"`);
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).toContain(">site</a>");
    },
  );

  test.each([
    "[click](javascript:alert(1))",
    "[click](JaVaScRiPt:alert(1))",
    "[click](data:text/html,<b>x</b>)",
    "[click](/relative/path)",
    "[click](ftp://example.test/file)",
  ])("renders %p as plain text, not a link", (source) => {
    const html = renderMarkdown(source);
    expect(html).not.toContain("<a");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:");
    expect(html).toContain("click");
  });

  test("keeps HTML in the input escaped", () => {
    expect(renderMarkdown("<b>x</b>")).toBe("<p>&lt;b&gt;x&lt;/b&gt;</p>");
    const html = renderMarkdown("<img src=x onerror=alert(1)>");
    expect(html).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>");
    expect(html).not.toContain("<img");
  });

  test("does not let a link URL break out of the href attribute", () => {
    const html = renderMarkdown('[x](https://example.test/a"onclick="alert(1))');
    expect(html).not.toContain('"onclick="');
    expect(html).toContain("href=");
  });

  test("renders formatting inside bold and link text", () => {
    expect(renderMarkdown("**a `code` b**")).toBe("<p><strong>a <code>code</code> b</strong></p>");
  });

  test("returns an empty string for blank input", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown("  \n\n ")).toBe("");
  });
});
