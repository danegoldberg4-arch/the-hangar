import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// A small in-memory stand-in for the two tables these routes touch.
const { auth, db, setDevicePower } = vi.hoisted(() => {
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
  };
  const state = { rows: [] as Row[], plugs: [] as Plug[], nextId: 1 };
  const matches = (row: Row, where: { system?: string | { startsWith: string }; id?: { in: string[] } }) => {
    if (where.id && !where.id.in.includes(row.id)) return false;
    if (typeof where.system === "string" && row.system !== where.system) return false;
    if (typeof where.system === "object" && !row.system.startsWith(where.system.startsWith)) return false;
    return true;
  };
  return {
    auth: vi.fn(),
    setDevicePower: vi.fn(async (): Promise<boolean> => false),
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
          findMany: vi.fn(async () => state.plugs),
          update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Plug> }) => {
            const plug = state.plugs.find((p) => p.id === where.id)!;
            Object.assign(plug, data);
            return plug;
          }),
          create: vi.fn(),
        },
        systemStatus: {
          findMany: vi.fn(async ({ where }: { where: Parameters<typeof matches>[1] }) =>
            state.rows
              .filter((row) => matches(row, where))
              .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime())
          ),
          create: vi.fn(async ({ data }: { data: Omit<Row, "id" | "recordedAt"> }) => {
            const row = { id: `row-${state.nextId++}`, recordedAt: new Date(), ...data };
            state.rows.push(row);
            return row;
          }),
          deleteMany: vi.fn(async ({ where }: { where: Parameters<typeof matches>[1] }) => {
            const before = state.rows.length;
            state.rows = state.rows.filter((row) => !matches(row, where));
            return { count: before - state.rows.length };
          }),
          updateMany: vi.fn(
            async ({ where, data }: { where: Parameters<typeof matches>[1]; data: Partial<Row> }) => {
              const hit = state.rows.filter((row) => matches(row, where));
              hit.forEach((row) => Object.assign(row, data));
              return { count: hit.length };
            }
          ),
        },
      },
    },
  };
});

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));
vi.mock("@/lib/integrations/tapo", () => ({ setDevicePower, syncDevicesToDb: vi.fn() }));

import { PATCH as patchPlug } from "@/app/api/plugs/[id]/route";
import { POST as relayStatus } from "@/app/api/tapo-relay/status/route";
import { PLUG_COMMAND_TTL_MS, commandSystemFor } from "@/lib/plug-commands";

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

describe("switching a plug when the Tapo cloud is down", () => {
  beforeEach(() => {
    process.env.INGEST_TOKEN = "ingest-test-secret";
    auth.mockResolvedValue({ user: { id: "user-1", email: "ada@example.com", role: "family" } });
    setDevicePower.mockReset();
    setDevicePower.mockResolvedValue(false);
    db.state.rows = [];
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
      },
    ];
  });

  it("shows the change as waiting instead of done", async () => {
    const response = await toggle("turn_on");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ isOn: false, pending: { action: "turn_on" }, stale: false });
    expect(db.state.plugs[0].isOn).toBe(false);
    expect(db.state.rows).toHaveLength(1);
  });

  it("replaces an earlier waiting change instead of stacking it", async () => {
    await toggle("turn_on");
    const response = await toggle("toggle");

    expect(await response.json()).toMatchObject({ pending: { action: "turn_off" } });
    expect(db.state.rows).toHaveLength(1);
    expect(JSON.parse(db.state.rows[0].data).action).toBe("turn_off");
  });

  it("clears a waiting relay change when the cloud switch works", async () => {
    await toggle("turn_on");
    setDevicePower.mockResolvedValue(true);

    const response = await toggle("turn_off");

    expect(await response.json()).toMatchObject({ pending: null });
    expect(db.state.rows).toHaveLength(0);
  });

  it("rejects an unknown action", async () => {
    const response = await toggle("explode");

    expect(response.status).toBe(400);
    expect(db.state.rows).toHaveLength(0);
  });

  it("hands a fresh change to the relay once, then clears it when the relay confirms", async () => {
    await toggle("turn_on");

    const first = await (await relayReport([{ deviceId: "heater", isOn: false }])).json();
    expect(first.commands).toEqual([{ deviceId: "heater", action: "turn_on" }]);
    expect(db.state.rows[0].status).toBe("sent");

    const second = await (await relayReport([{ deviceId: "heater", isOn: false }])).json();
    expect(second.commands).toEqual([]);

    const third = await (await relayReport([{ deviceId: "heater", isOn: true }])).json();
    expect(third.commands).toEqual([]);
    expect(db.state.rows).toHaveLength(0);
    expect(db.state.plugs[0].isOn).toBe(true);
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
