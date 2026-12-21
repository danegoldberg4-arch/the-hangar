import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// A small in-memory stand-in for the tables these routes touch.
const { auth, db, st, power } = vi.hoisted(() => {
  type Row = { id: string; system: string; status: string; data: string; recordedAt: Date };
  type Plug = {
    id: string;
    name: string;
    type: string;
    deviceId: string;
    isOn: boolean;
    powerW: number;
    automation: string;
    lastSeen: Date | null;
    smartthingsDeviceId: string;
    estimatedW: number | null;
    estimatedAt: Date | null;
  };
  type Reading = { loadW: number; observedAt: Date; sourceTimestampTrusted: boolean };
  type Where = {
    system?: string | { startsWith: string };
    id?: string | { in: string[] };
  };
  const state = { rows: [] as Row[], plugs: [] as Plug[], readings: [] as Reading[], nextId: 1 };
  const matches = (row: Row, where: Where) => {
    if (typeof where.id === "string" && row.id !== where.id) return false;
    if (typeof where.id === "object" && !where.id.in.includes(row.id)) return false;
    if (typeof where.system === "string" && row.system !== where.system) return false;
    if (typeof where.system === "object" && !row.system.startsWith(where.system.startsWith)) return false;
    return true;
  };
  const plugMatches = (plug: Plug, where?: { id?: string; smartthingsDeviceId?: { not: string } }) =>
    (!where?.id || plug.id === where.id) &&
    (!where?.smartthingsDeviceId || plug.smartthingsDeviceId !== where.smartthingsDeviceId.not);
  return {
    auth: vi.fn(),
    st: {
      connected: true,
      deviceState: new Map<string, { isOn: boolean; powerW: number | null }>(),
      sendSwitch: vi.fn(async (deviceId: string, on: boolean) => {
        st.deviceState.set(deviceId, { isOn: on, powerW: null });
        return true;
      }),
    },
    power: { live: null as null | { loadW: number; observedAt: string } },
    db: {
      state,
      prisma: {
        user: {
          findUnique: vi.fn(async () => ({
            id: "user-1",
            name: "Ada",
            email: "ada@example.com",
            role: "family",
          })),
        },
        smartPlug: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
            state.plugs.find((plug) => plug.id === where.id) ?? null
          ),
          findFirst: vi.fn(async ({ where }: { where: { deviceId: string } }) =>
            state.plugs.find((plug) => plug.deviceId === where.deviceId) ?? null
          ),
          findMany: vi.fn(async (args?: { where?: { id?: string; smartthingsDeviceId?: { not: string } } }) =>
            state.plugs.filter((plug) => plugMatches(plug, args?.where))
          ),
          update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Plug> }) => {
            const plug = state.plugs.find((p) => p.id === where.id)!;
            Object.assign(plug, data);
            return plug;
          }),
          create: vi.fn(),
        },
        powerReading: {
          findFirst: vi.fn(
            async ({ where, orderBy }: { where: { observedAt: { gte?: Date; lte?: Date } }; orderBy: { observedAt: "asc" | "desc" } }) => {
              const hits = state.readings
                .filter((r) => r.sourceTimestampTrusted)
                .filter((r) => !where.observedAt.gte || r.observedAt >= where.observedAt.gte)
                .filter((r) => !where.observedAt.lte || r.observedAt <= where.observedAt.lte)
                .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
              const hit = orderBy.observedAt === "asc" ? hits[0] : hits[hits.length - 1];
              return hit ? { loadW: hit.loadW, observedAt: hit.observedAt } : null;
            }
          ),
        },
        systemStatus: {
          findMany: vi.fn(async ({ where }: { where: Where }) =>
            state.rows
              .filter((row) => matches(row, where))
              .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime())
          ),
          create: vi.fn(async ({ data }: { data: Omit<Row, "id" | "recordedAt"> }) => {
            const row = { id: `row-${state.nextId++}`, recordedAt: new Date(), ...data };
            state.rows.push(row);
            return row;
          }),
          deleteMany: vi.fn(async ({ where }: { where: Where }) => {
            const before = state.rows.length;
            state.rows = state.rows.filter((row) => !matches(row, where));
            return { count: before - state.rows.length };
          }),
          updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Row> }) => {
            const hit = state.rows.filter((row) => matches(row, where));
            hit.forEach((row) => Object.assign(row, data));
            return { count: hit.length };
          }),
        },
      },
    },
  };
});

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));
vi.mock("@/lib/integrations/tapo", () => ({ setDevicePower: vi.fn(), syncDevicesToDb: vi.fn() }));
vi.mock("@/lib/integrations/selectlive", () => ({
  fetchPowerData: vi.fn(async () => power.live),
}));
vi.mock("@/lib/integrations/smartthings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/integrations/smartthings")>();
  return {
    ...actual,
    getSmartThingsConnection: vi.fn(async () => ({
      configured: true,
      connected: st.connected,
      needsReconnect: false,
    })),
    sendSwitch: st.sendSwitch,
    getSwitchState: vi.fn(async (deviceId: string) => st.deviceState.get(deviceId) ?? null),
    keepSmartThingsSignedIn: vi.fn(async () => {}),
    listSwitchDevices: vi.fn(async () => []),
  };
});
vi.mock("@/lib/plug-smartthings-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plug-smartthings-sync")>()),
  waitForConfirm: vi.fn(async () => {}),
}));

