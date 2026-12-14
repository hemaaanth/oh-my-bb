import { SandboxSizeOptions } from "./components/sandbox-size-options.js";
import { SandboxDesktopDirective } from "./components/sandbox-desktop.js";
import type { AttachmentsView } from "./src/attachment-contract.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  experimental_lazy,
  experimental_showErrorToast,
  experimental_InfoSection as InfoSection,
  experimental_DetailRow as DetailRow,
  experimental_THREAD_INFO_SECTION_GROUPS,
  type ExperimentalThreadInfoProps,
  type PluginMachineProviderInputsProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "./components/ui/button";
import { SandboxPreparationStatus } from "./components/sandbox-preparation-status.js";
import { Input } from "./components/ui/input";
import { Switch } from "./components/ui/switch";
import { Select, SelectTrigger } from "./components/ui/select";
import { Icon } from "./components/ui/icon";
import { sandboxProviderValues, type SandboxProvider } from "./src/backend.js";
import type { sandboxRpcContract } from "./src/contract.js";
import type { SandboxThreadResourcesView } from "./src/manager.js";

const LazyPreferencesSettings = experimental_lazy(() =>
  import("./components/sandbox-settings.js").then((mod) => ({ default: mod.SandboxPreferencesSettings })),
);
const LazyIntegrationSettings = experimental_lazy(() =>
  import("./components/sandbox-settings.js").then((mod) => ({ default: mod.SandboxIntegrationSettings })),
);
const LazyProviderSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.ProviderSettings })),
);
const LazyRuntimeSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.RuntimeSettings })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.MoreSettings })),
);

function providerLabel(provider: SandboxProvider): string {
  return ({
    daytona: "Daytona", modal: "Modal", e2b: "E2B",
    box: "Boat", freestyle: "Freestyle",
  } satisfies Record<SandboxProvider, string>)[provider];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const GIB = 1024 ** 3;

function formatGib(bytes: number | null): string {
  if (bytes === null) return "—";
  const value = bytes / GIB;
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

function SandboxAttachments({ threadId, live }: { threadId: string; live: boolean }) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<AttachmentsView | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setView(await rpc.call("threadAttachments", { threadId })); setError(""); }
    catch (failure) { setError(errorText(failure)); }
  }, [rpc, threadId]);
  useEffect(() => { if (live) void load(); }, [live, load]);
  useRealtime("sandboxes", useCallback(() => { if (live) void load(); }, [live, load]));
  const labels = (ids: string[], options: Array<{ id: string; name: string }>) =>
    ids.length ? ids.map(id => options.find(option => option.id === id)?.name ?? id).join(", ") : "None";
  return <section className="min-w-0 space-y-2 border-t border-border pt-3">
    <h3 className="text-xs font-medium">Existing machine context</h3>
    {view ? <dl className="space-y-2 text-xs">
      <div><dt className="text-muted-foreground">Credential set</dt><dd data-bb-demo-sensitive className="break-words">{view.credentialProfileId === null ? "None" : view.credentials.find(item => item.id === view.credentialProfileId)?.name ?? view.credentialProfileId}</dd></div>
      <div><dt className="text-muted-foreground">Project tools</dt><dd data-bb-demo-sensitive className="break-words">{labels(view.toolIds, view.tools)}</dd></div>
      <div><dt className="text-muted-foreground">Skills</dt><dd data-bb-demo-sensitive className="break-words">{labels(view.skillIds, view.skills)}</dd></div>
      <div><dt className="text-muted-foreground">Agents</dt><dd data-bb-demo-sensitive className="break-words">{labels(view.agentIds, view.agents)}</dd></div>
    </dl> : <p role={error ? "alert" : "status"} className="break-words text-xs text-muted-foreground">{error || "Loading existing context…"}</p>}
    <p className="text-xs text-muted-foreground">Legacy machine selections are read-only during migration. Existing scope is retained. Use the source plugin’s project settings for new runs; do not recreate a machine to change a legacy selection.</p>
  </section>;
}

