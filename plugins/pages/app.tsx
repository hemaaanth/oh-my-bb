import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { APP_LANGUAGES, SPEC_LANGUAGES, TSX_APP_LANGUAGES } from "./render/spec-baked.js";
import { ThreadBadges, useThreadSummaryCounts } from "./app/ThreadBadges.js";

const PAGES_ICON = "pages/pages";
const PANEL_ACTION_ID = "page";
const PAGE_THREAD_TAB = { id: PANEL_ACTION_ID, context: { kind: "thread" as const }, availability: "action" as const };
const LIBRARY_PATH = "pages";
const ASK_RENDERER_ID = "page-ask";
/** Must match CONFIRM_RENDERER_ID in app/share/SharePopover.tsx and server/share/index.ts. */
const CONFIRM_RENDERER_ID = "page-share-confirm";

const LazyPageDirective = experimental_lazy(() =>
  import("./app/PageCard.js").then((mod) => ({ default: mod.directiveComponent("page") })),
);
const LazyArtifactDirective = experimental_lazy(() =>
  import("./app/PageCard.js").then((mod) => ({ default: mod.directiveComponent("artifact") })),
);
const LazyInlineVisDirective = experimental_lazy(() =>
  import("./app/PageCard.js").then((mod) => ({ default: mod.directiveComponent("inline-vis") })),
);
const LazyThreadPanel = experimental_lazy(() =>
  import("./app/ThreadPanel.js").then((mod) => ({ default: mod.ThreadPanel })),
);
const LazyLibraryPanel = experimental_lazy(() =>
  import("./app/Library.js").then((mod) => ({ default: mod.LibraryPanel })),
);
const LazyShareConfirm = experimental_lazy(() =>
  import("./app/share/SharePopover.js").then((mod) => ({ default: mod.ShareConfirm })),
);
const LazySpecFence = experimental_lazy(() =>
  import("./app/SpecFence.js").then((mod) => ({ default: mod.SpecFence })),
);
const LazyAppFence = experimental_lazy(() =>
  import("./app/AppFence.js").then((mod) => ({ default: mod.AppFence })),
);
const LazyAskPicker = experimental_lazy(() =>
  import("./app/AskPicker.js").then((mod) => ({ default: mod.AskPicker })),
);
const LazyPinnedBar = experimental_lazy(() =>
  import("./app/PinnedBar.js").then((mod) => ({ default: mod.PinnedBar })),
);
const LazyReplyHeader = experimental_lazy(() =>
  import("./app/ReplyHeader.js").then((mod) => ({ default: mod.ReplyHeader })),
);
const LazyPagesSettings = experimental_lazy(() =>
  import("./app/Settings.js").then((mod) => ({ default: mod.PagesSettings })),
);
const LazyHomepageSection = experimental_lazy(() =>
  import("./app/HomepageSection.js").then((mod) => ({ default: mod.HomepageSection })),
);
const LazyOpenUiFileOpener = experimental_lazy(() =>
  import("./app/OpenUiFileOpener.js").then((mod) => ({ default: mod.OpenUiFileOpener })),
);

function buildShowAsUiPrompt(snippet: string): string {
  const preview = snippet.replace(/\s+/g, " ").trim().slice(0, 180);
  return preview
    ? `Show this response as an interactive Pages openui-lang UI block instead of prose or Markdown tables.\n\n> ${preview}`
    : "Show your previous response as an interactive Pages openui-lang UI block instead of prose or Markdown tables.";
}

/**
 * BB renders a directive as literal text when two enabled plugins register the same id.
 * The builtin inline-vis is disabled and the artifacts plugin is uninstalled, so Pages owns
 * both old ids. Do not re-enable either of them while this is true.
 */
export const REGISTER_LEGACY_ALIASES = true;

