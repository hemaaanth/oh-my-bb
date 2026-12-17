// Compiles and mounts sandboxed React TSX apps lazily so Sucrase + the MIT React runtime
// remain outside the initial entry chunk of Pages.
import { useEffect, useState } from "react";
import { useHost } from "../spec/host.js";
import { useAnimationsOff } from "../spec/motion.js";
import { focusRing } from "../ui.js";
import type { TsxDocumentResult } from "./tsxDocument.js";

export interface TsxAppProps {
  code: string;
  name?: string;
  ready: boolean;
  stateKey: string;
  persist?: boolean;
}

export function TsxApp({ code, name, ready, stateKey, persist = false }: TsxAppProps) {
  const host = useHost();
  const motionOff = useAnimationsOff();
  const [compiled, setCompiled] = useState<{ key: string; result: TsxDocumentResult } | null>(null);

  useEffect(() => {
    if (!ready) {
      setCompiled(null);
      return;
    }
    let cancelled = false;
    const key = `${code}\u0000${name ?? ""}`;
    void import("./tsxDocument.js")
      .then(({ buildTsxAppHtml }) => {
        if (!cancelled) setCompiled({ key, result: buildTsxAppHtml(code, name) });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setCompiled({
            key,
            result: { ok: false, error: error instanceof Error ? error.message : "Failed to load React TSX compiler." },
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [code, name, ready]);

  if (!ready) {
    return (
      <div role="status" className="flex items-center gap-2 rounded-md border border-border bg-surface-recessed p-3 text-sm text-muted-foreground">
        <span className={`size-2 rounded-full bg-primary ${motionOff ? "" : "animate-pulse"}`} />
        Building React app…
      </div>
    );
  }

  const currentKey = `${code}\u0000${name ?? ""}`;
  if (!compiled || compiled.key !== currentKey) {
    return (
      <div role="status" className="flex items-center gap-2 rounded-md border border-border bg-surface-recessed p-3 text-sm text-muted-foreground">
        Loading React sandbox…
      </div>
    );
  }

  if (!compiled.result.ok) {
    const loc = compiled.result.line ? ` (line ${compiled.result.line}${compiled.result.column ? `:${compiled.result.column}` : ""})` : "";
    return (
      <div role="alert" className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
        <div className="font-medium">TSX compile error{loc}</div>
        <p className="m-0 whitespace-pre-wrap break-words text-foreground">{compiled.result.error}</p>
        <details className="min-w-0 text-muted-foreground">
          <summary className={`w-fit cursor-pointer ${focusRing}`}>Source</summary>
          <div className="mt-2">
            <host.SourceCode content={code} path="app.tsx" />
          </div>
        </details>
      </div>
    );
  }

  return (
    <host.App
      html={compiled.result.html}
      ready={ready}
      stateKey={stateKey}
      persist={persist}
      sourceCode={code}
      sourcePath="app.tsx"
      titleOverride={name || compiled.result.title}
    />
  );
}
