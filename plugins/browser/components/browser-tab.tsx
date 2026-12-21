import { experimental_useAppPanel, useBbContext, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/button";

export const browserTab = { context: { kind: "thread" }, availability: "action", id: "live-browser" } as const;

export function BrowserLink({ message }: PluginMessageDirectiveProps) {
  const panel = experimental_useAppPanel(), { threadId } = useBbContext();
  if (!threadId || message.threadId !== threadId) return null;
  return <Button size="sm" variant="outline" onClick={() => panel.openTab({ tab: browserTab })}>Open browser</Button>;
}