function SandboxAlwaysOn({ threadId, separated }: { threadId: string; separated: boolean }) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const result = await rpc.call("sandboxAlwaysOn", { threadId });
    setEnabled(result.enabled);
  }, [rpc, threadId]);
  useEffect(() => {
    void load().catch((failure) => setError(errorText(failure)));
  }, [load]);
  useRealtime("sandboxes", useCallback((payload) => {
    if ((payload as { type?: string } | null)?.type === "always-on-changed" && !saving) {
      void load().catch((failure) => setError(errorText(failure)));
    }
  }, [load, saving]));

  if (enabled === null && error === null) return null;
  return (
    <div className={separated ? "space-y-1 border-t border-border pt-3" : "space-y-1"}>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="sandbox-always-on" className="text-xs font-medium">Always on</label>
        <Switch
          id="sandbox-always-on"
          aria-label="Always on"
          checked={enabled ?? false}
          disabled={enabled === null || saving}
          onCheckedChange={(next) => {
            setSaving(true);
            setError(null);
            void rpc.call("setSandboxAlwaysOn", { threadId, enabled: next })
              .then((result) => setEnabled(result.enabled))
              .catch((failure) => {
                setError(errorText(failure));
                experimental_showErrorToast({ error: failure, fallbackMessage: "Could not update Always on" });
                void load().catch(() => undefined);
              })
              .finally(() => setSaving(false));
          }}
        />
      </div>
      {error !== null ? <p role="alert" className="text-[11px] text-destructive">{error}</p> : null}
    </div>
  );
}

