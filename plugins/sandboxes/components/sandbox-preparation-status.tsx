import { useEffect, useState } from "react";
import { experimental_showErrorToast, useRpc } from "@get-bb/plugin-sdk/app";
import type { sandboxRpcContract } from "../src/contract.js";
import { Button } from "./ui/button.js";

const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface PreparationView {
  state: "not-required" | "pending" | "running" | "ready" | "not-ready" | "failed" | "unknown";
  jobId: string | null;
  reason: string | null;
  retryable: boolean;
  sourceVersion?: 1;
}

export function SandboxPreparationStatus({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<PreparationView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void rpc.call("projectPreparationStatus", { threadId }).then(
      (next) => { if (active) setView(next); },
      (failure) => { if (active) setError(failureText(failure)); },
    );
    return () => { active = false; };
  }, [rpc, threadId]);
  if (!error && (!view || view.state === "ready" || view.state === "not-required")) return null;
  const act = async (retry: boolean) => {
    setBusy(true); setError("");
    try { setView(await rpc.call(retry ? "retryProjectPreparation" : "reconcileProjectPreparation", { threadId })); }
    catch (failure) {
      setError(failureText(failure));
      experimental_showErrorToast({
        error: failure,
        fallbackMessage: retry ? "Could not retry project preparation" : "Could not refresh preparation status",
      });
    }
    finally { setBusy(false); }
  };
  return <section className="min-w-0 space-y-2 border-t border-border pt-3">
    <h3 className="text-xs font-medium">Project preparation · {view?.state ?? "unknown"}</h3>
    <p role={error ? "alert" : "status"} className="break-words text-xs text-muted-foreground">{error || view?.reason}</p>
    {view?.state === "unknown" && <p className="text-xs text-muted-foreground">Catalog preparation remains unconfirmed; safe retry is unavailable when it participates. Refresh only observes the same job.</p>}
    <div className="flex flex-wrap gap-2">
      {view?.jobId && <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(false)}>Refresh job status</Button>}
      {view?.sourceVersion === 1 && view.retryable && <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(true)}>Retry preparation</Button>}
    </div>
  </section>;
}
