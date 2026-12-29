import type { DetailLevel } from "./contract.js";
import { redactSecrets } from "./redact.js";

/**
 * Tool rows for `tools` and `changes` shares. Built on the server from
 * timeline data, escaped, with secrets removed. Tool output is never sent.
 */

/** The fields of a BB timeline work row that a summary reads. All optional. */
export interface WorkRow {
  id: string;
  kind: "work";
  workKind: string;
  status?: string;
  createdAt: number;
  presentation?: {
    label?: { pending?: string; completed?: string };
    icon?: { glyph?: string };
    title?: string;
    suppress?: boolean;
  };
  command?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown> | null;
  path?: string | null;
  query?: string | null;
  queries?: string[];
  url?: string | null;
  steps?: unknown[];
  change?: {
    path: string;
    movePath?: string | null;
    diff?: string | null;
    diffStats?: { added: number; removed: number } | null;
  };
}

export interface SharedWorkRow {
  text: string;
  html: string;
}

export const MAX_TARGET_CHARS = 160;
export const MAX_DIFF_LINES = 80;
export const MAX_DIFF_CHARS = 8_000;

const DEFAULT_LABELS: Record<string, string> = {
  command: "Ran command",
  tool: "Used tool",
  "file-change": "Edited file",
  "file-read": "Read file",
  search: "Searched",
  "web-search": "Searched the web",
  "web-fetch": "Fetched page",
  "image-view": "Viewed image",
  "image-generation": "Generated image",
  "plan-steps": "Updated plan",
  approval: "Asked for approval",
  question: "Asked a question",
  form: "Asked for input",
  delegation: "Delegated",
  workflow: "Ran workflow",
};

/** Local icons for the standalone guest page. 16px, stroke only. */
const ICONS: Record<string, string> = {
  terminal: '<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  tool: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  hidden: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/>',
};

const ICON_BY_KIND: Record<string, string> = {
  command: "terminal",
  "file-change": "edit",
  "file-read": "file",
  search: "search",
  "web-search": "globe",
  "web-fetch": "globe",
  "image-view": "image",
  "image-generation": "image",
  "plan-steps": "list",
};

export function icon(name: string): string {
  return `<svg class="tool-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.tool}</svg>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) =>
    char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : char === '"' ? "&quot;" : "&#39;");
}

function oneLine(value: unknown): string {
  if (typeof value !== "string") return "";
  // Secrets go before the cut, so a cut never leaves part of one. A key
  // block across lines goes as one.
  const line = redactSecrets(value).split("\n").find((part) => part.trim()) ?? "";
  const trimmed = line.trim().replace(/\s+/g, " ");
  return trimmed.length > MAX_TARGET_CHARS ? `${trimmed.slice(0, MAX_TARGET_CHARS - 1)}…` : trimmed;
}

/** A file name with at most its parent folder, so host paths stay home. */
function shortPath(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const parts = value.split(/[\\/]/).filter(Boolean);
  return oneLine(parts.slice(-2).join("/"));
}

function target(row: WorkRow): string {
  switch (row.workKind) {
    case "command":
      return oneLine(row.command) || oneLine(row.presentation?.title);
    case "file-change":
      return shortPath(row.change?.path);
    case "file-read":
    case "image-view":
    case "image-generation":
      return shortPath(row.path) || oneLine(row.presentation?.title);
    case "search":
      return oneLine(row.query);
    case "web-search":
      return oneLine((row.queries ?? []).join(" · "));
    case "web-fetch":
      return oneLine(row.url);
    case "plan-steps":
      return row.steps?.length ? `${row.steps.length} steps` : "";
    case "tool": {
      const args = row.toolArgs ?? {};
      for (const key of ["file_path", "path", "command", "url", "query", "pattern", "description"]) {
        const value = key.endsWith("path") ? shortPath(args[key]) : oneLine(args[key]);
        if (value) return value;
      }
      return oneLine(row.presentation?.title);
    }
    default:
      return oneLine(row.presentation?.title);
  }
}

function label(row: WorkRow): string {
  const pending = row.status === "pending";
  const presented = pending ? row.presentation?.label?.pending : row.presentation?.label?.completed;
  return oneLine(presented) || (row.workKind === "tool" ? oneLine(row.toolName) : "") || DEFAULT_LABELS[row.workKind] || "Worked";
}

/** A diff without file headers, capped in lines and size, with secrets removed. */
export function compactDiff(diff: string): { lines: string[]; hidden: number } {
  // Whole text first, so a private key block across lines goes as one.
  const body = redactSecrets(diff).split("\n").filter((line) =>
    !/^(?:diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (?:from|to) )/.test(line));
  while (body.length && !body[body.length - 1]) body.pop();
  const lines: string[] = [];
  let chars = 0;
  for (const line of body) {
    const shown = line.length > 400 ? `${line.slice(0, 399)}…` : line;
    if (lines.length >= MAX_DIFF_LINES || chars + shown.length > MAX_DIFF_CHARS) break;
    lines.push(shown);
    chars += shown.length;
  }
  return { lines, hidden: body.length - lines.length };
}

function diffHtml(diff: string): string {
  const { lines, hidden } = compactDiff(diff);
  if (!lines.length) return "";
  const rows = lines.map((line) => {
    const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    return `<span class="diff-line ${kind}">${escapeHtml(line) || " "}</span>`;
  }).join("");
  const more = hidden > 0 ? `<div class="diff-more">${hidden} more line${hidden === 1 ? "" : "s"} not shown</div>` : "";
  return `<pre class="diff"><code>${rows}</code></pre>${more}`;
}

/**
 * A file whose diff never goes to a guest: `.env*`, key and certificate
 * stores, SSH keys and anything under `.ssh/`. The file row still shows.
 */
export function sensitivePath(path: string | null | undefined): boolean {
  if (!path) return false;
  const parts = path.toLowerCase().split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? "";
  return parts.slice(0, -1).includes(".ssh")
    || name.startsWith(".env")
    || /\.(?:pem|key|p12|pfx|keystore)$/.test(name)
    || /^id_(?:rsa|ed25519|ecdsa)/.test(name);
}

/**
 * The guest copy of one work row, or null when the share does not show it.
 * A `messages` share never gets one.
 */
export function sharedWorkRow(row: WorkRow, level: DetailLevel): SharedWorkRow | null {
  if (level === "messages" || row.presentation?.suppress) return null;
  if (row.workKind === "extension") {
    return {
      text: "Not shared",
      html: `<div class="tool-row card-row">${icon("hidden")}<span class="tool-label">Card</span><span class="not-shared inline">Not shared</span></div>`,
    };
  }
  const name = redactSecrets(label(row));
  const what = redactSecrets(target(row));
  const stats = row.workKind === "file-change" && row.change?.diffStats
    ? `<span class="diff-stats"><span class="add">+${row.change.diffStats.added}</span> <span class="del">−${row.change.diffStats.removed}</span></span>`
    : "";
  const pending = row.status === "pending" ? " pending" : "";
  const iconName = ICON_BY_KIND[row.workKind] ?? "tool";
  let html = `<div class="tool-row${pending}">${icon(iconName)}<span class="tool-label">${escapeHtml(name)}</span>${what ? `<span class="tool-target" title="${escapeHtml(what)}">${escapeHtml(what)}</span>` : ""}${stats}</div>`;
  if (level === "changes" && row.workKind === "file-change" && row.change?.diff) {
    html += sensitivePath(row.change.path) || sensitivePath(row.change.movePath)
      ? `<div class="not-shared">Diff not shared</div>`
      : diffHtml(row.change.diff);
  }
  return { text: what ? `${name} ${what}` : name, html };
}
