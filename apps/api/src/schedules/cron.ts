/** When a schedule fires: once, daily, weekly or a five-field cron, in the user's timezone. */
export type ScheduleKind = "once" | "daily" | "weekly" | "cron";

export interface ScheduleTiming {
  kind: ScheduleKind;
  /** once: absolute time (ISO). */
  at?: string;
  /** daily / weekly: "HH:MM" local. */
  timeOfDay?: string;
  /** weekly: 0 = Sunday .. 6 = Saturday. */
  weekday?: number;
  /** cron: five fields, minute hour day-of-month month day-of-week. */
  cron?: string;
  timezone: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local date and time of an instant in a timezone. */
export function localParts(tz: string, ts: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ts));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

/** Milliseconds the zone is ahead of UTC at an instant. */
function offsetAt(tz: string, ts: number): number {
  const p = localParts(tz, ts);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts;
}

/** The instant a wall-clock time in a timezone means. */
export function utcOf(tz: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let ts = guess - offsetAt(tz, guess);
  const offset = offsetAt(tz, ts);
  if (ts + offset !== guess) ts = guess - offset;
  return ts;
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Parses one cron field into the set of values it matches. */
function parseField(text: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid ${name}`);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min; hi = max;
    } else if (range?.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      lo = a!; hi = b!;
    } else {
      lo = Number(range);
      hi = stepText === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) throw new Error(`Invalid ${name}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export interface CronFields {
  minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>;
  domAny: boolean; dowAny: boolean;
}

export function parseCron(expression: string): CronFields {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("A cron expression needs five fields");
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  return {
    minute: parseField(minute, 0, 59, "minute"),
    hour: parseField(hour, 0, 23, "hour"),
    dom: parseField(dom, 1, 31, "day of month"),
    month: parseField(month, 1, 12, "month"),
    dow: parseField(dow, 0, 6, "day of week"),
    domAny: dom.trim() === "*",
    dowAny: dow.trim() === "*",
  };
}

/** The next firing after `after`, or null when the timing has no future firing. */
export function nextRun(timing: ScheduleTiming, after: number): number | null {
  if (timing.kind === "once") {
    const at = timing.at ? Date.parse(timing.at) : NaN;
    return Number.isFinite(at) && at > after ? at : null;
  }
  const tz = timing.timezone;
  let hours: number[];
  let minutes: number[];
  let weekday: number | null = null;
  let fields: CronFields | null = null;
  if (timing.kind === "weekly") {
    const [h, m] = (timing.timeOfDay ?? "0:0").split(":").map(Number);
    hours = [h!]; minutes = [m!]; weekday = timing.weekday ?? 0;
  } else if (timing.kind === "daily") {
    const [h, m] = (timing.timeOfDay ?? "0:0").split(":").map(Number);
    hours = [h!]; minutes = [m!];
  } else {
    fields = parseCron(timing.cron ?? "");
    hours = [...fields.hour].sort((a, b) => a - b);
    minutes = [...fields.minute].sort((a, b) => a - b);
  }
  const start = localParts(tz, after);
  // Walk local days from today for at most a year plus a day.
  for (let d = 0; d <= 366; d++) {
    const day = new Date(Date.UTC(start.year, start.month - 1, start.day + d));
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    if (fields) {
      if (!fields.month.has(month)) continue;
      const dow = day.getUTCDay();
      const domHit = fields.dom.has(date);
      const dowHit = fields.dow.has(dow);
      // Like cron: when both day fields are given, either one matching is enough.
      if (fields.domAny && fields.dowAny) { /* any day */ }
      else if (fields.domAny) { if (!dowHit) continue; }
      else if (fields.dowAny) { if (!domHit) continue; }
      else if (!domHit && !dowHit) continue;
    } else if (weekday !== null && day.getUTCDay() !== weekday) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const ts = utcOf(tz, year, month, date, h, m);
        if (ts > after) return ts;
      }
    }
  }
  return null;
}

/** Checks the timing before it is saved. Throws with a readable message. */
export function validateTiming(timing: ScheduleTiming, now = Date.now()): void {
  if (!validTimezone(timing.timezone)) throw new Error("Unknown timezone");
  if (timing.kind === "once") {
    const at = Date.parse(timing.at ?? "");
    if (!Number.isFinite(at)) throw new Error("Pick a date and time");
    if (at <= now) throw new Error("That time is in the past");
    return;
  }
  if (timing.kind === "daily" || timing.kind === "weekly") {
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(timing.timeOfDay ?? "")) throw new Error("Time must look like 09:30");
    if (timing.kind === "weekly" && !(Number.isInteger(timing.weekday) && timing.weekday! >= 0 && timing.weekday! <= 6)) {
      throw new Error("Pick a weekday");
    }
    return;
  }
  parseCron(timing.cron ?? "");
  if (nextRun(timing, now) === null) throw new Error("This cron expression never runs");
}

export const describeTiming = (timing: ScheduleTiming): string => {
  if (timing.kind === "once") return `once at ${timing.at}`;
  if (timing.kind === "daily") return `daily at ${timing.timeOfDay} (${timing.timezone})`;
  if (timing.kind === "weekly") return `weekly on day ${timing.weekday} at ${timing.timeOfDay} (${timing.timezone})`;
  return `cron ${timing.cron} (${timing.timezone})`;
};

export { pad };
