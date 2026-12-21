import { experimental_useAppPanel, useBbContext, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/button";

export const browserTab = { context: { kind: "thread" }, availability: "action", id: "live-browser" } as const;

// Tab params persist and create separate instances. Keep a card click local to
// this client until the matching panel consumes it, including during lazy load.
export const cardClicks = new EventTarget();
let click: { threadId: string; generation: string; expires: number } | undefined;
export function requestControl(threadId: string, generation: string) {
  click = { threadId, generation, expires: Date.now() + 10_000 };
  cardClicks.dispatchEvent(new Event("open"));
}
export function consumeControl(threadId: string, generation: string) {
  if (click?.threadId !== threadId || click.generation !== generation) return false;
  const fresh = click.expires > Date.now();
  click = undefined;
  return fresh;
}

export function BrowserLink({ message }: PluginMessageDirectiveProps) {
  const panel = experimental_useAppPanel(), { threadId } = useBbContext();
  if (!threadId || message.threadId !== threadId) return null;
  return <Button size="sm" variant="outline" onClick={() => panel.openTab({ tab: browserTab })}>Open browser</Button>;
}
