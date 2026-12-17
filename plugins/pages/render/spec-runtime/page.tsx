// The page side of openui-lang blocks: the Host and Query tools a published page or shared site gives the
// chat components. A page has no server to ask, so both read the answers the publish baked into it
// (server/spec/bake.ts). Nothing here sends to a thread: components that would reply turn read-only.
import { createRoot } from "react-dom/client";
import { BuiltinActionType, type ActionEvent, type OpenUIError } from "@openuidev/react-lang";
import type { SpecResult } from "../../contract.js";
import { specLibrary } from "../../app/spec/catalog.js";
import { HostContext, fallbackHost, type Host, type WebMethod } from "../../app/spec/host.js";
import type { Tools } from "../../app/spec/kit.js";
import { hostResources } from "../../app/spec/resources.js";
import { specTools } from "../../app/spec/tools.js";
import { APP_READY_ATTRIBUTE, BAKED_ATTRIBUTE, MERMAID_SELECTOR, SPEC_TYPE, bakedKey, unescapeSpec, type Baked } from "../spec-baked.js";
import { MotionBoundary } from "../../app/spec/motion.js";
import { SpecRenderer } from "../../app/spec/SpecRenderer.js";

const answer = (result: SpecResult | undefined, missing: string): Promise<unknown> =>
  !result ? Promise.reject(new Error(missing)) : result.ok ? Promise.resolve(result.data) : Promise.reject(new Error(result.message));

const missingWeb: Record<WebMethod, string> = {
  tile: "Some map tiles were not saved with this page.",
  geocode: "This place was not saved with the page.",
  search: "These photos were not saved with the page.",
  image: "This image was not saved with the page.",
  wiki: "This place photo was not saved with the page.",
};

/**
 * Opens a link through a plain <a>, so the BB preview's frame bridge sees the click and asks BB to open it.
 * A published page opens it in a new tab.
 */
function openLink(url: string): void {
  if (!/^https?:\/\//iu.test(url)) return;
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

/** The Host on a page. Every field is set here, so a new Host field fails the type check until the page has it. */
export function pageHost(baked: Baked): Host {
  return {
    kind: "page",
    threadId: null,
    blockKey: null,
    appsReady: true,
    App: fallbackHost.App,
    SourceCode: fallbackHost.SourceCode,
    Diff: fallbackHost.Diff,
    Markdown: fallbackHost.Markdown,
    web: (method, input) => answer(baked[bakedKey("web", method, input)], missingWeb[method]),
    ...hostResources(
      (src) => answer(baked[bakedKey("tool", "asset", { path: src })], "This asset was not saved with the page."),
      (src) => answer(baked[bakedKey("web", "image", { url: src })], missingWeb.image),
    ),
    loadText: async (src) => {
      const data = await answer(baked[bakedKey("tool", "read_text", { path: src })], "This source file was not saved with the page.");
      if (typeof data !== "string") throw new Error("Source text has an invalid response.");
      return data;
    },
    animations: (baked[bakedKey("tool", "_preferences", {})] as { ok?: boolean; data?: { animations?: boolean } } | undefined)?.data?.animations !== false,
    openUrl: openLink,
    openFile: null,
    replies: false,
  };
}

/** The Renderer's toolProvider on a page: read-only tools answer from baked results; mutations fail cleanly. */
export function bakedTools(baked: Baked): Tools {
  return Object.fromEntries(specTools.map(({ name, annotations }) => [
    name,
    annotations?.readOnlyHint === false
      ? async () => { throw new Error(`Mutation("${name}") is only available inside BB.`); }
      : async (args: Record<string, unknown>) => answer(baked[bakedKey("tool", name, args)], `Query("${name}") was not saved with this page.`),
  ]));
}

/** The baked answers on the page, or none. */
export function readBaked(root: ParentNode): Baked {
  const text = root.querySelector(`script[${BAKED_ATTRIBUTE}]`)?.textContent;
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Baked : {};
  } catch {
    return {};
  }
}

export type SpecBlockProps = { code: string; host: Host; tools: Tools; onError?: (errors: OpenUIError[]) => void };

/** One block on a page. Links open; a reply goes nowhere, since the components that send are read-only here. */
export function SpecBlock({ code, host, tools, onError }: SpecBlockProps) {
  const onAction = (event: ActionEvent) => {
    if (event.type === BuiltinActionType.OpenUrl) host.openUrl(String(event.params.url ?? ""));
  };
  return <HostContext.Provider value={host}>
    <MotionBoundary>
    <SpecRenderer response={code} library={specLibrary} isStreaming={false} toolProvider={tools} onAction={onAction} onError={onError} />
    </MotionBoundary>
  </HostContext.Provider>;
}

/** The openui-lang block for a <pre class="mermaid">: its text, which the browser has already unescaped. */
export const mermaidSpec = (element: Element) => `root = Mermaid(${JSON.stringify((element.textContent ?? "").replace(/^\n+|\s+$/gu, ""))})`;

/**
 * Draws every <script type="text/openui-lang"> in `doc`, and every <pre class="mermaid"> as a Mermaid block. Each block renders into an open shadow root right
 * after its script, so the page's theme.css never reaches the components and their CSS never reaches the page.
 * `css` is the component CSS (dist/app.css with the page token bridge). Returns how many blocks it drew.
 * `onError` gets each block's render errors; the page itself shows them in the block.
 */
export function mountSpecs(doc: Document, css: string, onError?: (errors: OpenUIError[], index: number) => void): number {
  const baked = readBaked(doc);
  const host = pageHost(baked);
  const tools = bakedTools(baked);
  const identity = new URL(doc.URL);
  identity.searchParams.delete("theme");
  identity.searchParams.delete("frame");
  identity.hash = "";
  let ordinal = 0;
  let mermaids = 0;
  let count = 0;
  for (const element of Array.from(doc.querySelectorAll(`script[type="${SPEC_TYPE}"], ${MERMAID_SELECTOR}`))) {
    const mermaid = element.localName !== "script";
    const blockKey = `bb.pages.page:${identity.href}#${mermaid ? `mermaid-${mermaids++}` : ordinal++}`;
    if (element.hasAttribute("data-bb-spec-drawn")) continue;
    // A Mermaid element the page's own script already drew (it holds an <svg>) stays as it is.
    if (mermaid && (element.querySelector("svg") || !element.textContent?.trim())) continue;
    element.setAttribute("data-bb-spec-drawn", "");
    const code = mermaid ? mermaidSpec(element) : unescapeSpec(element.textContent ?? "");
    // The diagram takes the place of the Mermaid text.
    if (mermaid) (element as HTMLElement).hidden = true;
    const index = count;
    const box = doc.createElement("div");
    box.className = "bb-spec";
    element.after(box);
    const shadow = box.attachShadow({ mode: "open" });
    const style = doc.createElement("style");
    style.textContent = css;
    // The plugin CSS is scoped to [data-bb-plugin=pages], the way BB scopes it in the app.
    const root = doc.createElement("div");
    root.setAttribute("data-bb-plugin-root", "");
    root.setAttribute("data-bb-plugin", "pages");
    shadow.append(style, root);
    createRoot(root).render(<SpecBlock code={code} host={{ ...host, blockKey, appsReady: element.getAttribute(APP_READY_ATTRIBUTE) !== "false" }} tools={tools} onError={onError ? (errors) => onError(errors, index) : undefined} />);
    count += 1;
  }
  return count;
}
