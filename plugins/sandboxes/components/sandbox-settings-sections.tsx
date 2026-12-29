import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_showErrorToast,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { imageTools, defaultImageTools, type ImageRecipe } from "../src/image-tools.js";
import { boatMachineClasses } from "../src/size-tiers.js";
import { sandboxProviderValues, type SandboxProvider } from "../src/backend.js";
import type {
  SandboxUpgradeJobView,
  VersionAuditView,
  sandboxRpcContract,
} from "../src/contract.js";
import type { SandboxImageRecord } from "../src/store.js";
import { ImagePackageTags } from "./image-package-tags.js";
import { SettingsDialog } from "./settings-dialog.js";
import { ActivityMotion } from "./ui/activity-motion";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";

function providerLabel(provider: SandboxProvider): string {
  return ({
    daytona: "Daytona", modal: "Modal", e2b: "E2B",
    box: "Boat", freestyle: "Freestyle",
  } satisfies Record<SandboxProvider, string>)[provider];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ProviderSettingsView {
  provider: SandboxProvider;
  enabled: boolean;
  configured: boolean;
  credentialsConfigured: boolean;
  credentialCheck: "missing" | "unchecked" | "valid" | "invalid";
  apiUrl: string;
  target: string;
  sandboxClass: string;
  appName: string;
  vmRuntime: boolean;
  machineClass: string;
  environment: string;
  cpu: string;
  memory: string;
  storage: string;
  persistence: string;
  snapshotId: string;
  supportsImages: boolean;
  artifactName: string | null;
}

interface DaytonaCapacityPool {
  regionId: string;
  regionName: string;
  regionType: string;
  sandboxClass: "container" | "linux-vm" | "windows";
  totalCpu: number;
  usedCpu: number;
  totalMemoryGiB: number;
  usedMemoryGiB: number;
  totalDiskGiB: number;
  usedDiskGiB: number;
  maxCpuPerSandbox: number | null;
  maxMemoryGiBPerSandbox: number | null;
  maxDiskGiBPerSandbox: number | null;
  maxLifespanMinutes: number | null;
}

interface DaytonaCapacityView {
  organizationId: string;
  pools: DaytonaCapacityPool[];
  refreshedAt: number;
}

type SandboxImageProvider = "daytona" | "modal" | "e2b" | "box";

interface ImageSettingsView {
  recipe: ImageRecipe;
  repository: string;
  platform: string;
  registryUsernameConfigured: boolean;
  registryTokenConfigured: boolean;
  extraPackages: string[];
  providers: {
    provider: SandboxImageProvider;
    credentialsConfigured: boolean;
    activeName: string | null;
    images: Array<SandboxImageRecord & { browserProvenance?: "verified" | "unknown" | "incompatible" }>;
  }[];
}

function isImageBuildProgress(value: unknown): value is {
  provider: SandboxImageProvider | null;
  phase: "building" | "ready" | "error";
  message: string;
} {
  if (typeof value !== "object" || value === null) return false;
  const provider = Reflect.get(value, "provider");
  const phase = Reflect.get(value, "phase");
  const message = Reflect.get(value, "message");
  return (
    (provider === null ||
      provider === "daytona" ||
      provider === "modal" ||
      provider === "e2b" ||
      provider === "box") &&
    (phase === "building" || phase === "ready" || phase === "error") &&
    typeof message === "string"
  );
}

function providerLifecycleNote(provider: SandboxProvider): string {
  if (provider === "modal") {
    return "Runs for up to 24 hours; idle sleep does not apply.";
  }
  if (provider === "box") return "Sleeps on idle and saves disk. The running deadline renews automatically.";
  if (provider === "freestyle") return "Pauses on idle. Disk retention depends on the selected persistence mode.";
  return provider === "daytona"
    ? "Sleeps on idle and wakes on the next message."
    : "Pauses on idle and resumes on demand.";
}

function ProviderSettingsCard({ provider }: { provider: SandboxProvider }) {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<ProviderSettingsView | null>(null);
  const [vmRuntimeDraft, setVmRuntimeDraft] = useState(false);
  const [apiUrlDraft, setApiUrlDraft] = useState("");
  const [targetDraft, setTargetDraft] = useState("");
  const [sandboxClassDraft, setSandboxClassDraft] = useState<
    "container" | "linux-vm" | "windows"
  >("container");
  const [appNameDraft, setAppNameDraft] = useState("bb-sandboxes");
  const [machineClassDraft, setMachineClassDraft] = useState("default");
  const [environmentDraft, setEnvironmentDraft] = useState("base");
  const [cpuDraft, setCpuDraft] = useState("4");
  const [memoryDraft, setMemoryDraft] = useState("8");
  const [storageDraft, setStorageDraft] = useState("20");
  const [persistenceDraft, setPersistenceDraft] = useState<"sticky" | "persistent">("sticky");
  const [snapshotIdDraft, setSnapshotIdDraft] = useState("");
  const [savingConfiguration, setSavingConfiguration] = useState(false);
  const [capacity, setCapacity] = useState<DaytonaCapacityView | null>(null);
  const [loadingCapacity, setLoadingCapacity] = useState(false);
  const [capacityError, setCapacityError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dirty = useRef(false);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    const result = await rpc.call("providerSettings", null);
    if (id !== request.current) return;
    const next = result.providers.find((item) => item.provider === provider);
    if (next === undefined)
      throw new Error(`${providerLabel(provider)} is unavailable`);
    setView(next);
    if (dirty.current) return;
    setApiUrlDraft(next.apiUrl);
    setTargetDraft(next.target);
    setAppNameDraft(next.appName || "bb-sandboxes");
    setSandboxClassDraft(
      next.sandboxClass === "linux-vm"
        ? "linux-vm"
        : next.sandboxClass === "windows"
          ? "windows"
          : "container",
    );
    setVmRuntimeDraft(next.vmRuntime);
    setMachineClassDraft(next.machineClass || "default");
    setEnvironmentDraft(next.environment || "base");
    setCpuDraft(next.cpu || "4");
    setMemoryDraft(next.memory || "8");
    setStorageDraft(next.storage || "20");
    setPersistenceDraft(next.persistence === "persistent" ? "persistent" : "sticky");
    setSnapshotIdDraft(next.snapshotId);
  }, [provider, rpc]);

  const refreshCapacity = useCallback(async () => {
    if (provider !== "daytona") return;
    setLoadingCapacity(true);
    setCapacityError(null);
    try {
      setCapacity(await rpc.call("daytonaCapacity", null));
    } catch (failure) {
      setCapacityError(errorText(failure));
      experimental_showErrorToast({
        error: failure,
        fallbackMessage: "Could not refresh Daytona capacity",
      });
    } finally {
      setLoadingCapacity(false);
    }
  }, [provider, rpc]);

  useEffect(() => {
    void load().catch((failure: unknown) => setError(errorText(failure)));
  }, [load]);

  useRealtime(
    "sandbox-provider-settings",
    useCallback(() => {
      void load().catch(() => undefined);
    }, [load]),
  );

  if (view === null) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        {error ? <span role="alert">{error}</span> : <><ActivityMotion motion="spin" icon="Spinner" className="size-4" aria-hidden />Loading {providerLabel(provider)} settings</>}
      </div>
    );
  }

  if (view.credentialCheck !== "valid") return <p role="status" className="text-sm text-muted-foreground">Check this provider’s connection in the provider list before editing its settings.</p>;

  const saveConfiguration = async () => {
    setSavingConfiguration(true);
    request.current++;
    setError(null);
    try {
      const next =
        provider === "daytona"
          ? await rpc.call("updateProviderConfiguration", {
              provider,
              apiUrl: apiUrlDraft,
              target: targetDraft,
              sandboxClass: sandboxClassDraft,
            })
          : provider === "modal"
            ? await rpc.call("updateProviderConfiguration", {
                provider,
                appName: appNameDraft,
                vmRuntime: vmRuntimeDraft,
              })
            : provider === "e2b"
              ? await rpc.call("updateProviderConfiguration", {
                  provider,
                })
              : provider === "box"
                ? await rpc.call("updateProviderConfiguration", {
                    provider,
                    machineClass: boatMachineClasses.find(value => value === machineClassDraft) ?? "default",
                    environment: environmentDraft,
                    snapshotId: snapshotIdDraft,
                  })
                : await rpc.call("updateProviderConfiguration", {
                    provider, cpu: cpuDraft, memory: memoryDraft, storage: storageDraft,
                    persistence: persistenceDraft, snapshotId: snapshotIdDraft,
                  });
      setView(next);
      dirty.current = false;
    } catch (failure) {
      setError(errorText(failure));
      experimental_showErrorToast({
        error: failure,
        fallbackMessage: `Could not save ${providerLabel(provider)} settings`,
      });
    } finally {
      setSavingConfiguration(false);
    }
  };

  const selectedCapacityPool =
    capacity?.pools.find(
      (pool) =>
        pool.regionId === targetDraft &&
        pool.sandboxClass === sandboxClassDraft,
    ) ?? null;

  return (
    <section className="min-w-0">
      <fieldset disabled={savingConfiguration} onChange={() => { dirty.current = true; }} className="min-w-0 space-y-4 py-1">
      <>
          <div className="space-y-3">
            <div className="@container grid min-w-0 grid-cols-1 gap-3">
              {provider === "box" ? (
                <>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Machine class</span>
                    <Select value={machineClassDraft} onValueChange={value => { dirty.current = true; setMachineClassDraft(value); }}>
                      <SelectTrigger aria-label="Machine class"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">Use default size</SelectItem>
                        <SelectItem value="small">Small (S)</SelectItem>
                        <SelectItem value="large">Large (L)</SelectItem>
                        <SelectItem value="xlarge">Extra large (XL)</SelectItem>
                      </SelectContent>
                    </Select>
                    <span className="block">Project and thread sizes override this setting. L and XL require an eligible Boat plan.</span>
                  </label>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Environment</span>
                    <Input value={environmentDraft} onChange={(event) => setEnvironmentDraft(event.target.value)} />
                  </label>
                </>
              ) : null}
              {provider === "freestyle" ? (
                <>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>CPU {"cores"}</span>
                    <Input value={cpuDraft} onChange={(event) => setCpuDraft(event.target.value)} />
                  </label>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Memory {"(GB)"}</span>
                    <Input value={memoryDraft} onChange={(event) => setMemoryDraft(event.target.value)} />
                  </label>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Storage {"(GB)"}</span>
                    <Input value={storageDraft} onChange={(event) => setStorageDraft(event.target.value)} />
                  </label>
                </>
              ) : null}
              {provider === "freestyle" ? (
                <>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Persistence mode</span>
                    <Select
                      value={persistenceDraft}
                      onValueChange={(value) => { dirty.current = true; setPersistenceDraft(value === "persistent" ? "persistent" : "sticky"); }}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="sticky">Sticky — plan-default retention; may be deleted while idle</SelectItem>
                        <SelectItem value="persistent">Persistent — retained until archive; uncapped retention required</SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                </>
              ) : null}
              {provider === "freestyle" ? (
                <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                  <span>Base snapshot <span className="opacity-70">(optional)</span></span>
                  <Input aria-label="Base snapshot" value={snapshotIdDraft} placeholder="Provider default" onChange={(event) => setSnapshotIdDraft(event.target.value)} />
                  <span>Saved snapshot name or ID. Leave blank for the provider's default image. Used only for new machines.</span>
                </label>
              ) : null}
              {provider === "daytona" ? (
                <>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>API URL <span className="opacity-70">(optional)</span></span>
                    <Input value={apiUrlDraft} onChange={(event) => setApiUrlDraft(event.target.value)} />
                  </label>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>Capacity pool</span>
                    <Select
                      value={
                        targetDraft
                          ? `${targetDraft}|${sandboxClassDraft}`
                          : undefined
                      }
                      onValueChange={(value) => {
                        dirty.current = true;
                        const [regionId, sandboxClass] = value.split("|");
                        setTargetDraft(regionId ?? "");
                        setSandboxClassDraft(
                          sandboxClass === "linux-vm"
                            ? "linux-vm"
                            : sandboxClass === "windows"
                              ? "windows"
                              : "container",
                        );
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue
                          placeholder={
                            loadingCapacity
                              ? "Loading capacity…"
                              : "Select a region and machine class"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {targetDraft && !capacity?.pools.some(pool => pool.regionId === targetDraft && pool.sandboxClass === sandboxClassDraft) ?
                          <SelectItem value={`${targetDraft}|${sandboxClassDraft}`}>{targetDraft} · {sandboxClassDraft} (saved)</SelectItem> : null}
                        {capacity?.pools.map((pool) => (
                          <SelectItem
                            key={`${pool.regionId}|${pool.sandboxClass}`}
                            value={`${pool.regionId}|${pool.sandboxClass}`}
                          >
                            {pool.regionName} · {pool.sandboxClass} ·{" "}
                            {pool.totalCpu - pool.usedCpu} cores available
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                </>
              ) : null}
              {provider === "modal" ? (
                <>
                  <label className="block min-w-0 space-y-1 text-xs text-muted-foreground">
                    <span>App name</span>
                    <Input value={appNameDraft} onChange={(event) => setAppNameDraft(event.target.value)} />
                  </label>
                  <label className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
                    <span className="min-w-0">
                      <span className="block text-foreground">Modal VM runtime</span>
                      Modal's default gVisor runtime cannot run a Docker daemon. The full-VM runtime is Modal's recommended way to run Docker in a sandbox.
                    </span>
                    <Switch
                      checked={vmRuntimeDraft}
                      aria-label="Modal VM runtime"
                      onCheckedChange={(value) => { dirty.current = true; setVmRuntimeDraft(value); }}
                    />
                  </label>
                </>
              ) : null}
            </div>
            {provider === "daytona" ? (
              <div className="space-y-2 rounded-md bg-muted/35 p-3 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium text-foreground">
                    Live capacity
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={loadingCapacity || !view.credentialsConfigured}
                    onClick={() => void refreshCapacity()}
                  >
                    {loadingCapacity ? "Refreshing…" : "Refresh"}
                  </Button>
                </div>
                {selectedCapacityPool === null ? (
                  <p className="text-muted-foreground">
                    Select a pool to inspect its aggregate quota and per-sandbox
                    maximums.
                  </p>
                ) : (
                  <div className="grid gap-2 @md:grid-cols-3">
                    <div>
                      <div className="text-muted-foreground">CPU</div>
                      <div className="font-medium text-foreground">
                        {selectedCapacityPool.usedCpu}/
                        {selectedCapacityPool.totalCpu} cores used
                      </div>
                      <div className="text-muted-foreground">
                        Max {selectedCapacityPool.maxCpuPerSandbox ?? "—"} per
                        sandbox
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Memory</div>
                      <div className="font-medium text-foreground">
                        {selectedCapacityPool.usedMemoryGiB}/
                        {selectedCapacityPool.totalMemoryGiB} GiB used
                      </div>
                      <div className="text-muted-foreground">
                        Max{" "}
                        {selectedCapacityPool.maxMemoryGiBPerSandbox ?? "—"} GiB
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Disk</div>
                      <div className="font-medium text-foreground">
                        {selectedCapacityPool.usedDiskGiB}/
                        {selectedCapacityPool.totalDiskGiB} GiB used
                      </div>
                      <div className="text-muted-foreground">
                        Max {selectedCapacityPool.maxDiskGiBPerSandbox ?? "—"}{" "}
                        GiB
                      </div>
                    </div>
                  </div>
                )}
                {capacityError !== null ? (
                  <p role="alert" className="text-destructive">
                    {capacityError}
                  </p>
                ) : null}
              </div>
            ) : null}
            <Button type="button" size="sm" variant="outline" disabled={savingConfiguration} onClick={() => void saveConfiguration()}>
              {savingConfiguration ? "Saving…" : `Save ${providerLabel(provider)} settings`}
            </Button>
          </div>

          <div className="grid gap-3 rounded-md bg-muted/35 p-3 text-xs @md:grid-cols-2">
            <div>
              <div className="text-muted-foreground">Credentials</div>
              <div className="mt-1 font-medium text-foreground">{view.credentialsConfigured ? "Configured" : "Not configured"}</div>
            </div>
            <div className="min-w-0">
              <div className="text-muted-foreground">Active image</div>
              <div className="mt-1 truncate font-mono text-foreground">
                {view.supportsImages ? (view.artifactName ?? "Not generated") : (view.snapshotId || "Bootstrapped at launch")}
              </div>
            </div>
          </div>

      </>

      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      </fieldset>
    </section>
  );
}

function SandboxImageCard() {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [view, setView] = useState<ImageSettingsView | null>(null);
  const [repository, setRepository] = useState("");
  const [platform, setPlatform] = useState("linux/amd64");
  const [packages, setPackages] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [dockerfile, setDockerfile] = useState("");
  const [saving, setSaving] = useState(false);
  const [jobId, setJobId] = useState<string | null>(() => window.sessionStorage.getItem("sandboxes:image-build"));
  const [building, setBuilding] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const dirty = useRef(false), request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await rpc.call("imageSettings", null);
      if (id !== request.current || dirty.current) return;
      setView(next); setRepository(next.repository); setPlatform(next.platform || "linux/amd64"); setPackages(next.extraPackages); setSelected(next.recipe.tools); setDockerfile(next.recipe.dockerfile ?? ""); setError("");
    } catch (failure) { if (id === request.current) setError(errorText(failure)); }
  }, [rpc]);
  useEffect(() => { void load(); return () => { request.current++; }; }, [load]);
  useRealtime("sandbox-provider-settings", useCallback(() => { void load(); }, [load]));
  useRealtime("sandbox-image-builds", useCallback(payload => {
    if (isImageBuildProgress(payload)) setMessage(payload.message);
  }, []));
  const edit = (change: () => void) => { dirty.current = true; change(); };
  const save = async () => {
    if (!view) return;
    setSaving(true); setError(""); request.current++;
    try {
      const next = await rpc.call("updateImageConfiguration", { repository, platform, packages, recipe: { revision: view.recipe.revision, tools: selected as ImageRecipe["tools"], dockerfile } });
      setView(next); setSelected(next.recipe.tools); setPackages(next.extraPackages); dirty.current = false; setMessage("Image settings saved.");
    } catch (failure) {
      setError(errorText(failure));
      experimental_showErrorToast({ error: failure, fallbackMessage: "Could not save image settings" });
    }
    finally { setSaving(false); }
  };
  useEffect(() => {
    if (!jobId) return;
    let active = true, cursor = 0;
    let timer: ReturnType<typeof setTimeout>;
    setBuilding(true);
    const observe = async () => {
      try {
        const status = await rpc.call("imageBuildStatus", { id: jobId, cursor });
        if (!active) return;
        cursor = status.cursor;
        if (status.progress.length) setMessage(status.progress.at(-1) ?? "Building…");
        if (status.state === "running") { timer = setTimeout(() => void observe(), 2000); return; }
        window.sessionStorage.removeItem("sandboxes:image-build"); setJobId(null); setBuilding(false);
        if (status.state === "error") setError(status.error ?? "Image build failed");
        else { setMessage(`Built image ${status.pinnedReference ?? ""}`); if (status.registrationErrors.length) setError(status.registrationErrors.join("; ")); await load(); }
      } catch (failure) {
        if (!active) return;
        setBuilding(false); setError(`${errorText(failure)}. Check the existing build before starting another.`);
        // Keep the job ID. Reopening observes it; it never starts a replacement.
      }
    };
    void observe();
    return () => { active = false; clearTimeout(timer); };
  }, [rpc, jobId, load]);
  const build = async () => {
    setBuilding(true); setError(""); setMessage("Preparing image build…");
    try { const job = await rpc.call("startImageBuild", {}); window.sessionStorage.setItem("sandboxes:image-build", job.id); setJobId(job.id); }
    catch (failure) {
      setError(errorText(failure));
      experimental_showErrorToast({ error: failure, fallbackMessage: "Could not start image build" });
      setBuilding(false);
    }
  };
  const groups = [...new Set(imageTools.map(tool => tool.category))];
  return <section className="@container min-w-0 space-y-4">
    {!view ? <p role={error ? "alert" : "status"} className="text-sm">{error || "Loading image settings…"}</p> : <>
      <p className="text-xs text-muted-foreground">Builds run with Docker on this BB server and push to your image registry. No GitHub repository is needed.</p>
      <fieldset disabled={saving || building} className="min-w-0 space-y-4">
        <label className="block min-w-0 space-y-1 text-sm"><span>Image registry repository</span><Input aria-label="Image registry repository" value={repository} placeholder="ghcr.io/your-account/bb-sandbox" onChange={event => edit(() => setRepository(event.target.value))} /><span className="block text-xs text-muted-foreground">Where the built image is stored. Add its credentials in Configuration.</span></label>
        <label className="block min-w-0 space-y-1 text-sm"><span>Platform</span><Select value={platform} onValueChange={value => edit(() => setPlatform(value))}><SelectTrigger aria-label="Image platform"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="linux/amd64">Linux · x86-64</SelectItem><SelectItem value="linux/arm64">Linux · ARM64</SelectItem></SelectContent></Select></label>
        <div className="space-y-2"><h3 className="text-sm font-medium">Image contents</h3><p className="text-xs text-muted-foreground">Required: Node.js, BB host, Git, SSH, the trusted browser and desktop, and connection helpers.</p><p className="text-xs text-muted-foreground">Choose the optional tools below. Existing machines keep their installed tools until replaced.</p></div>
        <details className="min-w-0 space-y-3"><summary className="cursor-pointer text-sm">Included tools</summary><div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => edit(() => setSelected([...defaultImageTools]))}>General defaults</Button><Button size="sm" variant="outline" onClick={() => edit(() => setSelected([]))}>Required only</Button></div>
        <Input aria-label="Find image tools" placeholder="Find tools…" value={filter} onChange={event => setFilter(event.target.value)} />
        {groups.filter(category => imageTools.some(tool => tool.category === category && `${tool.label} ${tool.category}`.toLowerCase().includes(filter.toLowerCase()))).map(category => <div key={category} className="min-w-0 space-y-2"><h4 className="text-xs font-medium text-muted-foreground">{category}</h4><div className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 @sm:grid-cols-2">{imageTools.filter(tool => !["fx-acp", "prime-agent-acp"].includes(tool.id) && tool.category === category && `${tool.label} ${tool.category}`.toLowerCase().includes(filter.toLowerCase())).map(tool => {
          const neededBy = imageTools.filter(other => !["fx-acp", "prime-agent-acp"].includes(other.id) && selected.includes(other.id) && (other.requires as readonly string[]).includes(tool.id));
          const canBeRequired = imageTools.some(other => (other.requires as readonly string[]).includes(tool.id));
          return <label key={tool.id} className="flex min-w-0 items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-current" aria-label={tool.label} checked={selected.includes(tool.id)} disabled={neededBy.length > 0} onChange={event => edit(() => { const next = new Set(selected); if (event.target.checked) { next.add(tool.id); for (const dependency of tool.requires) next.add(dependency); } else next.delete(tool.id); const adapter = tool.id === "fx" ? "fx-acp" : tool.id === "prime-agent" ? "prime-agent-acp" : null; if (adapter) { if (event.target.checked) next.add(adapter); else next.delete(adapter); } setSelected([...next]); })} /><span className="min-w-0 break-words">{tool.label}{canBeRequired && <span className={`ml-1 inline-block whitespace-nowrap text-[11px] text-muted-foreground ${neededBy.length === 0 ? "invisible" : ""}`} title={neededBy.length > 0 ? `Required by ${neededBy.map(other => other.label).join(", ")}` : undefined} aria-label={neededBy.length > 0 ? `Required by ${neededBy.map(other => other.label).join(", ")}` : undefined} aria-hidden={neededBy.length === 0} tabIndex={neededBy.length > 0 ? 0 : undefined}>(required)</span>}</span></label>;
        })}</div></div>)}
        </details>
        <label className="block min-w-0 space-y-2 text-sm"><span>Custom Dockerfile instructions</span><textarea aria-label="Custom Dockerfile instructions" spellCheck={false} className="min-h-48 w-full min-w-0 resize-y rounded-md border border-border bg-background p-3 font-mono text-xs" value={dockerfile} placeholder={'# Runs after the BB runtime and included tools\nRUN npm install -g your-tool@1.0.0'} onChange={event => edit(() => setDockerfile(event.target.value))} /><span className="block text-xs text-muted-foreground">Extend the Debian + Node 22 image with RUN, ENV and other supported instructions. Choose tool versions here. Runs only when you build; never put credentials here.</span></label>
        <ImagePackageTags label="Additional Debian packages" values={packages} onChange={next => edit(() => setPackages(next))} max={100} length={100} />
        <div className="flex justify-end"><Button variant="outline" size="sm" disabled={!dirty.current} onClick={() => void save()}>{saving ? "Saving…" : "Save image settings"}</Button></div>
      </fieldset>
      <div className="space-y-2 border-t border-border pt-4"><Button disabled={saving || building || jobId !== null || dirty.current || !view.repository || !view.providers.some(entry => entry.credentialsConfigured)} onClick={() => void build()}>{building ? "Building…" : "Build and register image"}</Button><p className="text-xs text-muted-foreground">Builds use server resources and may incur registry and provider costs. New machines use the new image; running machines stay unchanged.</p>{dirty.current && <p className="text-xs text-muted-foreground">Save your changes before building.</p>}{!view.repository && <p className="text-xs text-muted-foreground">Set an image registry repository first.</p>}</div>
      <div className="space-y-2">{view.providers.map(entry => <div key={entry.provider} className="flex min-w-0 items-start justify-between gap-3 text-xs"><span className="shrink-0 font-medium">{providerLabel(entry.provider)}</span><span className="min-w-0 truncate text-muted-foreground">{entry.activeName ?? (entry.credentialsConfigured ? "No image yet" : "Add provider credentials")}</span></div>)}</div>
      {message && <p role="status" className="break-words text-xs text-muted-foreground">{message}</p>}{error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {jobId && !building && <Button size="sm" variant="outline" onClick={() => { window.sessionStorage.removeItem("sandboxes:image-build"); setJobId(null); setMessage(""); }}>Dismiss build status</Button>}
    </>}
  </section>;
}

