import { NextResponse, type NextRequest } from "next/server";
import { requireUser } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { getSmartThingsConnection, sendSwitch } from "@/lib/integrations/smartthings";
import { parseAutomation, serializeAutomation } from "@/lib/plugs";
import {
  activeCommandsByDevice,
  commandKeyFor,
  commandSystemFor,
  isPlugAction,
  toggleTargetOn,
} from "@/lib/plug-commands";
import { getPlugView, listPlugViews } from "@/lib/plug-views";
import { openProbe, readLoadBeforeSwitch } from "@/lib/plug-power-estimate";
import { refreshPlugFromSmartThings, waitForConfirm } from "@/lib/plug-smartthings-sync";
// The house load read alongside a switch can take a while on a slow select.live.
export const maxDuration = 60;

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

      // Tapo's cloud no longer takes this site's commands and there is no
      // relay at the house, so switching goes through SmartThings.
      const connection = await getSmartThingsConnection();
      if (!connection.connected || !plug.smartthingsDeviceId) {
        return NextResponse.json(
          { error: "Remote switching isn't set up for this plug" },
          { status: 409 }
        );
      }

      const key = commandKeyFor(plug);
      const commandSystem = commandSystemFor(key);
      const queued = await prisma.systemStatus.findMany({
        where: { system: commandSystem },
        orderBy: { recordedAt: "asc" },
      });
      const pending = activeCommandsByDevice(queued, new Date()).get(key);
      const targetOn =
        body.action === "toggle"
          ? toggleTargetOn(plug.isOn, pending)
          : body.action === "turn_on";

      // Read the house load alongside the switch, so the change it makes
      // can be measured without holding the switch up.
      const switchedAt = new Date();
      const beforeRead = readLoadBeforeSwitch(switchedAt);
      const sent = await sendSwitch(plug.smartthingsDeviceId, targetOn);
      const before = await beforeRead;
      if (!sent) {
        return NextResponse.json({ error: "SmartThings didn't take the switch" }, { status: 502 });
      }

      // Any earlier change for this plug is replaced by this one. It shows as
      // waiting until SmartThings reports the plug in the new state.
      await prisma.systemStatus.deleteMany({ where: { system: commandSystem } });
      await prisma.systemStatus.create({
        data: {
          system: commandSystem,
          status: "sent",
          data: JSON.stringify({ deviceId: key, action: targetOn ? "turn_on" : "turn_off" }),
        },
      });
      if (before) await openProbe(plug.id, targetOn, before, switchedAt);

      await waitForConfirm();
      await refreshPlugFromSmartThings(plug, new Date());

      return NextResponse.json(await getPlugView(id));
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
