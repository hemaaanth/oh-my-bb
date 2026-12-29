import { useCallback } from "react";
import { cn } from "../../lib/utils";
import { Icon, type IconName } from "./icon";

const OFFSCREEN_ATTRIBUTE = "data-motion-offscreen";
const DOCUMENT_HIDDEN_ATTRIBUTE = "data-bb-document-hidden";

let offscreenObserver: IntersectionObserver | null = null;
let documentVisibilityTracked = false;

function trackDocumentVisibility(): void {
  if (documentVisibilityTracked) return;
  documentVisibilityTracked = true;
  const sync = () => {
    document.documentElement.toggleAttribute(
      DOCUMENT_HIDDEN_ATTRIBUTE,
      document.visibilityState === "hidden",
    );
  };
  sync();
  document.addEventListener("visibilitychange", sync);
}

function observeOffscreen(element: Element): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  trackDocumentVisibility();
  offscreenObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      entry.target.toggleAttribute(OFFSCREEN_ATTRIBUTE, !entry.isIntersecting);
    }
  });
  const observer = offscreenObserver;
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    element.removeAttribute(OFFSCREEN_ATTRIBUTE);
  };
}

/** An icon that spins while active. It pauses offscreen and in hidden tabs. */
export function ActivityMotion({
  motion,
  active = true,
  className,
  icon,
  "aria-hidden": ariaHidden,
}: {
  motion: "spin";
  active?: boolean;
  className?: string;
  icon: IconName;
  "aria-hidden"?: boolean;
}) {
  const attach = useCallback(
    (element: HTMLElement | null) =>
      active && element !== null ? observeOffscreen(element) : undefined,
    [active],
  );
  return (
    <span
      ref={attach}
      data-icon-root=""
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center",
        active ? "bb-motion-spin" : undefined,
        className,
      )}
      data-motion={active ? motion : undefined}
    >
      <Icon name={icon} className="size-full" aria-hidden={ariaHidden} />
    </span>
  );
}
