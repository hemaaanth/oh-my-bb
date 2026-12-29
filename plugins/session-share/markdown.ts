import { marked, Renderer } from "marked";
import sanitizeHtml from "sanitize-html";
import { redactSecrets } from "./redact.js";

/** A fence language that stands for a card the share does not send. */
const NOT_SHARED_LANG = "bb-not-shared";
const NOT_SHARED_FENCE = `\`\`\`${NOT_SHARED_LANG}\n\`\`\``;
/**
 * Card fences. Their program is never sent. OpenUI and GenUI cards, and the
 * Pages app fences (`app`, `pages-app`, `pages-tsx`, `tsx-app`, `react-app`).
 * The list follows Pages' render/spec-baked.ts. It is copied, not imported.
 */
const CARD_LANG = /^(?:openui(?:-[\w-]+)?|genui|ui|app|pages-app|pages-tsx|tsx-app|react-app)$/i;
/** What a guest's plain text shows for a card. */
const NOT_SHARED_TEXT = "Not shared";
/** Markdown and HTML images. Images reach guests only through the image route. */
// An image a draft has not closed yet goes to the end of its line.
const IMAGE_MARKUP = /!\[[^\]\n]*\](?:\([^)\n]*(?:\)|(?=\n)|$)|\[[^\]\n]*\])?|<img\b[^>]*>?/gi;
/** A reference image, `![alt][id]`, `![alt][]` or `![alt]`. Group 2 or group 1 names its definition. */
const REFERENCE_IMAGE = /!\[([^\]\n]*)\](?!\()(?:\[([^\]\n]*)\])?/g;
/** A reference definition line, `[id]: url "title"`. */
const REFERENCE_DEFINITION = /^ {0,3}\[([^\]\n]+)\]:[^\n]*(?:\n|$)/gm;
const referenceLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
/** A BB directive line, such as `::page{id="…"}`. BB Pages and other embeds. */
const DIRECTIVE = /^\s{0,3}::[a-z][\w-]*(?:\{.*\})?\s*$/i;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;

/**
 * Replace OpenUI fences and BB directive lines with one "Not shared" fence.
 * A card fence that never closes, as in a draft, drops everything after it.
 */
export function removeCards(markdown: string, placeholder = NOT_SHARED_FENCE): string {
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
      out.push(card ? placeholder : line);
      continue;
    }
    out.push(DIRECTIVE.test(line) ? placeholder : line);
  }
  return out.join("\n");
}

/** Remove image markup: its URL, data: URI and alt text. */
export function removeImages(markdown: string): string {
  // A reference image keeps its URL in a definition line. That line goes too.
  const labels = new Set<string>();
  for (const match of markdown.matchAll(REFERENCE_IMAGE)) labels.add(referenceLabel(match[2] || match[1]!));
  const text = markdown.replace(IMAGE_MARKUP, "");
  return labels.size === 0 ? text : text.replace(REFERENCE_DEFINITION, (line, label: string) => labels.has(referenceLabel(label)) ? "" : line);
}

/** The text a guest may get: no cards, no images and no known secret shapes. */
export function shareText(markdown: string): string {
  return redactSecrets(removeImages(removeCards(markdown, NOT_SHARED_TEXT)));
}

/** The markdown a guest's HTML is built from. Cards stay as a placeholder fence. */
function shareMarkdown(markdown: string): string {
  return redactSecrets(removeImages(removeCards(markdown)));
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
    marked.parse(shareMarkdown(markdown), {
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
