type ResponseTiming =
  | { status: "missing" | "invalid" | "late"; choice: null; at: string | null }
  | { status: "eligible"; choice: "accept" | "ignore"; at: string };

const newYorkDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });

function utc(value: string | null) {
  if (!value) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z") ? ms : NaN;
}

export function classifyResponse(
  window: { day: string; decidedAt: string | null; validUntil: string },
  first?: { choice: string; created: string },
): ResponseTiming {
  if (!first) return { status: "missing", choice: null, at: null };
  const { choice, created: at } = first;
  const decided = utc(window.decidedAt);
  const expires = utc(window.validUntil);
  const recorded = utc(at);
  if (
    (choice !== "accept" && choice !== "ignore") ||
    !Number.isFinite(utc(window.day + "T00:00:00Z")) ||
    !Number.isFinite(expires) ||
    !(recorded >= decided)
  ) {
    return { status: "invalid", choice: null, at };
  }
  if (recorded >= expires || newYorkDay.format(recorded) !== window.day) return { status: "late", choice: null, at };
  return { status: "eligible", choice, at };
}
