import { useEffect, useState } from "react";
import { experimental_useTabVisible, useRpc, type ExperimentalThreadActionTabProps } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract.js";
import { DEVICE_POLL_INTERVAL_MS, startDevicePolling, type Embeds } from "./polling.js";

export default function DevicePanel({ threadId, params }: ExperimentalThreadActionTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const tabVisible = experimental_useTabVisible();
  const preferred = params && typeof params === "object" && !Array.isArray(params) && "platform" in params && params.platform === "ios" ? "ios" : "android";
  const [embeds, setEmbeds] = useState<Embeds>({ android: null, ios: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => startDevicePolling({
    visible: tabVisible,
    intervalMs: DEVICE_POLL_INTERVAL_MS,
    fetchEmbed: (platform) => rpc.call("revyl_embed", { threadId, platform }),
    onResult: (nextEmbeds, allFailed) => {
      setEmbeds(nextEmbeds);
      setError(allFailed);
      setLoading(false);
    },
  }), [rpc, tabVisible, threadId]);
  const platform = embeds[preferred] ? preferred : embeds[preferred === "android" ? "ios" : "android"] ? preferred === "android" ? "ios" : "android" : null;
  const url = platform ? embeds[platform] : null;
  if (!url) return <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground" role="status">{loading ? "Checking for a device…" : error ? "Could not load the device." : "No device to show"}</div>;
  return <iframe title={`${platform === "ios" ? "iOS" : "Android"} Revyl device`} src={url} allow="fullscreen; clipboard-read; clipboard-write" className="h-full w-full border-0" />;
}
