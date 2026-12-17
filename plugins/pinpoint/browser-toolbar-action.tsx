import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_Icon as HostIcon,
  experimental_useThread,
  useRealtime,
  useRpc,
  useSdk,
  type ExperimentalPluginBrowserToolbarActionProps,
} from "@get-bb/plugin-sdk/app";
import type { PinpointAnnotation, rpcContract } from "./server";
import {
  buildCaptureInput,
  isPickPayloadCandidate,
  toMarkerItems,
} from "./lib/marker-items";

let pickerScriptPromise: Promise<{ script: string; protocol: number }> | null = null;

function loadPickerScript(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
): Promise<{ script: string; protocol: number }> {
  pickerScriptPromise ??= rpc.call("pickerScript", null).catch((error) => {
    pickerScriptPromise = null;
    throw error;
  });
  return pickerScriptPromise;
}

export default function PinpointBrowserToolbarAction(
  props: ExperimentalPluginBrowserToolbarActionProps,
) {
  const threadState = experimental_useThread(props.threadId);
  if (
    threadState.status !== "ready" ||
    props.experimental_page === null ||
    !/^https?:\/\//i.test(props.url)
  ) {
    return null;
  }
  return (
    <ToolbarPickerButton
      threadId={props.threadId}
      tabId={props.tabId}
      url={props.url}
      isCompactViewport={props.isCompactViewport}
      page={props.experimental_page}
    />
  );
}