export default definePluginApp((app) => {
  app.slots.messageDirective({ id: "page", component: LazyPageDirective });
  if (REGISTER_LEGACY_ALIASES) {
    app.slots.messageDirective({ id: "artifact", component: LazyArtifactDirective });
    app.slots.messageDirective({ id: "inline-vis", component: LazyInlineVisDirective });
  }
  app.slots.experimental_tab({ context: { kind: "thread" }, availability: "action", id: PANEL_ACTION_ID, title: "Pages", icon: PAGES_ICON, layout: "flush", component: LazyThreadPanel });
  app.slots.navPanel({ id: "pages", title: "Pages", icon: PAGES_ICON, path: LIBRARY_PATH, component: LazyLibraryPanel });
  app.slots.pendingInteraction({ id: CONFIRM_RENDERER_ID, component: LazyShareConfirm });
  app.slots.experimental_codeFenceRenderer({ id: "pages-spec", languages: SPEC_LANGUAGES, component: LazySpecFence });
  app.slots.experimental_codeFenceRenderer({ id: "pages-app", languages: [...APP_LANGUAGES, ...TSX_APP_LANGUAGES], component: LazyAppFence });
  app.slots.pendingInteraction({ id: ASK_RENDERER_ID, component: LazyAskPicker });
  app.slots.experimental_threadHeaderRow({ id: "pages-pins", component: LazyPinnedBar });
  app.slots.messageAction({
    id: "pages-as-ui",
    title: "Show as Pages UI",
    icon: PAGES_ICON,
    experimental_item({ message, sdk }) {
      if (message.role !== "assistant" || !message.experimental_settled) return null;
      return {
        label: "Show as Pages UI",
        async run({ confirm }) {
          await sdk.threads.send({
            threadId: message.threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text: buildShowAsUiPrompt(message.text), mentions: [] }],
          });
          confirm();
        },
      };
    },
    experimental_selectionItem({ message, selection, sdk }) {
      if (message.role !== "assistant" || !message.experimental_settled) return null;
      return {
        label: "Show as Pages UI",
        async run({ confirm }) {
          await sdk.threads.send({
            threadId: message.threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text: buildShowAsUiPrompt(selection.text), mentions: [] }],
          });
          confirm();
        },
      };
    },
  });
  app.composer.experimental_registerCommand({
    id: "pages-show-ui",
    title: "Pages: show that as UI",
    scopes: ["thread"],
    async run({ composer, sdk }) {
      if (composer.scope.kind !== "thread") return;
      await sdk.threads.send({
        threadId: composer.scope.threadId,
        mode: "queue-if-active",
        input: [{
          type: "text",
          text: "Show your previous response as a Pages openui-lang UI block instead of Markdown prose or tables.",
          mentions: [],
        }],
      });
    },
  });
  app.slots.experimental_messageMetadata({ id: "reply", placement: "above", component: LazyReplyHeader });
  app.slots.settingsSection({ id: "more", component: LazyPagesSettings });
  app.slots.homepageSection({ id: "recent-pages", title: "Recent pages", component: LazyHomepageSection });
  app.slots.fileOpener({ id: "openui-preview", title: "Pages OpenUI preview", extensions: ["openui"], component: LazyOpenUiFileOpener });
  app.slots.experimental_threadRowMetadata({ id: "pages-counts", useData: useThreadSummaryCounts, component: ThreadBadges });
  app.slots.commandPaletteAction({
    id: "pages-open-library",
    title: "Pages: Open library",
    run({ navigate }) {
      navigate.toPluginPanel(LIBRARY_PATH);
    },
  });
  app.slots.commandPaletteAction({
    id: "pages-open-panel",
    title: "Pages: Open thread Pages panel",
    isAvailable: ({ threadId }) => Boolean(threadId),
    run({ threadId, panel }) {
      if (!threadId) return;
      panel.openTab({ tab: PAGE_THREAD_TAB, title: "Pages" });
    },
  });
  app.slots.commandPaletteAction({
    id: "pages-new-dashboard",
    title: "Pages: Ask agent for interactive UI",
    isAvailable: ({ threadId }) => Boolean(threadId),
    async run({ threadId, sdk }) {
      if (!threadId) return;
      await sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: "Summarize the current work as a live Pages openui-lang dashboard.", mentions: [] }],
      });
    },
  });
});