function versionBadge(state: "current" | "behind" | "unknown"): {
  label: string;
  className: string;
} {
  if (state === "current") {
    return { label: "current", className: "text-muted-foreground" };
  }
  if (state === "behind") {
    return { label: "behind", className: "text-destructive" };
  }
  return { label: "unknown", className: "text-amber-500" };
}

const UPGRADE_POLL_MS = 3_000;
const UPGRADE_LOG_LINES = 300;

const machineActionClass: Record<
  NonNullable<SandboxUpgradeJobView["report"]>["machines"][number]["action"],
  string
> = {
  current: "text-muted-foreground",
  healed: "text-muted-foreground",
  "would-heal": "text-amber-500",
  skipped: "text-amber-500",
  unknown: "text-amber-500",
  failed: "text-destructive",
};

function imageActionText(image: NonNullable<SandboxUpgradeJobView["report"]>["image"]): string {
  if (image.action === "built") return `built and activated ${image.tag ?? ""}`.trim();
  if (image.action === "would-build") return `${image.reference ?? "?"} is behind; would build a new one`;
  if (image.action === "current") return `${image.reference ?? "?"} is current`;
  return "left alone";
}

/**
 * The one place to see whether the fleet matches the bb this machine runs:
 * active images and project pins with their bb-app, and the Update button.
 * Update runs `bb sandbox upgrade` as a job: build and activate a new image
 * when bb or a harness is behind, then heal every live and legacy machine.
 */
