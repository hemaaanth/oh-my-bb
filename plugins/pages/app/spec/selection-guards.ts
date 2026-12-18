// Pure detection and runtime-upgrade rules that prevent synthetic combo cards ("Both", "All", "Mix", "A + B")
// and next-steps lists from trapping readers in single-select Choice, OptionCards, or Radio controls.
// Shared by the server author checker (`page_check` / `page_ask`) and the client renderer (`inputs.tsx`).

export type SelectionOption = { value: string; label: string; detail?: string };

const PURE_COMBO_RE = /^(?:both|all|all\s+of\s+(?:the\s+above|them|these|those)|both\s+(?:of\s+them|options?|together)|mix|a\s+mix|hybrid|all\s+\d+|do\s+(?:both|all)(?:\s+of\s+(?:them|these|those))?|combine(?:\s+them)?|everything)$/iu;

const BUNDLED_COMBO_RE = new RegExp(
  [
    // "Both together (...)", "Both A and B", "Both 1 & 2"
    String.raw`^both\s+(?:together\b|.+?(?:\band\b|&|\+))`,
    // "Approve both ...", "Build all 5 tracks", "Lock all 3 bets", "Run all three"
    String.raw`^(?:approve|build|lock|run|do|include|select|ship|merge|enable|pick|draft|fix|start)\s+(?:both\b|all\s+(?:\d+\b|of\s+them\b|tracks?\b|units?\b|bets?\b|two\b|three\b|four\b|five\b))`,
    // "A + B", "1 + 2", "2 + 4 hybrid", "A, then C's ending"
    String.raw`^(?:[a-z]|\d+)\s*(?:\+|&|,?\s*then\b)\s*(?:[a-z]|\d+)`,
    // "Two-build portfolio", "2 + 4 hybrid", "Hybrid of ..."
    String.raw`\b(?:two-build|multi-build|hybrid\s+(?:of|approach|option)|\d+\s*\+\s*\d+\s+hybrid)\b`,
  ].join("|"),
  "iu",
);

const ACTION_VERB_RE = /^(?:add|audit|bind|build|check|clean|commit|compare|create|debug|deploy|draft|edit|enrich|export|find|fix|implement|inspect|investigate|launch|merge|migrate|open|patch|prepare|publish|push|refactor|remove|review|run|set|ship|show|sketch|start|test|tighten|try|unpin|update|verify|watch|write)\b/iu;

const PLUS_ACTION_RE = /\s+\+\s+(?:add|audit|build|check|clean|commit|create|deploy|draft|fix|implement|launch|merge|open|patch|prepare|publish|push|refactor|remove|review|run|ship|start|test|tighten|update|verify|watch|write)\b/iu;

