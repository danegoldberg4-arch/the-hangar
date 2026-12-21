import { NextResponse, type NextRequest } from "next/server";
import { requireUser } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { setDevicePower } from "@/lib/integrations/tapo";
import { parseAutomation, serializeAutomation } from "@/lib/plugs";
import {
  activeCommandsByDevice,
  commandSystemFor,
  isPlugAction,
  toPlugView,
  toggleTargetOn,
} from "@/lib/plug-commands";
import { listPlugViews } from "@/lib/plug-views";
export const maxDuration = 30;

export async function GET() {
  const access = await requireUser();
  if (!access.ok) return access.response;

  try {
    return NextResponse.json(await listPlugViews());
  } catch {
    return NextResponse.json({ error: "Failed to list plugs" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const access = await requireUser();
  if (!access.ok) return access.response;

  try {
    const body = await request.json();
    const plug = await prisma.smartPlug.create({
      data: {
        name: body.name || "New Plug",
        type: body.type || "tapo",
        deviceId: body.deviceId || "",
        isOn: false,
        powerW: 0,
      },
    });
    return NextResponse.json(plug, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Failed to create plug" }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/plugs/[id]">
) {
  const access = await requireUser();
  if (!access.ok) return access.response;

  const { id } = await ctx.params;
  const body = await request.json();

  try {
    const plug = await prisma.smartPlug.findUnique({ where: { id } });
    if (!plug) {
      return NextResponse.json({ error: "Plug not found" }, { status: 404 });
    }

    // Handle on/off actions
    if (body.action) {
      if (body.action !== "toggle" && !isPlugAction(body.action)) {
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
      }

      const commandSystem = commandSystemFor(plug.deviceId);
      const queued = await prisma.systemStatus.findMany({
        where: { system: commandSystem },
        orderBy: { recordedAt: "asc" },
      });
      const pending = activeCommandsByDevice(queued, new Date()).get(plug.deviceId);
      const targetOn =
        body.action === "toggle"
          ? toggleTargetOn(plug.isOn, pending)
          : body.action === "turn_on";

      // Any earlier command for this plug is replaced by this one, so an old
      // tap can never be carried out after a newer one.
      await prisma.systemStatus.deleteMany({ where: { system: commandSystem } });

      // Try cloud API first
      let cloudSuccess = false;
      if (plug.type === "tapo") {
        cloudSuccess = await setDevicePower(plug.deviceId, targetOn);
      }

      if (!cloudSuccess) {
        // Cloud failed: queue a short-lived command for the house relay. The
        // stored state stays as it is until the relay reports the change.
        await prisma.systemStatus.create({
          data: {
            system: commandSystem,
            status: "pending",
            data: JSON.stringify({
              deviceId: plug.deviceId,
              action: targetOn ? "turn_on" : "turn_off",
            }),
          },
        });
      }

      return NextResponse.json(await plugView(id));
    }

    // Handle automation settings
    if (body.automation) {
      const auto = { ...parseAutomation(plug.automation), ...body.automation };
      const updated = await prisma.smartPlug.update({
        where: { id },
        data: { automation: serializeAutomation(auto) },
      });
      return NextResponse.json(updated);
    }

    // Handle name/room edits
    const updateData: Record<string, string> = {};
    if (typeof body.name === "string") updateData.name = body.name;
    if (typeof body.room === "string") updateData.room = body.room;
    
    if (Object.keys(updateData).length > 0) {
      const updated = await prisma.smartPlug.update({
        where: { id },
        data: updateData,
      });
      return NextResponse.json(updated);
    }

    return NextResponse.json({ error: "No valid fields to update" }, { status: 400 });
  } catch {
    return NextResponse.json({ error: "Failed to update plug" }, { status: 500 });
  }
}

async function plugView(id: string) {
  const plug = await prisma.smartPlug.findUnique({ where: { id } });
  if (!plug) return null;
  const queued = await prisma.systemStatus.findMany({
    where: { system: commandSystemFor(plug.deviceId) },
    orderBy: { recordedAt: "asc" },
  });
  const now = new Date();
  return toPlugView(plug, activeCommandsByDevice(queued, now), now);
}

export async function DELETE(
  _req: NextRequest,
  ctx: RouteContext<"/api/plugs/[id]">
) {
  const access = await requireUser();
  if (!access.ok) return access.response;

  const { id } = await ctx.params;
  try {
    await prisma.smartPlug.deleteMany({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Failed to delete plug" }, { status: 500 });
  }
}