function SandboxUpgradesCard() {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [audit, setAudit] = useState<VersionAuditView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [job, setJob] = useState<SandboxUpgradeJobView | null>(null);
  const [jobLog, setJobLog] = useState<string[]>([]);
  const jobCursor = useRef(0);

  const load = useCallback(async () => {
    setAudit(await rpc.call("versionAudit", null));
  }, [rpc]);

  // With no id, reads the running or latest job so a reopened pane resumes it.
  const pollJob = useCallback(
    async (id: string | null) => {
      const next = await rpc.call("sandboxUpgradeJob", {
        id,
        cursor: id === null ? 0 : jobCursor.current,
      });
      if (next === null) {
        setJob(null);
        return;
      }
      jobCursor.current = next.cursor;
      setJobLog((current) =>
        (id === null ? next.progress : [...current, ...next.progress]).slice(-UPGRADE_LOG_LINES),
      );
      setJob(next);
      if (id !== null && next.state !== "running") void load().catch(() => undefined);
    },
    [rpc, load],
  );

  useEffect(() => {
    void load().catch((failure: unknown) => setError(errorText(failure)));
    void pollJob(null).catch(() => undefined);
  }, [load, pollJob]);
  // Each poll sets a new job, which schedules the next poll while it runs.
  useEffect(() => {
    if (job?.state !== "running") return;
    const timer = setTimeout(() => {
      void pollJob(job.id).catch((failure: unknown) => setError(errorText(failure)));
    }, UPGRADE_POLL_MS);
    return () => clearTimeout(timer);
  }, [job, pollJob]);

  const startUpdate = async () => {
    setError(null);
    setMessage(null);
    try {
      const { id } = await rpc.call("startSandboxUpgrade", {});
      jobCursor.current = 0;
      setJobLog([]);
      await pollJob(id);
    } catch (failure) {
      setError(errorText(failure));
      experimental_showErrorToast({ error: failure, fallbackMessage: "Could not start sandbox update" });
    }
  };
  useRealtime(
    "sandbox-version-audit",
    useCallback(() => {
      void load().catch(() => undefined);
    }, [load]),
  );

  if (audit === null) {
    return (
      <section className="overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
          <ActivityMotion motion="spin" icon="Spinner" className="size-4" aria-hidden />
          {error ?? "Checking sandbox versions"}
        </div>
      </section>
    );
  }

  const errors = audit.findings.filter((finding) => finding.severity === "error");
  const warnings = audit.findings.length - errors.length;
  const updating = job?.state === "running";
  const report = job?.report ?? null;

  return (
    <section
      className="overflow-hidden rounded-lg border border-border bg-card"
      aria-label="Sandbox upgrades"
    >
      <div className="flex items-start justify-between gap-4 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-medium">bb {audit.serverVersion}</h2>
          <p className="text-xs text-muted-foreground">
            {audit.previousServerVersion !== null
              ? `Upgraded from ${audit.previousServerVersion}. `
              : ""}
            {errors.length > 0
              ? `${errors.length} item${errors.length === 1 ? "" : "s"} will not connect until fixed.`
              : warnings > 0
                ? `${warnings} item${warnings === 1 ? "" : "s"} have no recorded bb-app version yet.`
                : "Images and pins match this bb."}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          disabled={updating}
          onClick={() => void startUpdate()}
        >
          {updating ? (
            <>
              <ActivityMotion motion="spin" icon="Spinner" className="size-4" aria-hidden />
              Updating…
            </>
          ) : (
            "Update"
          )}
        </Button>
      </div>
      <div className="space-y-3 px-4 py-3 text-sm">
        {audit.images.length > 0 ? (
          <div className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Active images
            </div>
            {audit.images.map((image) => {
              const badge = versionBadge(image.state);
              return (
                <div key={image.imageId} className="flex items-center justify-between gap-3">
                  <span className="truncate">
                    {providerLabel(image.provider)} · {image.name}
                  </span>
                  <span className={`shrink-0 text-xs ${badge.className}`}>
                    {image.bbAppVersion ?? "?"} · {badge.label}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
        {job !== null ? (
          <div className="space-y-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {updating ? "Updating" : report?.check === true ? "Last check" : "Last update"}
            </div>
            {job.state === "error" ? (
              <p className="text-xs text-destructive">{job.error ?? "The update failed."}</p>
            ) : job.state === "ready" ? (
              <p className="text-xs text-muted-foreground">
                {report?.check === true ? "Check finished; nothing was changed." : "Everything is up to date."}
              </p>
            ) : null}
            {report !== null ? (
              <div className="flex items-center justify-between gap-3">
                <span className="truncate">Image</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {imageActionText(report.image)}
                  {report.image.runUrl !== null ? (
                    <>
                      {" · "}
                      <a
                        className="underline"
                        href={report.image.runUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        build
                      </a>
                    </>
                  ) : null}
                </span>
              </div>
            ) : null}
            {report?.machines.map((machine) => (
              <div key={machine.hostId} className="flex items-center justify-between gap-3">
                <span className="truncate" title={machine.message ?? undefined}>
                  {machine.name}
                </span>
                <span className={`shrink-0 text-xs ${machineActionClass[machine.action]}`}>
                  {machine.versions?.bb != null ? `bb ${machine.versions.bb} · ` : ""}
                  {machine.action}
                </span>
              </div>
            ))}
            {jobLog.length > 0 ? (
              <details open={updating} className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">
                  {updating ? jobLog[jobLog.length - 1] : "Log"}
                </summary>
                <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono text-[11px] leading-4 text-muted-foreground">
                  {jobLog.join("\n")}
                </pre>
              </details>
            ) : null}
          </div>
        ) : null}
        {message !== null ? (
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
        ) : null}
        {error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}

export function ProviderSettings() {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [views, setViews] = useState<ProviderSettingsView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => { void rpc.call("providerSettings", null).then(result => setViews(result.providers), failure => setError(errorText(failure))); }, [rpc]);
  useEffect(load, [load]);
  useRealtime("sandbox-provider-settings", load);
  return <section className="min-w-0 space-y-3" aria-label="Providers">
    <h2 className="text-sm font-medium">Providers</h2>
    <div className="rounded-lg border border-border bg-surface-recessed/70 px-3 divide-y divide-border">
      {sandboxProviderValues.map(provider => {
        const view = views.find(item => item.provider === provider);
        return <div key={provider} className="flex min-w-0 flex-wrap items-center gap-3 py-3">
          <div className="min-w-0 flex-1"><div className="text-sm font-medium">{providerLabel(provider)}</div><p className="text-xs text-muted-foreground">{!view ? "Loading…" : !view.credentialsConfigured ? "Add credentials in Configuration" : view.credentialCheck === "invalid" ? "Connection failed — check credentials" : view.credentialCheck !== "valid" ? "Check connection to configure" : view.enabled ? "Enabled" : "Disabled"}</p></div>
          <Switch checked={view?.enabled ?? false} disabled={!view || busy || (!view.enabled && view.credentialCheck !== "valid")} aria-label={`Enable ${providerLabel(provider)}`} onCheckedChange={async enabled => { setBusy(true); setError(""); try { const next = await rpc.call("setProviderEnabled", { provider, enabled }); setViews(previous => previous.map(item => item.provider === provider ? next : item)); } catch (failure) { setError(errorText(failure)); experimental_showErrorToast({ error: failure, fallbackMessage: `Could not update ${providerLabel(provider)}` }); } finally { setBusy(false); } }} />
          {view?.credentialsConfigured && view.credentialCheck !== "valid" && <Button size="sm" variant="outline" aria-label={`Check ${providerLabel(provider)} connection`} disabled={busy} onClick={async () => { setBusy(true); setError(""); try { const next = await rpc.call("checkProviderCredentials", { provider }); setViews(previous => previous.map(item => item.provider === provider ? next : item)); } catch (failure) { setError("Could not check provider credentials. Try again."); experimental_showErrorToast({ error: failure, fallbackMessage: "Could not check provider credentials" }); } finally { setBusy(false); } }}>Check connection</Button>}
          <SettingsDialog disabled={!view || busy || view.credentialCheck !== "valid"} title={providerLabel(provider)} description={providerLifecycleNote(provider)} buttonLabel={`${providerLabel(provider)} options`} icon><ProviderSettingsCard provider={provider} /></SettingsDialog>
        </div>;
      })}
    </div>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </section>;
}

export function RuntimeSettings() {
  const rpc = useRpc<typeof sandboxRpcContract>();
  const [ready, setReady] = useState<boolean | null>(null);
  const load = useCallback(() => { void rpc.call("imageSettings", null).then(view => setReady(view.providers.some(provider => provider.activeName !== null)), () => setReady(null)); }, [rpc]);
  useEffect(load, [load]);
  useRealtime("sandbox-provider-settings", load);
  return <section className="min-w-0 space-y-3"><h2 className="text-sm font-medium">Runtime images</h2>
    <div className="rounded-lg border border-border bg-surface-recessed/70 px-3 divide-y divide-border">
      <div className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="text-sm">Image builder</p><p className="text-xs text-muted-foreground">{ready === false ? "No image yet. Choose tools and build your first image." : "Choose tools and build images for new machines."}</p></div><SettingsDialog title="Image builder" description="Choose the contents of new sandbox machines." buttonLabel={ready === false ? "Build first image" : "Configure"}><SandboxImageCard /></SettingsDialog></div>
      <div className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="text-sm">Updates</p><p className="text-xs text-muted-foreground">Review runtime versions before upgrading.</p></div><SettingsDialog title="Runtime updates" description="Review the affected images and machines before starting an update." buttonLabel="Review updates"><SandboxUpgradesCard /></SettingsDialog></div>
    </div>
  </section>;
}

export function MoreSettings() {
  return <section className="min-w-0 space-y-3"><h2 className="text-sm font-medium">More</h2><div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-recessed/70 px-3 py-3"><div><p className="text-sm">Setup guide</p><p className="text-xs text-muted-foreground">Setup and usage.</p></div><SettingsDialog title="Sandboxes setup guide" description="From your first image to your first cloud thread." buttonLabel="Open setup guide"><ol className="space-y-4 text-sm list-decimal pl-5">
    <li><strong>Connect a provider.</strong> Add its API credentials in Configuration. Open its options in Providers and choose a region or runtime if needed.</li>
    <li><strong>Prepare the builder.</strong> Install Docker with Buildx on this BB server. Create a private container registry repository, such as GHCR or Docker Hub, and add its username and write token in Configuration.</li>
    <li><strong>Build your first image.</strong> Open Runtime images → Image builder. Enter the registry repository, choose its platform and optional tools, and save. Goldsky and HubSpot are optional. Choose Build and register image to build, push, and register the image with your configured Daytona, Modal, E2B or Boat providers. This can take a while and may incur costs.</li>
    <li><strong>Choose defaults.</strong> Set the default machine size and idle timeout in Preferences. Modal runs for up to 24 hours and does not sleep on idle.</li>
    <li><strong>Start a thread.</strong> Pick your project and a Sandboxes machine in BB’s new-thread composer. BB creates and retires the machine. New machines use your registered image.</li>
  </ol><p className="mt-4 text-xs text-muted-foreground">Boat saves the shared image in a prepared VM snapshot and verifies a restored copy before activation. Freestyle bootstraps tools at launch. Tailscale keys are needed for trusted browser home egress and optional local-editor SSH. Existing machines and images are not changed by saving builder settings.</p></SettingsDialog></div></section>;
}
