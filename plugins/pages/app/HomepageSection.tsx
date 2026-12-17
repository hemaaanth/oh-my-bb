import { useCallback, useEffect, useState } from "react";
import {
  experimental_Icon as Icon,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginHomepageSectionProps,
} from "@get-bb/plugin-sdk/app";
import type { PageListItem, PagesRpc } from "../contract.js";
import { REALTIME_CHANNEL } from "./data.js";
import { focusRing, relativeTime } from "./ui.js";

const LIBRARY_PATH = "pages";

/** Compact homepage section listing recent published pages for the active project (or workspace). */
export function HomepageSection({ projectId }: PluginHomepageSectionProps) {
  const rpc = useRpc<PagesRpc>();
  const navigate = useBbNavigate();
  const [pages, setPages] = useState<PageListItem[]>([]);
  const [revision, setRevision] = useState(0);

  const reload = useCallback(() => setRevision((n) => n + 1), []);
  useRealtime(REALTIME_CHANNEL, (payload) => {
    if (payload && typeof payload === "object" && "kind" in payload) {
      const kind = (payload as { kind?: unknown }).kind;
      if (kind === "kv" || kind === "thread-event" || kind === "pin") return;
    }
    reload();
  });

  useEffect(() => {
    let cancelled = false;
    rpc.call("listPages", { offset: 0, ...(projectId ? { projectId } : {}), limit: 6 })
      .then((res) => { if (!cancelled) setPages(res.pages); })
      .catch(() => { if (!cancelled) setPages([]); });
    return () => { cancelled = true; };
  }, [rpc, projectId, revision]);

  if (pages.length === 0) return null;

  return (
    <div className="mx-auto w-full max-w-[760px] px-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">Recent pages</span>
        <button
          type="button"
          onClick={() => navigate.toPluginPanel(LIBRARY_PATH)}
          className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
        >
          Open library
          <Icon name="ChevronRight" aria-hidden className="size-3" />
        </button>
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {pages.map((item) => (
          <button
            key={item.page.id}
            type="button"
            onClick={() => navigate.toPluginPanel(LIBRARY_PATH, { subPath: item.page.id })}
            className={`flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-state-hover ${focusRing}`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <Icon name="pages/pages" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-medium text-foreground">{item.page.title}</span>
              {item.page.folderPath ? (
                <span className="hidden shrink-0 truncate text-muted-foreground sm:inline">{item.page.folderPath}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
              {item.share?.status === "ready" ? <Icon name="Globe" aria-label="Shared" className="size-3 text-foreground" /> : null}
              <span>v{item.version.n}</span>
              <span>{relativeTime(item.page.updatedAt)}</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
