import { safeHref } from "./detail-view";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

const LINK = /^\[([^\]]+)\]\(((?:[^()\s]|\([^()]*\))+)\)/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const FENCE = /^\s*```/;
/** A task marker at the very start of a list item's text: "[ ] ", "[x] ", or "[X] ". */
const TASK_ITEM = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/;

function renderInline(text: string): string {
  let html = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? "";
    if (char === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        html += `<code>${escapeHtml(text.slice(i + 1, close))}</code>`;
        i = close + 1;
        continue;
      }
    } else if (char === "*" && text.startsWith("**", i)) {
      const close = text.indexOf("**", i + 2);
      if (close > i + 2) {
        html += `<strong>${renderInline(text.slice(i + 2, close))}</strong>`;
        i = close + 2;
        continue;
      }
    } else if (char === "*") {
      const close = text.indexOf("*", i + 1);
      if (close > i + 1) {
        html += `<em>${renderInline(text.slice(i + 1, close))}</em>`;
        i = close + 1;
        continue;
      }
    } else if (char === "[") {
      const match = LINK.exec(text.slice(i));
      if (match) {
        const [, label, url] = match;
        const href = safeHref(url);
        html += href
          ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${renderInline(label ?? "")}</a>`
          : escapeHtml(label ?? "");
        i += match[0].length;
        continue;
      }
    } else if (char === "\n") {
      html += "<br>\n";
      i += 1;
      continue;
    }
    html += escapeHtml(char);
    i += 1;
  }
  return html;
}

/**
 * Renders one list item. A task marker at the start of the item text becomes a disabled
 * checkbox (in place of the bullet marker) followed by the rest of the text, rendered inline
 * as usual so HTML stays escaped and code spans stay literal. A marker anywhere else is text.
 */
function renderListItem(content: string): string {
  const task = TASK_ITEM.exec(content);
  if (!task) return `<li>${renderInline(content)}</li>`;
  const checked = task[1] !== " ";
  const checkbox = `<input type="checkbox"${checked ? " checked" : ""} disabled class="task-list-checkbox" style="margin:0 0.4em 0 0;vertical-align:-0.15em">`;
  return `<li style="list-style:none">${checkbox}${renderInline(task[2] ?? "")}</li>`;
}

function isBlockStart(line: string): boolean {
  return FENCE.test(line) || BULLET.test(line) || NUMBERED.test(line);
}

/**
 * Renders the small markdown subset used in item text to HTML. All input is escaped before any
 * formatting is applied, and links are allowed only for http and https URLs.
 */
export function renderMarkdown(input: string): string {
  if (!input.trim()) return "";
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (FENCE.test(line)) {
      i += 1;
      const code: string[] = [];
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (BULLET.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = BULLET.exec(lines[i] ?? "");
        if (!match) break;
        items.push(renderListItem(match[1] ?? ""));
        i += 1;
      }
      blocks.push(`<ul>\n${items.join("\n")}\n</ul>`);
      continue;
    }
    if (NUMBERED.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = NUMBERED.exec(lines[i] ?? "");
        if (!match) break;
        items.push(renderListItem(match[1] ?? ""));
        i += 1;
      }
      blocks.push(`<ol>\n${items.join("\n")}\n</ol>`);
      continue;
    }
    const paragraph: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (!next.trim() || isBlockStart(next)) break;
      paragraph.push(next);
      i += 1;
    }
    blocks.push(`<p>${renderInline(paragraph.join("\n"))}</p>`);
  }
  return blocks.join("\n");
}
