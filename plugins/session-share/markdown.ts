import { marked, Renderer } from "marked";
import sanitizeHtml from "sanitize-html";
import { redactSecrets } from "./redact.js";

/** A fence language that stands for a card the share does not send. */
const NOT_SHARED_LANG = "bb-not-shared";
const NOT_SHARED_FENCE = `\`\`\`${NOT_SHARED_LANG}\n\`\`\``;
/** OpenUI cards. Their program is never sent. */
const CARD_LANG = /^(?:openui(?:-[\w-]+)?|genui)$/i;
/** A BB directive line, such as `::page{id="…"}`. BB Pages and other embeds. */
const DIRECTIVE = /^\s{0,3}::[a-z][\w-]*(?:\{.*\})?\s*$/i;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;

/**
 * Replace OpenUI fences and BB directive lines with one "Not shared" fence.
 * A card fence that never closes, as in a draft, drops everything after it.
 */
export function removeCards(markdown: string): string {
  const out: string[] = [];
  let fence: { marker: string; card: boolean } | null = null;
  for (const line of markdown.split("\n")) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      const closes = close !== null && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length;
      if (!fence.card) out.push(line);
      if (closes) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const card = CARD_LANG.test(open[2]);
      fence = { marker: open[1], card };
      out.push(card ? NOT_SHARED_FENCE : line);
      continue;
    }
    out.push(DIRECTIVE.test(line) ? NOT_SHARED_FENCE : line);
  }
  return out.join("\n");
}

/** The text a guest may get: no cards and no known secret shapes. */
export function shareText(markdown: string): string {
  return redactSecrets(removeCards(markdown));
}

const renderer = new Renderer();
const renderTable = renderer.table.bind(renderer);
const renderCode = renderer.code.bind(renderer);
renderer.table = (token) =>
  `<bb-table-scroll role="region" aria-label="Scrollable table" tabindex="0">${renderTable(token)}</bb-table-scroll>`;
renderer.code = (token) =>
  token.lang === NOT_SHARED_LANG
    ? `<div class="not-shared">Not shared</div>`
    : renderCode(token);

/** Render message markdown for guests. Cards and secrets are removed first. */
export function renderSharedMarkdown(markdown: string): string {
  return sanitizeHtml(
    marked.parse(shareText(markdown), {
      async: false,
      breaks: true,
      gfm: true,
      renderer,
    }),
    {
      allowedTags: [
        "a",
        "blockquote",
        "br",
        "code",
        "del",
        "bb-table-scroll",
        "div",
        "em",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "hr",
        "li",
        "ol",
        "p",
        "pre",
        "strong",
        "table",
        "tbody",
        "td",
        "th",
        "thead",
        "tr",
        "ul",
      ],
      allowedAttributes: {
        a: ["href", "title"],
        "bb-table-scroll": ["role", "aria-label", "tabindex"],
        div: ["class"],
      },
      allowedClasses: { div: ["not-shared"] },
      allowedSchemes: ["http", "https", "mailto"],
    },
  );
}
