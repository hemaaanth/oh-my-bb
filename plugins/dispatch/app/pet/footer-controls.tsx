import {
  experimental_ShortcutHint as ShortcutHint,
  experimental_useCommandShortcut,
  type ExperimentalSidebarFooterDisclosureProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/app/components/ui/button.js";
import { Icon } from "@/app/components/ui/icon.js";
import { useConsoleCallState } from "@/app/console/presence.js";
import { COMMANDS } from "@/app/ids.js";
import { useCall } from "@/voice/call-store.js";
import { callMyPhone, toggleCall } from "@/voice/engine.js";
import { useSetup } from "@/voice/preferences.js";

/** Two explicit actions. Opening or dismissing the disclosure never starts a call. */
export function FooterControls({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
  const { state } = useCall();
  const call = useConsoleCallState();
  const setup = useSetup();
  const toggleShortcut = experimental_useCommandShortcut(COMMANDS.toggleCall);
  const phoneShortcut = experimental_useCommandShortcut(COMMANDS.callPhone);
  const waiting = call.phase === "dialing" || call.phase === "ringing";
  const phoneBlocked = setup !== null && !setup.phone.ready;
  return (
    <div role="group" aria-label="Dispatch call controls" className="dispatch-footer-controls grid gap-0.5 p-1">
      <Button variant="ghost" className="h-9 w-full justify-start gap-2 px-2.5 text-xs" onClick={() => { dismiss(); void toggleCall(); }}>
        <Icon name={state === "idle" ? "Mic" : "Square"} className="size-4 text-muted-foreground" aria-hidden="true" />
        <span>{state === "idle" ? "Talk in app" : "End call"}</span>
        <ShortcutHint shortcut={toggleShortcut} className="ms-auto" />
      </Button>
      <Button variant="ghost" className="h-9 w-full justify-start gap-2 px-2.5 text-xs" disabled={phoneBlocked || waiting} onClick={() => { dismiss(); void callMyPhone(); }}>
        <Icon name="Smartphone" className="size-4 text-muted-foreground" aria-hidden="true" />
        <span>{waiting ? "Calling…" : "Call my phone"}</span>
        <ShortcutHint shortcut={phoneShortcut} className="ms-auto" />
      </Button>
      {phoneBlocked ? <p className="px-2.5 pb-1 text-xs text-muted-foreground">Phone calling needs setup.</p> : null}
    </div>
  );
}
