import { describe, expect, it } from "vitest";

import { endedDirectDebits } from "./direct-debits-ended";

const EARLIER = new Date("2026-11-01T00:00:00Z");
const LATER = new Date("2026-11-20T00:00:00Z");

const ended = (renterId: string, endedAt: Date, endReason: "cancelled" | "replaced") =>
  ({ renterId, status: "inactive", endReason, endedAt }) as const;
const live = (renterId: string, status: "active" | "waiting") =>
  ({ renterId, status, endReason: null, endedAt: null }) as const;

describe("which Renters' direct debits have ended", () => {
  it("gives the latest end of a Renter whose direct debits were all ended by them or their bank", () => {
    const found = endedDirectDebits([
      ended("a", EARLIER, "cancelled"),
      ended("a", LATER, "cancelled"),
    ]);

    expect([...found]).toEqual([["a", LATER]]);
  });

  it("leaves out a Renter with one working or being checked", () => {
    const found = endedDirectDebits([
      ended("a", EARLIER, "cancelled"),
      live("a", "active"),
      ended("b", EARLIER, "cancelled"),
      live("b", "waiting"),
    ]);

    expect(found.size).toBe(0);
  });

  it("leaves out a Renter whose direct debits were only ever replaced, and one with none", () => {
    expect(endedDirectDebits([ended("a", EARLIER, "replaced")]).size).toBe(0);
    expect(endedDirectDebits([]).size).toBe(0);
  });

  it("dates the end from the one the Renter or bank ended, not a later replacement", () => {
    const found = endedDirectDebits([
      ended("a", EARLIER, "cancelled"),
      ended("a", LATER, "replaced"),
    ]);

    expect([...found]).toEqual([["a", EARLIER]]);
  });
});
