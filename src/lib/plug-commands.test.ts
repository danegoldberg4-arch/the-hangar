import { describe, expect, it } from "vitest";
import {
  PLUG_COMMAND_TTL_MS,
  PLUG_STALE_AFTER_MS,
  activeCommandsByDevice,
  commandSystemFor,
  isPlugStale,
  parsePlugCommand,
  planRelayPickup,
  toPlugView,
  toggleTargetOn,
  type PlugCommandRow,
} from "./plug-commands";

const now = new Date("2026-12-21T02:00:00.000Z");

function row(
  id: string,
  deviceId: string,
  action: string,
  ageMs: number,
  status = "pending"
): PlugCommandRow {
  return {
    id,
    system: commandSystemFor(deviceId),
    status,
    data: JSON.stringify({ deviceId, action }),
    recordedAt: new Date(now.getTime() - ageMs),
  };
}

describe("parsing queued plug commands", () => {
  it("reads a command written before expiry existed and dates it from when it was queued", () => {
    const command = parsePlugCommand(row("c1", "heater", "turn_on", 30_000));

    expect(command).toMatchObject({ id: "c1", deviceId: "heater", action: "turn_on", status: "pending" });
    expect(command?.expiresAt.getTime()).toBe(now.getTime() - 30_000 + PLUG_COMMAND_TTL_MS);
  });

  it("rejects rows it can't trust", () => {
    expect(parsePlugCommand({ ...row("c1", "heater", "turn_on", 0), data: "not json" })).toBeNull();
    expect(parsePlugCommand(row("c2", "heater", "explode", 0))).toBeNull();
    expect(parsePlugCommand(row("c3", "", "turn_on", 0))).toBeNull();
    expect(parsePlugCommand(row("c4", "heater", "turn_on", 0, "done"))).toBeNull();
    expect(parsePlugCommand({ ...row("c5", "heater", "turn_on", 0), system: "power" })).toBeNull();
  });
});

describe("which commands are still active", () => {
  it("drops a command once it is two minutes old", () => {
    const rows = [
      row("fresh", "heater", "turn_on", PLUG_COMMAND_TTL_MS - 1),
      row("old", "pump", "turn_on", PLUG_COMMAND_TTL_MS),
    ];

    const active = activeCommandsByDevice(rows, now);

    expect([...active.keys()]).toEqual(["heater"]);
  });

  it("keeps only the newest command for a plug", () => {
    const rows = [row("first", "heater", "turn_on", 60_000), row("second", "heater", "turn_off", 10_000)];

    expect(activeCommandsByDevice(rows, now).get("heater")?.id).toBe("second");
  });
});

describe("handing commands to the house relay", () => {
  it("delivers fresh commands once and marks them sent", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_on", 5_000)], [], now);

    expect(plan).toEqual({
      deliver: [{ deviceId: "heater", action: "turn_on" }],
      markSentIds: ["c1"],
      deleteIds: [],
    });
  });

  it("never delivers a command that was queued days ago", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_on", 3 * 24 * 60 * 60 * 1000)], [], now);

    expect(plan.deliver).toEqual([]);
    expect(plan.deleteIds).toEqual(["c1"]);
  });

  it("delivers only the newest of several taps on one plug", () => {
    const rows = [
      row("on", "heater", "turn_on", 40_000),
      row("off", "heater", "turn_off", 20_000),
    ];

    const plan = planRelayPickup(rows, [], now);

    expect(plan.deliver).toEqual([{ deviceId: "heater", action: "turn_off" }]);
    expect(plan.deleteIds).toEqual(["on"]);
  });

  it("does not hand a sent command over again while it waits for confirmation", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_on", 40_000, "sent")], [
      { deviceId: "heater", isOn: false },
    ], now);

    expect(plan).toEqual({ deliver: [], markSentIds: [], deleteIds: [] });
  });

  it("clears a command once the relay reports the plug in that state", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_on", 40_000, "sent")], [
      { deviceId: "heater", isOn: true },
    ], now);

    expect(plan).toEqual({ deliver: [], markSentIds: [], deleteIds: ["c1"] });
  });

  it("skips a command the plug already matches", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_off", 5_000)], [
      { deviceId: "heater", isOn: false },
    ], now);

    expect(plan.deliver).toEqual([]);
    expect(plan.deleteIds).toEqual(["c1"]);
  });

  it("drops a sent command that was never confirmed in time", () => {
    const plan = planRelayPickup([row("c1", "heater", "turn_on", PLUG_COMMAND_TTL_MS + 1, "sent")], [
      { deviceId: "heater", isOn: false },
    ], now);

    expect(plan).toEqual({ deliver: [], markSentIds: [], deleteIds: ["c1"] });
  });

  it("drops rows that can't be read", () => {
    const broken = { ...row("bad", "heater", "turn_on", 0), data: "{" };

    expect(planRelayPickup([broken], [], now).deleteIds).toEqual(["bad"]);
  });
});

describe("what the Plugs page shows", () => {
  it("marks a plug that hasn't been read recently, or ever, as stale", () => {
    expect(isPlugStale(new Date(now.getTime() - 60_000), now)).toBe(false);
    expect(isPlugStale(new Date(now.getTime() - PLUG_STALE_AFTER_MS - 1), now)).toBe(true);
    expect(isPlugStale(null, now)).toBe(true);
    expect(isPlugStale("not a date", now)).toBe(true);
  });

  it("shows a waiting change until it expires", () => {
    const active = activeCommandsByDevice([row("c1", "heater", "turn_on", 30_000)], now);
    const plug = { id: "p1", deviceId: "heater", isOn: false, lastSeen: now };

    expect(toPlugView(plug, active, now)).toEqual({
      ...plug,
      pending: {
        action: "turn_on",
        expiresAt: new Date(now.getTime() - 30_000 + PLUG_COMMAND_TTL_MS).toISOString(),
      },
      stale: false,
    });
    expect(toPlugView({ ...plug, deviceId: "pump" }, active, now).pending).toBeNull();
  });

  it("toggles away from a waiting change rather than the stored state", () => {
    const pending = activeCommandsByDevice([row("c1", "heater", "turn_on", 0)], now).get("heater");

    expect(toggleTargetOn(false, pending)).toBe(false);
    expect(toggleTargetOn(false, undefined)).toBe(true);
    expect(toggleTargetOn(true, undefined)).toBe(false);
  });
});
