import type { BbPluginApi, PluginMentionItem } from "@get-bb/plugin-sdk";
import { directive } from "../contract.js";
import type { LiveStore } from "./spec/live-store.js";
import type { PageStore } from "./store.js";

const MAX_ITEMS = 15;
const MAX_EXCERPT_CHARS = 4_000;
const MAX_PIN_CODE_CHARS = 8_000;

function stripHtmlExcerpt(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ");
  const text = withoutBlocks
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/\s+/gu, " ")
    .trim();
  return text.length <= MAX_EXCERPT_CHARS ? text : `${text.slice(0, MAX_EXCERPT_CHARS)}...`;
}

/** Registers the `@page` composer mention provider indexing published pages and pinned live cards. */
export function registerMentions(bb: BbPluginApi, store: PageStore, liveStore: LiveStore): void {
  bb.ui.registerMentionProvider({
    id: "page",
    label: "Pages",
    triggers: ["@"],
    search({ query, projectId, threadId, experimental_signal }) {
      if (experimental_signal.aborted) return [];
      const trimmed = query.trim();
      const normalized = trimmed.toLowerCase();
      // Typing `@page` or `@pages` alone should list recent pages even if titles omit the word "page".
      const searchQuery = normalized === "page" || normalized === "pages" ? undefined : (trimmed || undefined);

      const results: PluginMentionItem[] = [];
      const seenPageIds = new Set<string>();

      const addPages = (items: ReturnType<PageStore["list"]>["pages"]) => {
        for (const item of items) {
          if (results.length >= 10 || seenPageIds.has(item.page.id)) continue;
          seenPageIds.add(item.page.id);
          const parts = [`v${item.version.n}`];
          if (item.page.folderPath) parts.push(item.page.folderPath);
          results.push({
            id: `page/${item.page.id}`,
            title: item.page.title,
            subtitle: parts.join(" · "),
            icon: "pages/pages",
          });
        }
      };

      if (projectId) {
        addPages(store.list({ offset: 0, projectId, query: searchQuery, limit: 10 }).pages);
      }
      if (!projectId || searchQuery || results.length < 10) {
        addPages(store.list({ offset: 0, query: searchQuery, limit: 10 }).pages);
      }

      if (threadId && !experimental_signal.aborted) {
        const pins = liveStore.listPins(threadId);
        const matchingPins = pins.filter((pin) => {
          if (!searchQuery) return true;
          const q = searchQuery.toLowerCase();
          return pin.title.toLowerCase().includes(q) || pin.pinKey.toLowerCase().includes(q) || "pinned card".includes(q);
        });
        for (const pin of matchingPins.slice(0, MAX_ITEMS - results.length)) {
          results.push({
            id: `pin/${encodeURIComponent(pin.threadId)}/${encodeURIComponent(pin.pinKey)}`,
            title: pin.title,
            subtitle: `Pinned card · ${pin.pinKey}`,
            icon: "Pin",
          });
        }
      }

      return results.slice(0, MAX_ITEMS);
    },
    resolve(itemId) {
      if (itemId.startsWith("page/")) {
        const pageId = itemId.slice("page/".length);
        const detail = store.detail(pageId);
        if (!detail) throw new Error(`Page not found: ${pageId}`);
        const lines = [
          `Referenced Page: ${detail.page.title}`,
          `- ID: ${detail.page.id}`,
          `- Current version: v${detail.version.n} (${detail.version.id})`,
          `- Kind: ${detail.page.kind}`,
          ...(detail.page.folderPath ? [`- Folder: ${detail.page.folderPath}`] : []),
          `- Directive: ${directive(detail.page.id, detail.version.id)}`,
          ...(detail.share ? [`- Public share: ${detail.share.url} (${detail.share.access}, ${detail.share.status})`] : []),
        ];
        if (detail.version.document) {
          const doc = detail.version.document;
          lines.push(`- Review verdict: ${doc.verdict}`);
          lines.push("", `Summary: ${doc.summary.slice(0, 1_500)}`);
          if (doc.findings.length > 0) {
            lines.push("Findings:");
            for (const f of doc.findings.slice(0, 10)) lines.push(`- [${f.severity}] ${f.title} (${f.path}${f.line ? `:${f.line}` : ""})`);
          }
        } else {
          const html = store.storedHtml(detail.version.id)?.html;
          const excerpt = html ? stripHtmlExcerpt(html) : "";
          if (excerpt) lines.push("", "Excerpt:", excerpt);
        }
        return { context: lines.join("\n") };
      }

      if (itemId.startsWith("pin/")) {
        const rest = itemId.slice("pin/".length);
        const slash = rest.indexOf("/");
        if (slash < 0) throw new Error(`Invalid pinned card mention: ${itemId}`);
        const threadId = decodeURIComponent(rest.slice(0, slash));
        const pinKey = decodeURIComponent(rest.slice(slash + 1));
        const pin = liveStore.getPin(threadId, pinKey);
        if (!pin) throw new Error(`Pinned card not found: ${pinKey}`);
        const truncatedCode = pin.code.length <= MAX_PIN_CODE_CHARS
          ? pin.code
          : `${pin.code.slice(0, MAX_PIN_CODE_CHARS)}\n# ...truncated`;
        const lines = [
          `Referenced Pinned Card: ${pin.title}`,
          `- Thread ID: ${pin.threadId}`,
          `- Pin key: ${pin.pinKey} (patchable via page_pin action: "patch")`,
          `- Language: ${pin.language}`,
          "",
          `\`\`\`${pin.language}`,
          truncatedCode,
          "```",
        ];
        return { context: lines.join("\n") };
      }

      throw new Error(`Unsupported Pages mention: ${itemId}`);
    },
  });
}