function SandboxInfo({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<SandboxThreadResourcesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [cpu, setCpu] = useState("");
  const [memory, setMemory] = useState("");
  const [disk, setDisk] = useState("");

  const latestRequest = useRef(0);
  const load = useCallback(async (refresh: boolean) => {
    const request = ++latestRequest.current;
    try {
      const next = await rpc.call("threadResources", { threadId, refresh });
      if (request !== latestRequest.current) return;
      setView(next);
      setError(null);
    } catch (failure) {
      if (request !== latestRequest.current) return;
      setError(errorText(failure));
      throw failure;
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void load(true).catch(() => undefined);
    return () => { latestRequest.current++; };
  }, [load]);

  // Only sandbox threads have meters worth refreshing, by poll or realtime;
  // everything else costs a single call per thread.
  const managed = view?.managed === true;
  useEffect(() => {
    if (!managed) return;
    const timer = window.setInterval(() => {
      void load(true).catch(() => undefined);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [load, managed]);

  useRealtime(
    "sandboxes",
    useCallback(() => {
      if (!managed) return;
      void load(false).catch(() => undefined);
    }, [load, managed]),
  );

  useEffect(() => {
    if (view?.managed !== true) return;
    const provisioned = view.provisioned;
    setCpu(provisioned?.cpuCores === null || provisioned?.cpuCores === undefined ? "" : String(provisioned.cpuCores));
    setMemory(provisioned?.memoryBytes === null || provisioned?.memoryBytes === undefined ? "" : String(Math.ceil(provisioned.memoryBytes / GIB)));
    setDisk(provisioned?.diskBytes === null || provisioned?.diskBytes === undefined ? "" : String(Math.ceil(provisioned.diskBytes / GIB)));
  }, [view?.managed, view?.provisioned?.cpuCores, view?.provisioned?.memoryBytes, view?.provisioned?.diskBytes]);

  if (view?.managed !== true) {
    return error && view === null ? <InfoSection label="Sandbox"><DetailRow label="Status" icon="AlertTriangle">Unavailable</DetailRow><p data-bb-demo-sensitive role="alert" className="mt-2 text-xs text-destructive">{error}</p></InfoSection> : null;
  }

  const stateLabel = ({ live: "Running", resizing: "Resizing…", sleeping_pending: "Going to sleep…", sleeping: "Sleeping", waking: "Waking…", unavailable: "Unavailable", destroyed: "Destroyed" } as const)[view.state ?? "unavailable"];
  const sample = view.state === "live" && !view.stale && view.sampleError === null ? view.latest : null;
  const memoryTotal = view.provisioned?.memoryBytes ?? sample?.memoryBytes ?? null;
  const diskTotal = view.provisioned?.diskBytes ?? sample?.diskBytes ?? null;
  const cores = view.provisioned?.cpuCores ?? sample?.cpuCores ?? null;
  const cpuText = [sample?.cpuUsagePercent == null ? null : `${sample.cpuUsagePercent.toFixed(0)}%`, cores === null ? null : `${cores} ${cores === 1 ? "core" : "cores"}`].filter(Boolean).join(" · ") || "—";
  const currentCpu = view.provisioned?.cpuCores;
  const currentMemory = view.provisioned?.memoryBytes;
  const currentDisk = view.provisioned?.diskBytes;
  const cpuValue = Number(cpu);
  const memoryBytes = Number(memory) * GIB;
  const diskBytes = Number(disk) * GIB;
  const needsStop =
    (Number.isFinite(cpuValue) && currentCpu !== null && currentCpu !== undefined && cpuValue < currentCpu) ||
    (Number.isFinite(memoryBytes) && currentMemory !== null && currentMemory !== undefined && memoryBytes < currentMemory) ||
    (Number.isFinite(diskBytes) && currentDisk !== null && currentDisk !== undefined && diskBytes !== currentDisk);
  const diskShrinks = Number.isFinite(diskBytes) && currentDisk !== null && currentDisk !== undefined && diskBytes < currentDisk;
  const hasChanges =
    (Number.isFinite(cpuValue) && currentCpu !== null && currentCpu !== undefined && cpuValue !== currentCpu) ||
    (Number.isFinite(memoryBytes) && currentMemory !== null && currentMemory !== undefined && memoryBytes !== currentMemory) ||
    (Number.isFinite(diskBytes) && currentDisk !== null && currentDisk !== undefined && diskBytes !== currentDisk);

  const submitResize = async () => {
    if (view.sandboxId === null) return;
    if (needsStop && !confirmStop) {
      setConfirmStop(true);
      return;
    }
    setResizing(true);
    setError(null);
    try {
      const result = await rpc.call("resizeSandbox", {
        sandboxId: view.sandboxId,
        ...(Number.isFinite(cpuValue) && cpuValue > 0 ? { cpuCores: cpuValue } : {}),
        ...(Number.isFinite(memoryBytes) && memoryBytes > 0 ? { memoryBytes } : {}),
        ...(Number.isFinite(diskBytes) && diskBytes > 0 ? { diskBytes } : {}),
      });
      if (!result.supported) setError(result.reason ?? "This provider cannot resize the existing sandbox");
      await load(true);
      setConfirmStop(false);
    } catch (failure) {
      setError(errorText(failure));
      experimental_showErrorToast({ error: failure, fallbackMessage: "Could not resize sandbox" });
    } finally {
      setResizing(false);
    }
  };


  return <InfoSection label="Sandbox" trailing={<Button size="icon" variant="ghost" className="size-6" aria-label="Refresh sandbox status" onClick={() => { void load(true).catch(() => undefined); }}><Icon name="RotateCcw" className="size-3.5" /></Button>}>
    <div className="space-y-3 text-sm">
      <DetailRow label="Status" icon={view.state === "unavailable" || view.state === "destroyed" ? "AlertTriangle" : "Laptop"}>{stateLabel}</DetailRow>
      {view.provider ? <DetailRow label="Provider" icon="Cloud">{providerLabel(view.provider)}</DetailRow> : null}
      <DetailRow label="CPU" icon="Cpu"><span className="tabular-nums">{cpuText}</span></DetailRow>
      <DetailRow label="RAM" icon="Memory"><span className="tabular-nums">{formatGib(sample?.memoryUsageBytes ?? null)} / {formatGib(memoryTotal)} GiB</span></DetailRow>
      <DetailRow label="Disk" icon="HardDrive"><span className="tabular-nums">{formatGib(sample?.diskUsageBytes ?? null)} / {formatGib(diskTotal)} GiB</span></DetailRow>
    </div>
    {view.stale && view.state === "live" ? <p role="status" className="mt-2 text-xs text-muted-foreground">Resource measurements are stale.</p> : null}
    {view.sampleError ? <p data-bb-demo-sensitive role="status" className="mt-2 text-xs text-muted-foreground">Resource measurements unavailable: {view.sampleError}</p> : null}
    {view.assessment?.state === "underprovisioned" ? <p role="status" className="mt-2 text-xs text-warning">This sandbox is under resource pressure.</p> : null}
    {error ? <p data-bb-demo-sensitive role="alert" className="mt-2 text-xs text-destructive">{error}</p> : null}
    <SandboxPreparationStatus threadId={threadId} />
    <details className="mt-3 text-xs">
      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Manage sandbox</summary>
      <div className="space-y-3 pt-3">
        {view.provider !== "modal" ? <SandboxAlwaysOn threadId={threadId} separated={false} /> : null}
        {view.state === "live" ? <SandboxAttachments threadId={threadId} live /> : null}
        {view.capability === "supported" ? (
          <div className="space-y-2.5 border-t border-border pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium">Resize</div>
              {needsStop ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-[10px] text-warning">
                  <Icon name="RotateCcw" className="size-3" />
                  Restarts sandbox
                </span>
              ) : null}
            </div>
            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1 text-[11px] text-muted-foreground">CPU<Input aria-label="CPU cores" type="number" min="1" value={cpu} onChange={(event) => { setCpu(event.target.value); setConfirmStop(false); }} /></label>
              <label className="space-y-1 text-[11px] text-muted-foreground">RAM<Input aria-label="RAM GiB" type="number" min="1" value={memory} onChange={(event) => { setMemory(event.target.value); setConfirmStop(false); }} /></label>
              <label className="space-y-1 text-[11px] text-muted-foreground">Disk<Input aria-label="Disk GiB" type="number" min={currentDisk === null || currentDisk === undefined ? "1" : String(Math.ceil(currentDisk / GIB))} value={disk} onChange={(event) => { setDisk(event.target.value); setConfirmStop(false); }} /></label>
            </div>
            {diskShrinks ? <p role="alert" className="text-[11px] text-destructive">Disk can only grow · minimum {formatGib(currentDisk ?? null)} GiB</p> : null}
            {error !== null ? <p role="alert" className="text-[11px] text-destructive">{error}</p> : null}
            <Button type="button" size="sm" className="w-full" disabled={resizing || diskShrinks || !hasChanges} onClick={() => void submitResize()}>
              {resizing ? "Resizing…" : confirmStop ? "Confirm restart" : !hasChanges ? "Current size" : needsStop ? "Review resize" : "Resize"}
            </Button>
          </div>
        ) : null}

      </div>
    </details>
  </InfoSection>;
}

function SandboxInfoSection({ threadId }: ExperimentalThreadInfoProps) {
  return <SandboxInfo key={threadId} threadId={threadId} />;
}

/** Machine size (S/M/L/XL) picker shown in the native New Thread composer. */
const SIZE_DEFAULT = "__default__";
function SandboxSizeInputs({ value, onChange }: PluginMachineProviderInputsProps) {
  const current =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? ((value as { size?: unknown }).size ?? null)
      : null;
  const selected = typeof current === "string" ? current : SIZE_DEFAULT;
  return (
    <Select
      value={selected}
      onValueChange={(next) => {
        onChange(
          next === SIZE_DEFAULT
            ? { status: "ready", value: {} }
            : { status: "ready", value: { size: next } },
        );
      }}
    >
      <SelectTrigger
        aria-label="Machine size"
        className="h-auto w-auto gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-sm font-normal text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground focus:ring-0"
      >
        <div className="inline-flex items-center gap-1.5">
          <Icon name="Cpu" className="size-3.5 shrink-0" />
          {selected === SIZE_DEFAULT ? "Default size" : `Size ${selected}`}
        </div>
      </SelectTrigger>
      <SandboxSizeOptions projectDefault />
    </Select>
  );
}

export default definePluginApp((app) => {
  for (const [id, component] of [
    ["preferences", LazyPreferencesSettings], ["providers", LazyProviderSettings],
    ["runtime-images", LazyRuntimeSettings], ["oh-my-bb", LazyIntegrationSettings], ["more", LazyMoreSettings],
  ] as const) app.slots.settingsSection({ id, component });
  app.slots.experimental_threadInfoSection({
    id: "sandbox",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: -10,
    component: SandboxInfoSection,
  });
  app.slots.messageDirective({ id: "sandbox-desktop", component: SandboxDesktopDirective });
  // Manual size override in the composer for every sandbox provider. Leaving it
  // on "Project default" applies the project's pinned size (resolved server-side).
  for (const provider of sandboxProviderValues) {
    app.slots.experimental_machineProviderInputs({
      machineProviderId: `sandbox-${provider}`,
      component: SandboxSizeInputs,
    });
  }
});
