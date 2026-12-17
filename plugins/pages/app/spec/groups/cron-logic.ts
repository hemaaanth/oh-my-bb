// Pure 5-field cron parser, plain-English describer, and bounded next-run generator.

export type ParsedCron = {
  source: string;
  normalized: string;
  fields: readonly [string, string, string, string, string];
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  dom: ReadonlySet<number>;
  months: ReadonlySet<number>;
  dow: ReadonlySet<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
};

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_LABELS = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function parseToken(raw: string, min: number, max: number, names?: Record<string, number>, map7To0 = false): number {
  const clean = raw.trim().toLowerCase();
  let val: number;
  if (names && clean in names) {
    val = names[clean]!;
  } else if (/^\d+$/u.test(clean)) {
    val = Number(clean);
  } else {
    throw new Error(`Invalid cron token ${JSON.stringify(raw)}.`);
  }
  if (map7To0 && val === 7) val = 0;
  if (val < min || val > max) throw new Error(`Cron value ${raw} out of range (${min}–${max}).`);
  return val;
}

function parseField(
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  map7To0 = false,
): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const seg = part.trim();
    if (!seg) throw new Error(`Empty segment in cron field ${JSON.stringify(field)}.`);
    const [rangeRaw, stepRaw, extra] = seg.split("/");
    if (extra !== undefined) throw new Error(`Invalid cron step ${JSON.stringify(seg)}.`);
    const step = stepRaw === undefined ? 1 : /^\d+$/u.test(stepRaw) && Number(stepRaw) > 0 ? Number(stepRaw) : 0;
    if (step <= 0) throw new Error(`Invalid cron step ${JSON.stringify(stepRaw)} in ${JSON.stringify(seg)}.`);

    if (rangeRaw === "*") {
      for (let v = min; v <= max; v += step) values.add(map7To0 && v === 7 ? 0 : v);
      continue;
    }

    const dash = rangeRaw!.indexOf("-");
    if (dash === -1) {
      const start = parseToken(rangeRaw!, min, max, names, map7To0);
      if (stepRaw === undefined) values.add(start);
      else for (let v = start; v <= max; v += step) values.add(v);
      continue;
    }

    const loRaw = rangeRaw!.slice(0, dash);
    const hiRaw = rangeRaw!.slice(dash + 1);
    const lo = parseToken(loRaw, min, max, names, map7To0);
    const hi = parseToken(hiRaw, min, max, names, map7To0);
    if (lo > hi) throw new Error(`Cron range ${JSON.stringify(rangeRaw)} has start after end.`);
    for (let v = lo; v <= hi; v += step) values.add(map7To0 && v === 7 ? 0 : v);
  }
  if (values.size === 0) throw new Error(`Cron field ${JSON.stringify(field)} matched no values.`);
  return values;
}

