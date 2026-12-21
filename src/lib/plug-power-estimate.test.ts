import { describe, expect, it } from "vitest";
import {
  BEFORE_MAX_AGE_MS,
  MIN_ESTIMATE_W,
  PROBE_TTL_MS,
  SETTLE_MS,
  afterReadingUsable,
  beforeReadingUsable,
  estimateFromStep,
  parseProbe,
  probeExpired,
  type PowerProbe,
} from "./plug-power-estimate";

const switchedAt = new Date("2026-12-21T05:00:00.000Z");
const probe = (targetOn: boolean, beforeW = 500): PowerProbe => ({
  plugId: "p1",
  targetOn,
  beforeW,
  beforeAt: new Date(switchedAt.getTime() - 30_000).toISOString(),
  switchedAt: switchedAt.toISOString(),
});

describe("power estimate from the house load", () => {
  it("takes the rise when a plug turns on and the fall when it turns off", () => {
    expect(estimateFromStep(probe(true, 500), 2_300)).toBe(1_800);
    expect(estimateFromStep(probe(false, 2_300), 500)).toBe(1_800);
  });

  it("gives no estimate when the change is too small or goes the wrong way", () => {
    expect(estimateFromStep(probe(true, 500), 500 + MIN_ESTIMATE_W - 1)).toBeNull();
    expect(estimateFromStep(probe(true, 500), 300)).toBeNull();
  });

  it("uses a before reading only if it was sampled shortly before the switch", () => {
    const at = (offsetMs: number) => ({ loadW: 500, observedAt: new Date(switchedAt.getTime() + offsetMs) });

    expect(beforeReadingUsable(at(-30_000), switchedAt)).toBe(true);
    expect(beforeReadingUsable(at(-BEFORE_MAX_AGE_MS - 1), switchedAt)).toBe(false);
    expect(beforeReadingUsable(at(5_000), switchedAt)).toBe(false);
  });

  it("uses an after reading only once the load has had time to settle", () => {
    const at = (offsetMs: number) => ({ loadW: 500, observedAt: new Date(switchedAt.getTime() + offsetMs) });

    expect(afterReadingUsable(at(SETTLE_MS), probe(true))).toBe(true);
    expect(afterReadingUsable(at(SETTLE_MS - 1), probe(true))).toBe(false);
  });

  it("gives up on a measurement after twenty minutes", () => {
    expect(probeExpired(probe(true), new Date(switchedAt.getTime() + PROBE_TTL_MS + 1))).toBe(true);
    expect(probeExpired(probe(true), new Date(switchedAt.getTime() + 60_000))).toBe(false);
  });

  it("ignores a stored measurement it can't read", () => {
    expect(parseProbe("{")).toBeNull();
    expect(parseProbe(JSON.stringify({ plugId: "p1" }))).toBeNull();
    expect(parseProbe(JSON.stringify(probe(true)))).toEqual(probe(true));
  });
});
