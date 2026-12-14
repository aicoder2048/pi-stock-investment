import { expect, test } from "bun:test";
import { classifyResponse } from "./response";

const window = { day: "2026-07-06", decidedAt: "2026-07-06T21:00:00Z", validUntil: "2026-07-07T05:30:00Z" };

test("first choice counts from publication until expiry, exclusive", () => {
  const at = window.decidedAt;
  expect(classifyResponse(window)).toEqual({ status: "missing", choice: null, at: null });
  expect(classifyResponse(window, { choice: "accept", created: at })).toEqual({ status: "eligible", choice: "accept", at });
  const expires = { ...window, validUntil: "2026-07-07T01:30:00Z" };
  expect(classifyResponse(expires, { choice: "accept", created: expires.validUntil })).toEqual({
    status: "late",
    choice: null,
    at: expires.validUntil,
  });
});

test("invalid choices, clocks and pre-publication records never enter a cohort", () => {
  const first = { choice: "ignore", created: window.decidedAt };
  for (const bad of [{ decidedAt: null }, { day: "2026-02-30" }, { validUntil: "bad" }]) {
    expect(classifyResponse({ ...window, ...bad }, first).status).toBe("invalid");
  }
  for (const bad of [{ choice: "unknown" }, { created: "2026-07-06T20:59:59.999Z" }, { created: "2026-07-06" }]) {
    expect(classifyResponse(window, { ...first, ...bad })).toMatchObject({ status: "invalid", choice: null });
  }
});

test("New York midnight excludes the next day under daylight and standard time", () => {
  const winter = { day: "2026-01-05", decidedAt: "2026-01-05T22:00:00Z", validUntil: "2026-01-06T05:30:00Z" };
  for (const [snapshot, midnight] of [
    [window, "2026-07-07T04:00:00Z"],
    [winter, "2026-01-06T05:00:00Z"],
  ] as const) {
    const at = new Date(Date.parse(midnight) - 1).toISOString();
    expect(classifyResponse(snapshot, { choice: "ignore", created: at })).toEqual({ status: "eligible", choice: "ignore", at });
    expect(classifyResponse(snapshot, { choice: "ignore", created: midnight }).status).toBe("late");
  }
});