export function parseCron(expr: string): { ok: true; value: ParsedCron } | { ok: false; error: string } {
  const source = expr.trim();
  if (!source) return { ok: false, error: "Cron expression is empty." };
  const expanded = MACROS[source.toLowerCase()] ?? source;
  const parts = expanded.split(/\s+/u);
  if (parts.length !== 5) {
    return { ok: false, error: "Expected 5 fields: minute hour day-of-month month day-of-week." };
  }
  try {
    const [m, h, domStr, monStr, dowStr] = parts as [string, string, string, string, string];
    return {
      ok: true,
      value: {
        source,
        normalized: expanded,
        fields: [m, h, domStr, monStr, dowStr],
        minutes: parseField(m, 0, 59),
        hours: parseField(h, 0, 23),
        dom: parseField(domStr, 1, 31),
        months: parseField(monStr, 1, 12, MONTH_NAMES),
        dow: parseField(dowStr, 0, 7, DOW_NAMES, true),
        domRestricted: domStr !== "*",
        dowRestricted: dowStr !== "*",
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid cron expression." };
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function formatDowSet(dow: ReadonlySet<number>): string {
  const list = [...dow].sort((a, b) => a - b);
  if (list.length === 5 && list.join(",") === "1,2,3,4,5") return "weekdays (Mon–Fri)";
  if (list.length === 2 && list.join(",") === "0,6") return "weekends (Sat–Sun)";
  return list.map((d) => DOW_LABELS[d] ?? String(d)).join(", ");
}

export function describeCron(parsed: ParsedCron): string {
  const [m, h, dom, mon, dow] = parsed.fields;
  if (m === "*" && h === "*" && dom === "*" && mon === "*" && dow === "*") return "Every minute";
  const minStep = /^\*\/(\d+)$/u.exec(m);
  if (minStep && h === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `Every ${minStep[1]} minutes`;
  }
  if (/^\d+$/u.test(m) && h === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `Every hour at :${pad2(Number(m))}`;
  }
  const hourStep = /^\*\/(\d+)$/u.exec(h);
  if (/^\d+$/u.test(m) && hourStep && dom === "*" && mon === "*" && dow === "*") {
    return `Every ${hourStep[1]} hours at :${pad2(Number(m))}`;
  }

  const parts: string[] = [];
  if (parsed.minutes.size === 1 && parsed.hours.size === 1) {
    const [hh] = parsed.hours;
    const [mm] = parsed.minutes;
    parts.push(`At ${pad2(hh!)}:${pad2(mm!)}`);
  } else {
    parts.push(h === "*" ? (m === "*" ? "Every minute" : `Minute ${m}`) : `Minute ${m} of hour ${h}`);
  }

  if (parsed.domRestricted && parsed.dowRestricted) {
    parts.push(`on day ${dom} of month or on ${formatDowSet(parsed.dow)}`);
  } else if (parsed.domRestricted) {
    parts.push(dom === "1" ? "on day 1 of the month" : `on day ${dom} of the month`);
  } else if (parsed.dowRestricted) {
    parts.push(`on ${formatDowSet(parsed.dow)}`);
  } else if (parts[0]!.startsWith("At ")) {
    parts.push("every day");
  }

  if (mon !== "*") {
    const monList = [...parsed.months].sort((a, b) => a - b).map((idx) => MONTH_LABELS[idx] ?? String(idx));
    parts.push(`in ${monList.join(", ")}`);
  }
  return parts.join(", ");
}

function getZonedParts(date: Date, fmt: Intl.DateTimeFormat) {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  const weekdayMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  for (const part of fmt.formatToParts(date)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") weekday = weekdayMap[part.value.toLowerCase().slice(0, 3)] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function nextCronRuns(parsed: ParsedCron, count = 5, fromDate = new Date(), tz = "UTC"): string[] {
  const safeTz = isValidTimeZone(tz) ? tz : "UTC";
  const partsFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const displayFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const out: string[] = [];
  const startMs = Math.ceil((fromDate.getTime() + 60_000) / 60_000) * 60_000;
  let cursor = startMs;
  const MAX_ITER = 35_000;

  for (let iter = 0; iter < MAX_ITER && out.length < count; iter++) {
    const dt = new Date(cursor);
    const p = getZonedParts(dt, partsFmt);

    if (!parsed.months.has(p.month)) {
      cursor += 24 * 60 * 60_000;
      cursor = Math.floor(cursor / 60_000) * 60_000;
      continue;
    }

    const domMatch = parsed.dom.has(p.day);
    const dowMatch = parsed.dow.has(p.weekday);
    const dayMatches = parsed.domRestricted && parsed.dowRestricted ? (domMatch || dowMatch) : (domMatch && dowMatch);
    if (!dayMatches) {
      cursor += 24 * 60 * 60_000 - (p.hour * 60 + p.minute) * 60_000;
      continue;
    }

    if (!parsed.hours.has(p.hour)) {
      cursor += (60 - p.minute) * 60_000;
      continue;
    }

    if (parsed.minutes.has(p.minute)) {
      out.push(`${displayFmt.format(dt)} ${safeTz}`);
    }
    cursor += 60_000;
  }
  return out;
}
