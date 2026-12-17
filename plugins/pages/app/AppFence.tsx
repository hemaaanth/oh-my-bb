import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { TSX_APP_LANGUAGES } from "../render/spec-baked.js";
import { HostContext } from "./spec/host.js";
import { useBbHost } from "./specHost.js";
import { NativeApp } from "./apps/NativeApp.js";
import { TsxApp } from "./apps/TsxApp.js";

/** Only a closed fence executes scripts or compiles TSX. Streaming shows an inert preview or status. */
export function AppFence({ code, language, status, index, message, Original }: ExperimentalCodeFenceRendererProps) {
  const stateKey = `bb.pages.app:${message.id}#${language}#${index}`;
  const host = useBbHost("chat", { threadId: message.threadId, blockKey: stateKey, appsReady: status === "closed" });
  if (status === "unclosed" || (!code.trim() && status !== "streaming")) return <Original />;
  const isTsx = (TSX_APP_LANGUAGES as readonly string[]).includes(language);
  return <HostContext.Provider value={host}><div className="my-2 min-w-0">{isTsx ? <TsxApp code={code} ready={status === "closed"} stateKey={stateKey} persist /> : <NativeApp html={code} ready={status === "closed"} stateKey={stateKey} />}</div></HostContext.Provider>;
}
