import { useState } from "react";
import { experimental_Icon as Icon, experimental_useAppPanel, type ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import { useThreadPins } from "./data.js";
import { PAGE_THREAD_TAB } from "./PageCard.js";
import { SpecCard } from "./SpecFence.js";
import { focusRing } from "./ui.js";

/** Sticky bar above the thread timeline showing OpenUI cards pinned by the user or agent. */
export function PinnedBar({ threadId }: ExperimentalThreadHeaderRowProps) {
  const { pins, unpin } = useThreadPins(threadId);
  const panel = experimental_useAppPanel();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  if (pins.length === 0) return null;

  const expandedPin = pins.find((pin) => pin.pinKey === expandedKey) ?? null;

  return (
    <div className="border-b border-border bg-surface-recessed/50">
      <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
        {pins.map((pin) => {
          const isExpanded = expandedPin?.pinKey === pin.pinKey;
          return (
            <div
              key={pin.pinKey}
              className={`inline-flex h-7 max-w-[260px] items-center rounded-md border text-xs transition-colors ${
                isExpanded
                  ? "border-foreground/30 bg-background text-foreground"
                  : "border-border bg-background/70 text-muted-foreground hover:text-foreground"
              }`}
            >
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => setExpandedKey(isExpanded ? null : pin.pinKey)}
                className={`inline-flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-l-md px-2 font-medium ${focusRing}`}
              >
                <Icon name="Pin" aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{pin.title}</span>
                <Icon name={isExpanded ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              </button>
              <button
                type="button"
                aria-label={`Open ${pin.title} in side panel`}
                onClick={() => panel.openTab({
                  tab: PAGE_THREAD_TAB,
                  title: pin.title,
                  params: {
                    specCode: pin.code,
                    specLanguage: pin.language,
                    threadId,
                    fenceKey: pin.pinKey,
                    specTitle: pin.title,
                  },
                })}
                className={`inline-flex h-full w-6 shrink-0 cursor-pointer items-center justify-center border-l border-border text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
              >
                <Icon name="ExternalLink" aria-hidden className="size-3" />
              </button>
              <button
                type="button"
                aria-label={`Unpin ${pin.title}`}
                onClick={() => void unpin(pin.pinKey)}
                className={`inline-flex h-full w-6 shrink-0 cursor-pointer items-center justify-center rounded-r-md border-l border-border text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
              >
                <Icon name="X" aria-hidden className="size-3" />
              </button>
            </div>
          );
        })}
      </div>
      {expandedPin ? (
        <div className="max-h-[420px] overflow-y-auto border-t border-border bg-background px-4 py-3">
          <div className="mx-auto max-w-[728px]">
            <SpecCard
              key={expandedPin.pinKey}
              code={expandedPin.code}
              language={expandedPin.language}
              status="closed"
              threadId={threadId}
              fenceKey={expandedPin.pinKey}
              visible
              hidePinAction
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