function ToolbarPickerButton({
  threadId,
  tabId,
  url,
  isCompactViewport,
  page,
}: {
  threadId: string;
  tabId: string;
  url: string;
  isCompactViewport: boolean;
  page: NonNullable<ExperimentalPluginBrowserToolbarActionProps["experimental_page"]>;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [picking, setPicking] = useState(false);
  const [rows, setRows] = useState<PinpointAnnotation[]>([]);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const markerItems = useMemo(() => toMarkerItems(rows, url), [rows, url]);

  const refresh = useCallback(async () => {
    try {
      const result = await rpc.call("list", { threadId });
      setRows(result.rows);
      return result.rows;
    } catch {
      return rowsRef.current;
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime("pinpoint", (payload) => {
    if (
      payload &&
      typeof payload === "object" &&
      "threadId" in payload &&
      payload.threadId === threadId
    ) {
      void refresh();
    }
  });

  const ensureInjectedAndSend = useCallback(
    async (cmd: Record<string, unknown>) => {
      const payload = JSON.stringify({ __pinpoint: true, ...cmd });
      const dispatched = await page.evaluate(
        `window.__pinpointDispatch ? (window.__pinpointDispatch(${payload}), true) : false`,
        { world: "isolated" },
      );
      if (dispatched === true) return;
      const { script } = await loadPickerScript(rpc);
      await page.evaluate(script, { world: "isolated" });
      await page.evaluate(`window.__pinpointDispatch?.(${payload})`, {
        world: "isolated",
      });
    },
    [page, rpc],
  );

  // Only inject PICKER_JS into the active tab when picking is armed or open pins match this URL.
  useEffect(() => {
    if (!picking && markerItems.length === 0) return;
    let cancelled = false;
    void (async () => {
      try {
        await ensureInjectedAndSend({ cmd: "panel", open: picking });
        if (cancelled) return;
        await ensureInjectedAndSend({ cmd: "annotations", items: markerItems });
        if (cancelled) return;
        await ensureInjectedAndSend({ cmd: "setPick", active: picking });
      } catch {
        // Tab navigated or closed mid-sync.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ensureInjectedAndSend, markerItems, picking]);

  const captureViewportScreenshot = useCallback(
    async (captureId: string, pageUrl: string) => {
      try {
        const hosts = await sdk.hosts.list();
        for (const host of hosts) {
          if (host.status !== "connected") continue;
          const { instances } = await sdk.experimental_desktopBrowsers.listInstances({
            hostId: host.id,
          });
          for (const instance of instances) {
            try {
              const { tabs } = await sdk.experimental_desktopBrowsers.listTabs({
                hostId: host.id,
                instanceId: instance.instanceId,
                generation: instance.generation,
                threadId,
              });
              if (!tabs.some((tab) => tab.tabId === tabId)) continue;
              const shot = await sdk.experimental_desktopBrowsers.captureTab({
                hostId: host.id,
                instanceId: instance.instanceId,
                generation: instance.generation,
                threadId,
                tabId,
              });
              await rpc.call("uploadScreenshot", {
                threadId,
                clientId: captureId,
                kind: "viewport",
                mime: shot.mimeType,
                screenshot: shot.base64,
                url: pageUrl,
              });
              return;
            } catch {
              // Try other browser instances or hosts.
            }
          }
        }
      } catch {
        // Viewport screenshots are best effort and must not block pick capture.
      }
    },
    [rpc, sdk, tabId, threadId],
  );

  useEffect(() => {
    return page.onMessage((raw) => {
      if (
        raw === null ||
        typeof raw !== "object" ||
        Array.isArray(raw) ||
        !("source" in raw) ||
        raw.source !== "bb-pinpoint" ||
        !("type" in raw)
      ) {
        return;
      }
      const message = raw as Record<string, unknown>;
      if (message.type === "cancel") {
        setPicking(false);
      } else if (message.type === "toggle") {
        setPicking((prev) => !prev);
      } else if (message.type === "ready") {
        if (!pickingRef.current && toMarkerItems(rowsRef.current, url).length === 0) {
          return;
        }
        const items = toMarkerItems(rowsRef.current, url);
        void ensureInjectedAndSend({ cmd: "panel", open: pickingRef.current })
          .then(() => ensureInjectedAndSend({ cmd: "annotations", items }))
          .then(() =>
            ensureInjectedAndSend({ cmd: "setPick", active: pickingRef.current }),
          )
          .catch(() => undefined);
      } else if (message.type === "pick" && isPickPayloadCandidate(message.payload)) {
        const pick = message.payload;
        setPicking(false);
        void (async () => {
          const captured = await rpc.call("capture", buildCaptureInput(threadId, pick));
          await refresh();
          if (pick.screenshotExpected !== false) {
            await captureViewportScreenshot(captured.captureId, pick.url);
          }
        })().catch(() => undefined);
      } else if (message.type === "intent" && typeof message.id === "string") {
        const id = message.id;
        const action = message.action;
        if (action === "delete") {
          void rpc.call("remove", { id }).then(() => refresh()).catch(() => undefined);
        } else if (action === "approve" || action === "dismiss") {
          void rpc
            .call("update", { id, action })
            .then(() => refresh())
            .catch(() => undefined);
        } else if (
          action === "reply" &&
          typeof message.text === "string" &&
          message.text.trim()
        ) {
          void rpc
            .call("update", { id, action: "feedback", note: message.text.trim() })
            .then(() => refresh())
            .catch(() => undefined);
        }
      }
    });
  }, [
    captureViewportScreenshot,
    ensureInjectedAndSend,
    page,
    refresh,
    rpc,
    threadId,
    url,
  ]);

  const togglePicking = () => {
    const next = !picking;
    setPicking(next);
    void ensureInjectedAndSend({ cmd: "panel", open: next })
      .then(() => ensureInjectedAndSend({ cmd: "annotations", items: markerItems }))
      .then(() => ensureInjectedAndSend({ cmd: "setPick", active: next }))
      .catch(() => undefined);
  };

  return (
    <button
      type="button"
      onClick={togglePicking}
      aria-pressed={picking}
      aria-label={picking ? "Stop Pinpoint picker" : "Pick element with Pinpoint"}
      title={
        picking
          ? "Click an element on the page or press Esc to cancel"
          : "Pick element with Pinpoint"
      }
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
        picking
          ? "bg-primary/15 text-primary"
          : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
      }`}
    >
      <HostIcon name="pinpoint/target" className="size-3.5 shrink-0" aria-hidden />
      {!isCompactViewport ? <span>Pinpoint</span> : null}
      {markerItems.length > 0 ? (
        <span className="rounded-full bg-surface-recessed px-1.5 py-0.2 text-[10px] leading-4 text-foreground tabular-nums">
          {markerItems.length}
        </span>
      ) : null}
    </button>
  );
}