const EXCLUSIVE_OPT_RE = /^(?:yes|no|none|neither|skip|defer|hold|cancel|leave|keep|pause|stop|not\s+yet|wait|don'?t|do\s+not|reject|request\s+changes?|all\s+at\s+once)\b/iu;

const NEXT_STEPS_NAME_RE = /^(?:next(?:[_-]?(?:steps?|actions?|tasks?|items?|focus))?|follow[_-]?ups?|to[_-]?do|tasks?|try[_-]?next)$/iu;
const NEXT_STEPS_LABEL_RE = /\b(?:next\s+steps?|what\s+(?:should\s+(?:we|i)\s+do|to\s+do|'s)\s+next|try\s+next|follow[-\s]?ups?|next\s+actions?|next\s+focus|which\s+(?:steps?|tasks?|items?|actions?))\b/iu;

/** True when a label is a pure catch-all combo option ("Both", "All", "Mix", "All of the above") that adds no unique content once multi-select is active. */
export function isPureComboLabel(label: string): boolean {
  return PURE_COMBO_RE.test(label.trim());
}

/** True when an option represents a synthetic bundle/combo of sibling choices rather than a mutually exclusive choice. */
export function isSyntheticComboOption(label: string, allLabels: readonly string[]): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (/^all\s+at\s+once\b/iu.test(trimmed)) return false;
  if (PURE_COMBO_RE.test(trimmed)) return true;
  if (BUNDLED_COMBO_RE.test(trimmed)) return true;
  // "Bind shortcut + fix Setup/Doctor bug" when siblings don't share the same "<prefix> + " policy pattern.
  if (PLUS_ACTION_RE.test(trimmed)) {
    const prefix = trimmed.split(/\s+\+\s+/u)[0]?.trim().toLowerCase() ?? "";
    const samePrefixPlusCount = allLabels.filter((other) => {
      const o = other.trim();
      if (!o.includes(" + ")) return false;
      return (o.split(/\s+\+\s+/u)[0]?.trim().toLowerCase() ?? "") === prefix;
    }).length;
    if (samePrefixPlusCount <= 1) return true;
  }
  return false;
}

/** Returns labels of synthetic combo options detected in a single-select option list. */
export function findSyntheticComboOptions(options: readonly SelectionOption[]): string[] {
  if (options.length < 2) return [];
  const labels = options.map((o) => o.label.trim()).filter(Boolean);
  return labels.filter((label) => isSyntheticComboOption(label, labels));
}

function isBinaryOrExclusiveList(labels: readonly string[]): boolean {
  if (labels.length < 2) return true;
  if (labels.length === 2) {
    const lower = labels.map((l) => l.toLowerCase());
    if (lower.some((l) => /^yes\b/u.test(l)) && lower.some((l) => /^no\b/u.test(l))) return true;
  }
  return labels.some((l) => EXCLUSIVE_OPT_RE.test(l));
}

/** True when a single-select Choice/OptionCards/Radio is actually listing combinable next steps or tasks. */
export function isNextStepsSelection(name: string | undefined, label: string | undefined, options: readonly SelectionOption[]): boolean {
  if (options.length < 2) return false;
  const labels = options.map((o) => o.label.trim()).filter(Boolean);
  if (labels.length < 2 || isBinaryOrExclusiveList(labels)) return false;
  const cleanName = (name ?? "").trim();
  const cleanLabel = (label ?? "").trim();
  if ((cleanName && NEXT_STEPS_NAME_RE.test(cleanName)) || (cleanLabel && NEXT_STEPS_LABEL_RE.test(cleanLabel))) {
    return true;
  }
  // All options are independent affirmative imperative actions (e.g. "Patch live card", "Try @page mention", "Commit Wave 5").
  if (labels.length >= 2 && labels.every((item) => ACTION_VERB_RE.test(item))) {
    return true;
  }
  return false;
}

export type GuardedSelection<T extends SelectionOption> = {
  multiple: boolean;
  options: T[];
  upgradedReason: "combo" | "next-steps" | null;
};

/**
 * Runtime guard for Choice, OptionCards, and Radio:
 * - If already multi-select, keeps everything as-is.
 * - If synthetic combo cards are detected, upgrades to multi-select and drops pure catch-all labels ("Both", "All", "Mix")
 *   that have no extra detail (Select all replaces them cleanly).
 * - If a next-steps list is detected (and multiple was not explicitly forced false), upgrades to multi-select.
 */
export function guardSingleSelectOptions<T extends SelectionOption>(
  options: readonly T[],
  meta: { name?: string; label?: string; multiple?: boolean; allowUpgradeWhenFalse?: boolean },
): GuardedSelection<T> {
  if (meta.multiple === true) {
    return { multiple: true, options: [...options], upgradedReason: null };
  }
  const combos = findSyntheticComboOptions(options);
  if (combos.length > 0 && (meta.multiple !== false || meta.allowUpgradeWhenFalse !== false)) {
    const filtered = options.filter((opt) => !(isPureComboLabel(opt.label) && !opt.detail));
    // Never leave fewer than 2 options after stripping catch-alls.
    const nextOptions = filtered.length >= 2 ? filtered : [...options];
    return { multiple: true, options: nextOptions, upgradedReason: "combo" };
  }
  if (meta.multiple !== false && isNextStepsSelection(meta.name, meta.label, options)) {
    return { multiple: true, options: [...options], upgradedReason: "next-steps" };
  }
  return { multiple: false, options: [...options], upgradedReason: null };
}
