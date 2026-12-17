export interface ThreadPinCounts {
  open: number;
  ready: number;
  waitingInput: number;
  total: number;
}

export function formatPinCountsSummary(counts: ThreadPinCounts): string {
  const parts: string[] = [];
  if (counts.open > 0) parts.push(`${counts.open} open`);
  if (counts.ready > 0) parts.push(`${counts.ready} review`);
  if (counts.waitingInput > 0) parts.push(`${counts.waitingInput} waiting`);
  return parts.join(" · ") || `${counts.total}`;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function schemaOf<T>(validateFn: (value: unknown) => { readonly value: T } | { readonly issues: readonly { readonly message: string }[] }) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "pinpoint",
      types: undefined as unknown as { readonly input: T; readonly output: T },
      validate: validateFn,
    },
  };
}

export const threadCountsContract = {
  threadCounts: {
    input: schemaOf<{ keys: string[] }>((value) => {
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        "keys" in value &&
        Array.isArray((value as { keys?: unknown }).keys) &&
        (value as { keys: unknown[] }).keys.every((k) => typeof k === "string")
      ) {
        return { value: value as { keys: string[] } };
      }
      return { issues: [{ message: "Invalid threadCounts input" }] };
    }),
    output: schemaOf<Record<string, ThreadPinCounts>>((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return { issues: [{ message: "Invalid threadCounts output" }] };
      }
      const out: Record<string, ThreadPinCounts> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          return { issues: [{ message: `Invalid entry for ${key}` }] };
        }
        const item = entry as Record<string, unknown>;
        if (
          !isInt(item.open) ||
          !isInt(item.ready) ||
          !isInt(item.waitingInput) ||
          !isInt(item.total)
        ) {
          return { issues: [{ message: `Invalid counts for ${key}` }] };
        }
        out[key] = {
          open: item.open,
          ready: item.ready,
          waitingInput: item.waitingInput,
          total: item.total,
        };
      }
      return { value: out };
    }),
  },
};
