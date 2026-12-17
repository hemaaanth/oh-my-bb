import { useState } from "react";
import type { ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import { UUID, relativeFile } from "./directives.js";
import { Library } from "./Library.js";
import { LiveFileView, PageView } from "./PageView.js";
import { SpecPanelView } from "./SpecFence.js";

/** Panel params are untrusted: `{ pageId, versionId? }`, `{ threadId, source, file }`, `{ specCode, ... }`, or none for the library. */
export function ThreadPanel({ threadId: panelThreadId, params }: ExperimentalThreadActionTabProps) {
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
