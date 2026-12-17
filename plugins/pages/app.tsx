import { useState } from "react";
import { definePluginApp, type ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import { registerShareSlots } from "./app/share/SharePopover.js";
import { UUID, relativeFile } from "./app/directives.js";
import { PAGES_ICON, PagesSettings } from "./app/Settings.js";
import { Library, LibraryPanel } from "./app/Library.js";
import { PANEL_ACTION_ID, directiveComponent } from "./app/PageCard.js";
import { LIBRARY_PATH, LiveFileView, PageView } from "./app/PageView.js";
import { SPEC_LANGUAGES, SpecFence, SpecPanelView } from "./app/SpecFence.js";
import { ASK_RENDERER_ID, AskPicker } from "./app/AskPicker.js";
import { PinnedBar } from "./app/PinnedBar.js";
import { AppFence } from "./app/AppFence.js";
import { ReplyHeader } from "./app/ReplyHeader.js";
import { APP_LANGUAGES, TSX_APP_LANGUAGES } from "./render/spec-baked.js";

function buildShowAsUiPrompt(snippet: string): string {
  const preview = snippet.replace(/\s+/g, " ").trim().slice(0, 180);
  return preview
    ? `Show this response as an interactive Pages openui-lang UI block instead of prose or Markdown tables.\n\n> ${preview}`
    : "Show your previous response as an interactive Pages openui-lang UI block instead of prose or Markdown tables.";
}

/** Panel params are untrusted: `{ pageId, versionId? }`, `{ threadId, source, file }`, `{ specCode, ... }`, or none for the library. */
function ThreadPanel({ threadId: panelThreadId, params }: ExperimentalThreadActionTabProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const values = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const { pageId, versionId, threadId, source, file, specCode, specLanguage, specTitle, fenceKey } = values;
  if (typeof pageId === "string" && UUID.test(pageId)) {
    return <PageView pageId={pageId.toLowerCase()} versionId={typeof versionId === "string" && UUID.test(versionId) ? versionId.toLowerCase() : null} threadId={panelThreadId} />;
  }
  const liveFile = typeof file === "string" ? relativeFile(file) : null;
  if (liveFile && typeof threadId === "string" && threadId && (source === "workspace" || source === "thread-storage")) {
    return <LiveFileView threadId={threadId} file={liveFile} source={source} />;
  }
  if (typeof specCode === "string" && specCode.trim()) {
    return <SpecPanelView
      key={typeof fenceKey === "string" && fenceKey ? fenceKey : specCode}
      code={specCode}
      language={typeof specLanguage === "string" ? specLanguage : "openui-lang"}
      threadId={typeof threadId === "string" && threadId ? threadId : panelThreadId}
      fenceKey={typeof fenceKey === "string" ? fenceKey : undefined}
      title={typeof specTitle === "string" ? specTitle : undefined}
    />;
  }
  return <Library inPanel selectedId={selected} onSelect={setSelected} />;
}

/**
 * BB renders a directive as literal text when two enabled plugins register the same id.
 * The builtin inline-vis is disabled and the artifacts plugin is uninstalled, so Pages owns
 * both old ids. Do not re-enable either of them while this is true.
 */
export const REGISTER_LEGACY_ALIASES = true;

export default definePluginApp((app) => {
  app.slots.messageDirective({ id: "page", component: directiveComponent("page") });
  if (REGISTER_LEGACY_ALIASES) {
    app.slots.messageDirective({ id: "artifact", component: directiveComponent("artifact") });
    app.slots.messageDirective({ id: "inline-vis", component: directiveComponent("inline-vis") });
  }
  app.slots.experimental_tab({ context: { kind: "thread" }, availability: "action", id: PANEL_ACTION_ID, title: "Pages", icon: PAGES_ICON, layout: "flush", component: ThreadPanel });
  app.slots.navPanel({ id: "pages", title: "Pages", icon: PAGES_ICON, path: LIBRARY_PATH, component: LibraryPanel });
  registerShareSlots(app);
  app.slots.experimental_codeFenceRenderer({ id: "pages-spec", languages: SPEC_LANGUAGES, component: SpecFence });
  app.slots.experimental_codeFenceRenderer({ id: "pages-app", languages: [...APP_LANGUAGES, ...TSX_APP_LANGUAGES], component: AppFence });
  app.slots.pendingInteraction({ id: ASK_RENDERER_ID, component: AskPicker });
  app.slots.experimental_threadHeaderRow({ id: "pages-pins", component: PinnedBar });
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
  app.slots.experimental_messageMetadata({ id: "reply", placement: "above", component: ReplyHeader });
  app.slots.settingsSection({ id: "more", component: PagesSettings });
});
