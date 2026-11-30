import { assert, describe, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";

import { canRun, isMissed, nextRunAt } from "./Automation.ts";

const admin = { id: "user-ana", role: "admin" } as const;
const agent = { status: "active", creatorUserId: "user-ben", isPublished: true } as const;

describe("running an automation", () => {
  it("takes an admin", () => {
    assert.isTrue(canRun(admin, agent));
    assert.isFalse(canRun({ ...admin, role: "member" }, agent));
  });

  it("takes an active agent that is theirs to use", () => {
    assert.isFalse(canRun(admin, null));
    assert.isFalse(canRun(admin, { ...agent, status: "archived" }));
    assert.isFalse(canRun(admin, { ...agent, isPublished: false }));
    assert.isTrue(canRun(admin, { ...agent, isPublished: false, creatorUserId: admin.id }));
  });
});

describe("a schedule's next run", () => {
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const iso = (time: DateTime.Utc | null) => (time === null ? null : DateTime.formatIso(time));
  const weekdays = {
    type: "daily",
    timeOfDay: "09:00",
    timeZone: "Europe/Berlin",
    weekdays: [1, 2, 3, 4, 5],
  } as const;

  it("comes an interval after the last", () => {
    const every = { type: "interval", everyMs: 30 * 60_000 } as const;
    assert.equal(iso(nextRunAt(every, at("2026-11-30T10:00:00Z"))), "2026-11-30T10:30:00.000Z");
  });

  it("comes at the time of day on the next chosen day, on the schedule's clock", () => {
    // Monday 07:59 UTC is 08:59 in Berlin.
    assert.equal(iso(nextRunAt(weekdays, at("2026-11-30T07:59:00Z"))), "2026-11-30T08:00:00.000Z");
    // Friday after nine waits for Monday.
    assert.equal(iso(nextRunAt(weekdays, at("2026-12-04T08:00:00Z"))), "2026-12-07T08:00:00.000Z");
  });

  it("keeps its local hour across a daylight-saving change", () => {
    // Berlin moves to summer time on 29 March 2026: nine is then 07:00 UTC.
    assert.equal(iso(nextRunAt(weekdays, at("2026-03-27T09:00:00Z"))), "2026-03-30T07:00:00.000Z");
  });

  it("never comes for a webhook", () => {
    assert.isNull(nextRunAt({ type: "webhook" }, at("2026-11-30T10:00:00Z")));
  });

  it("is missed when a daily run is over ten minutes late, never for an interval", () => {
    const due = at("2026-11-30T08:00:00Z");
    assert.isFalse(isMissed(weekdays, due, at("2026-11-30T08:10:00Z")));
    assert.isTrue(isMissed(weekdays, due, at("2026-11-30T08:11:00Z")));
    assert.isFalse(
      isMissed({ type: "interval", everyMs: 60_000 }, due, at("2026-12-01T08:00:00Z")),
    );
  });
});