import { PATCH as patchPlug } from "@/app/api/plugs/[id]/route";
import { GET as listPlugs } from "@/app/api/plugs/route";
import { POST as relayStatus } from "@/app/api/tapo-relay/status/route";
import { PLUG_COMMAND_TTL_MS, commandSystemFor } from "@/lib/plug-commands";
import { probeSystemFor } from "@/lib/plug-power-estimate";

function toggle(action: string) {
  return patchPlug(
    new NextRequest("http://localhost/api/plugs/plug-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    }),
    { params: Promise.resolve({ id: "plug-1" }) }
  );
}

function relayReport(plugs: { deviceId: string; isOn: boolean; powerW?: number }[]) {
  return relayStatus(
    new NextRequest("http://localhost/api/tapo-relay/status", {
      method: "POST",
      headers: { authorization: "Bearer ingest-test-secret", "content-type": "application/json" },
      body: JSON.stringify({ plugs }),
    })
  );
}

beforeEach(() => {
  process.env.INGEST_TOKEN = "ingest-test-secret";
  auth.mockResolvedValue({ user: { id: "user-1", email: "ada@example.com", role: "family" } });
  st.connected = true;
  st.deviceState.clear();
  st.deviceState.set("st-heater", { isOn: false, powerW: null });
  st.sendSwitch.mockClear();
  power.live = null;
  db.state.rows = [];
  db.state.readings = [];
  db.state.plugs = [
    {
      id: "plug-1",
      name: "Heater",
      type: "tapo",
      deviceId: "heater",
      isOn: false,
      powerW: 0,
      automation: "{}",
      lastSeen: new Date(),
      smartthingsDeviceId: "st-heater",
      estimatedW: null,
      estimatedAt: null,
    },
  ];
});

describe("switching a plug through SmartThings", () => {
  it("switches the plug and shows it on once SmartThings reports it", async () => {
    const response = await toggle("turn_on");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(st.sendSwitch).toHaveBeenCalledWith("st-heater", true);
    expect(body).toMatchObject({ isOn: true, pending: null, canSwitch: true });
    expect(db.state.rows.filter((row) => row.system === commandSystemFor("heater"))).toHaveLength(0);
  });

  it("shows the change as waiting while SmartThings still reports the old state", async () => {
    st.sendSwitch.mockImplementationOnce(async () => true);

    const body = await (await toggle("turn_on")).json();

    expect(body).toMatchObject({ isOn: false, pending: { action: "turn_on" } });
  });

  it("toggles away from a change that is still waiting", async () => {
    st.sendSwitch.mockImplementationOnce(async () => true);
    await toggle("turn_on");

    await toggle("toggle");

    expect(st.sendSwitch).toHaveBeenLastCalledWith("st-heater", false);
  });

  it("refuses to switch a plug that isn't linked to SmartThings", async () => {
    db.state.plugs[0].smartthingsDeviceId = "";

    const response = await toggle("turn_on");

    expect(response.status).toBe(409);
    expect(st.sendSwitch).not.toHaveBeenCalled();
  });

  it("refuses to switch when SmartThings isn't connected", async () => {
    st.connected = false;

    expect((await toggle("turn_on")).status).toBe(409);
    expect(st.sendSwitch).not.toHaveBeenCalled();
  });

  it("reports a switch SmartThings didn't take and leaves nothing waiting", async () => {
    st.sendSwitch.mockImplementationOnce(async () => false);

    const response = await toggle("turn_on");

    expect(response.status).toBe(502);
    expect(db.state.rows).toHaveLength(0);
  });

  it("rejects an unknown action", async () => {
    expect((await toggle("explode")).status).toBe(400);
    expect(st.sendSwitch).not.toHaveBeenCalled();
  });
});

describe("estimating a plug's power from the house load", () => {
  it("measures the load step once a later house reading arrives", async () => {
    const switchAt = Date.now();
    power.live = { loadW: 400, observedAt: new Date(switchAt - 20_000).toISOString() };

    await toggle("turn_on");
    const probe = db.state.rows.find((row) => row.system === probeSystemFor("plug-1"));
    expect(probe).toBeDefined();

    // Pretend the switch happened two minutes ago and a reading came after.
    const data = JSON.parse(probe!.data);
    data.switchedAt = new Date(switchAt - 120_000).toISOString();
    probe!.data = JSON.stringify(data);
    db.state.readings.push({ loadW: 1_250, observedAt: new Date(switchAt - 30_000), sourceTimestampTrusted: true });

    const plugs = await (await listPlugs()).json();

    expect(plugs[0]).toMatchObject({ isOn: true, estimatedW: 850, estimating: false });
    expect(db.state.rows.find((row) => row.system === probeSystemFor("plug-1"))).toBeUndefined();
  });

  it("doesn't start a measurement without a recent house reading", async () => {
    power.live = { loadW: 400, observedAt: new Date(Date.now() - 30 * 60_000).toISOString() };

    await toggle("turn_on");

    expect(db.state.rows.find((row) => row.system === probeSystemFor("plug-1"))).toBeUndefined();
  });
});

describe("the house relay route, if a relay is ever set up", () => {
  it("hands a fresh change over once, then clears it when the relay confirms", async () => {
    db.state.rows.push({
      id: "cmd",
      system: commandSystemFor("heater"),
      status: "pending",
      data: JSON.stringify({ deviceId: "heater", action: "turn_on" }),
      recordedAt: new Date(),
    });

    const first = await (await relayReport([{ deviceId: "heater", isOn: false }])).json();
    expect(first.commands).toEqual([{ deviceId: "heater", action: "turn_on" }]);

    const second = await (await relayReport([{ deviceId: "heater", isOn: false }])).json();
    expect(second.commands).toEqual([]);

    await relayReport([{ deviceId: "heater", isOn: true }]);
    expect(db.state.rows).toHaveLength(0);
  });

  it("never hands an expired change to a relay that comes back late", async () => {
    db.state.rows.push({
      id: "old",
      system: commandSystemFor("heater"),
      status: "pending",
      data: JSON.stringify({ deviceId: "heater", action: "turn_on" }),
      recordedAt: new Date(Date.now() - PLUG_COMMAND_TTL_MS - 1_000),
    });

    const body = await (await relayReport([{ deviceId: "heater", isOn: false }])).json();

    expect(body.commands).toEqual([]);
    expect(db.state.rows).toHaveLength(0);
  });
});
