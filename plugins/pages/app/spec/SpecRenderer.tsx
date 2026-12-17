import { useEffect, useRef, type ComponentProps } from "react";
import { ACTION_STEPS, Renderer, useDataSources, useTriggerAction } from "@openuidev/react-lang";
import type { Tools } from "./kit.js";

type Props = Omit<ComponentProps<typeof Renderer>, "toolProvider" | "children"> & {
  toolProvider?: Tools;
  refreshNonce?: number;
  queryIds?: readonly string[];
};

function QueryRefresher({ refreshNonce = 0, queryIds }: { refreshNonce?: number; queryIds?: readonly string[] }) {
  const trigger = useTriggerAction();
  const sources = useDataSources();
  const prevNonceRef = useRef(refreshNonce);

  useEffect(() => {
    if (prevNonceRef.current === refreshNonce) return;
    prevNonceRef.current = refreshNonce;
    const ids = queryIds?.length ? queryIds : Object.keys(sources?.queries ?? {});
    if (ids.length === 0) return;
    void trigger("", "", {
      steps: ids.map((statementId) => ({ type: ACTION_STEPS.Run, statementId, refType: "query" as const })),
    });
  }, [refreshNonce, queryIds, sources, trigger]);

  return null;
}

export function SpecRenderer({ refreshNonce, queryIds, ...props }: Props) {
  return <Renderer {...props}>
    <QueryRefresher refreshNonce={refreshNonce} queryIds={queryIds} />
    <Renderer.Content />
    <Renderer.QueryLoading />
    <Renderer.QueryError><Renderer.Retry /></Renderer.QueryError>
  </Renderer>;
}
