import { useEffect, useMemo, useState } from "react";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { TaskProviderIcon } from "@/components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TasksRpc } from "./board-store";
import type { rpcContract } from "./server";

type ProviderOptions = PluginRpcResult<typeof rpcContract.createTaskOptions>["providers"][number];
type Destination = ProviderOptions["destinations"][number] & { provider: ProviderOptions["provider"] };
type Source = { id: string; label: string; destinations: Destination[] };

const lastProjectKey = "task-workspaces:new-task-project";
const lastDestinationKey = (projectId: string) => `task-workspaces:new-task-in:${projectId}`;

function saved(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function lastProjectId() { return saved(lastProjectKey); }

export function rememberDestination(projectId: string, destinationId: string) {
  try {
    localStorage.setItem(lastProjectKey, projectId);
    localStorage.setItem(lastDestinationKey(projectId), destinationId);
  } catch { /* Storage is optional. The provider has already created the task. */ }
}

function teamLabel({ linear, label }: Destination) {
  return linear?.teamKey && linear.teamKey !== linear.teamName
    ? `${linear.teamName} (${linear.teamKey})` : linear?.teamName ?? label;
}

// Each Linear project has one destination per team. A team without a project is its own source.
function sourcesFor(providers: ProviderOptions[], projectId: string) {
  const sources = new Map<string, Source>();
  let inbox: Source | undefined;
  for (const { provider, destinations } of providers) {
    for (const option of destinations) {
      const destination = { ...option, provider };
      if (option.id === "akiflow:inbox") {
        inbox = { id: option.id, label: "Akiflow Inbox", destinations: [destination] };
        continue;
      }
      if (option.projectId !== projectId) continue;
      const id = option.linear?.projectId ? `linear:project:${option.linear.projectId}` : option.id;
      const source = sources.get(id);
      if (source) {
        if (!source.destinations.some((item) => item.id === option.id)) source.destinations.push(destination);
      } else {
        const label = option.linear && !option.linear.projectId ? teamLabel(destination) : option.label;
        sources.set(id, { id, label, destinations: [destination] });
      }
    }
  }
  // Inbox can hold a task for any BB project, after that project's own sources.
  if (inbox) sources.set(inbox.id, inbox);
  return [...sources.values()];
}

export function useDestinations(rpc: TasksRpc, projectId: string) {
  const [providers, setProviders] = useState<ProviderOptions[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    rpc.call("createTaskOptions").then((result) => {
      if (active) setProviders(result.providers);
    }, (cause) => {
      if (active) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { active = false; };
  }, [rpc, revision]);
  const sources = useMemo(() => providers && projectId ? sourcesFor(providers, projectId) : [], [providers, projectId]);
  const lastDestination = useMemo(() => saved(lastDestinationKey(projectId)), [projectId]);
  const preferred = chosen ?? lastDestination;
  const source = sources.find((item) => item.id === preferred || item.destinations.some((option) => option.id === preferred))
    ?? (chosen ? undefined : sources[0]);
  const destination = source?.destinations.find((item) => item.id === preferred)
    ?? (source?.destinations.length === 1 ? source.destinations[0] : undefined);
  return {
    sources, source, destination, setChosen,
    loading: !providers && !error,
    error: error ?? (sources.length ? null : providers?.find((entry) => entry.error)?.error ?? null),
    refresh() {
      setProviders(null);
      setError(null);
      setRevision((value) => value + 1);
    },
  };
}

export function DestinationPicker({ options, onChoose, onOpen, disabled }: {
  options: ReturnType<typeof useDestinations>;
  onChoose: (id: string) => void;
  onOpen: () => void;
  disabled: boolean;
}) {
  const { sources, source, destination, loading } = options;
  const first = source?.destinations[0];
  const placeholder = loading ? "Checking sources…" : sources.length ? "Choose a destination" : "No source available";
  return <>
    <div className="grid min-w-0 gap-1.5">
      <span className="text-xs text-muted-foreground">Create in</span>
      <Select value={source?.id ?? ""} onOpenChange={(open) => { if (open) onOpen(); }} onValueChange={(id) => {
        if (sources.some((item) => item.id === id)) onChoose(id);
      }} disabled={disabled || !sources.length}>
        <SelectTrigger data-bb-demo-sensitive aria-label="Create in">
          <SelectValue placeholder={placeholder}>
            {first && source ? <span className="flex min-w-0 items-center gap-2">
              <TaskProviderIcon provider={first.provider} className="size-3.5 shrink-0" />
              <span className="truncate">{source.label}</span>
            </span> : null}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {sources.map((item) => {
            const option = item.destinations[0]!;
            return <SelectItem key={item.id} value={item.id} textValue={item.label}>
              <span className="flex min-w-0 items-center gap-2">
                <TaskProviderIcon provider={option.provider} className="size-3.5 shrink-0" />
                <span className="grid min-w-0">
                  <span data-bb-demo-sensitive className="break-words">{item.label}</span>
                  {option.linear ? <span className="text-xs text-muted-foreground">{option.linear.projectId ? "Linear project" : "Linear team"}</span> : null}
                </span>
              </span>
            </SelectItem>;
          })}
        </SelectContent>
      </Select>
    </div>
    {source && first?.linear?.projectId ? <div className="grid min-w-0 gap-1.5 sm:col-span-2">
      <span className="text-xs text-muted-foreground">Linear team</span>
      <Select value={destination?.id ?? ""} onOpenChange={(open) => { if (open) onOpen(); }} onValueChange={(id) => {
        if (source.destinations.some((option) => option.id === id)) onChoose(id);
      }} disabled={disabled || source.destinations.length === 1}>
        <SelectTrigger data-bb-demo-sensitive aria-label="Linear team" aria-required="true"><SelectValue placeholder="Choose a team" /></SelectTrigger>
        <SelectContent>
          {source.destinations.map((option) => <SelectItem key={option.id} value={option.id}>
            <span data-bb-demo-sensitive>{teamLabel(option)}</span>
          </SelectItem>)}
        </SelectContent>
      </Select>
    </div> : null}
  </>;
}
