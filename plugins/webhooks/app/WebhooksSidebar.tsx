import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { PANEL_PATH, useOverview } from "./data.js";
import { DeliveryStatusIcon } from "./ui.js";

export function WebhooksSidebar({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const { data, error } = useOverview();
  const [first] = subPath.split("/").filter(Boolean);
  const go = (sub: string) => navigate.toPluginPanel(PANEL_PATH, { subPath: sub });
  const endpoints = data?.endpoints ?? [];

  return (
    <aside aria-label="Webhook endpoints" className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-2">
        <button
          type="button"
          aria-current={!first ? "page" : undefined}
          onClick={() => go("")}
          className={cn(
            "flex h-7 min-w-0 flex-1 items-center rounded-md px-2 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            !first
              ? "bg-state-active text-foreground"
              : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <span className="truncate">All endpoints</span>
        </button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          aria-label="New endpoint"
          onClick={() => go("new")}
        >
          <Icon name="Plus" aria-hidden className="size-3.5" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {data === null ? (
          <p className={cn("px-2 py-2 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
            {error ?? "Loading endpoints…"}
          </p>
        ) : endpoints.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">No endpoints yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {endpoints.map((endpoint) => {
              const active = first === endpoint.id;
              const last = endpoint.lastDelivery;
              const status = last && last.status !== "succeeded" ? last.status : "none";
              const meta = !endpoint.enabled
                ? "Off"
                : endpoint.rejectedSinceLoad > 0
                  ? `${endpoint.rejectedSinceLoad} rej`
                  : null;
              return (
                <li key={endpoint.id}>
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => go(endpoint.id)}
                    className={cn(
                      "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      active
                        ? "bg-state-active text-foreground"
                        : "text-foreground hover:bg-state-hover",
                      !endpoint.enabled && "text-muted-foreground",
                    )}
                  >
                    <DeliveryStatusIcon status={status} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{endpoint.name}</span>
                    {meta ? (
                      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                        {meta}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="shrink-0 border-t border-border p-1.5">
        <button
          type="button"
          aria-current={first === "setup" ? "page" : undefined}
          onClick={() => go("setup")}
          className={cn(
            "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            first === "setup"
              ? "bg-state-active text-foreground"
              : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <Icon name="BookOpen" aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">Setup guide</span>
        </button>
      </div>
    </aside>
  );
}
