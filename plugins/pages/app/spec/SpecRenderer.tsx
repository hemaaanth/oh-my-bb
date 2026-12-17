import { useEffect, useRef, type ComponentProps } from "react";
import { ACTION_STEPS, Renderer, useDataSources, useIsQueryLoading, useTriggerAction } from "@openuidev/react-lang";
import type { Tools } from "./kit.js";

type Props = Omit<ComponentProps<typeof Renderer>, "toolProvider" | "children"> & {
  toolProvider?: Tools;
  refreshNonce?: number;
  queryIds?: readonly string[];
  onQueryLoadingChange?: (loading: boolean) => void;
};

function QueryRefresher({
  refreshNonce = 0,
  queryIds,
  onQueryLoadingChange,
}: {
  refreshNonce?: number;
  queryIds?: readonly string[];
  onQueryLoadingChange?: (loading: boolean) => void;
}) {
  const trigger = useTriggerAction();
  const sources = useDataSources();
  const queryLoading = useIsQueryLoading();
  const prevNonceRef = useRef(refreshNonce);
  const settledRef = useRef(false);

  useEffect(() => {
    if (!queryLoading) settledRef.current = true;
    onQueryLoadingChange?.(queryLoading);
  }, [queryLoading, onQueryLoadingChange]);

  useEffect(() => {
    if (prevNonceRef.current === refreshNonce) return;
    prevNonceRef.current = refreshNonce;
    const ids = queryIds?.length ? queryIds : Object.keys(sources?.queries ?? {});
    if (ids.length === 0) return;
    void trigger("", "", {
      steps: ids.map((statementId) => ({ type: ACTION_STEPS.Run, statementId, refType: "query" as const })),
    });
  }, [refreshNonce, queryIds, sources, trigger]);

  if (!queryLoading || !settledRef.current) return null;
  return (
    <div
      data-query-refreshing="true"
      aria-hidden
      className="pointer-events-none mb-1.5 h-0.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/70" />
    </div>
  );
}

export function SpecRenderer({ refreshNonce, queryIds, onQueryLoadingChange, ...props }: Props) {
  return <Renderer {...props}>
    <QueryRefresher refreshNonce={refreshNonce} queryIds={queryIds} onQueryLoadingChange={onQueryLoadingChange} />
    <Renderer.QueryLoading />
    <Renderer.Content />
    <Renderer.QueryError><Renderer.Retry /></Renderer.QueryError>
  </Renderer>;
}
