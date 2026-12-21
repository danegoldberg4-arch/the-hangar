import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { hasValidBearerToken } from "@/lib/bearer-auth";
import {
  PLUG_COMMAND_PREFIX,
  planRelayPickup,
  type ReportedPlugState,
} from "@/lib/plug-commands";

export const maxDuration = 15;

export async function POST(request: NextRequest) {
  const token = process.env.INGEST_TOKEN;
  

  if (!hasValidBearerToken(request, token)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const plugs = body.plugs || [];

    // Update plug states in DB
    for (const plug of plugs) {
      const existing = await prisma.smartPlug.findFirst({
        where: { deviceId: plug.deviceId },
      });

      if (existing) {
        await prisma.smartPlug.update({
          where: { id: existing.id },
          data: {
            isOn: plug.isOn,
            powerW: plug.powerW || 0,
            lastSeen: new Date(),
            ...(plug.name && { name: plug.name }),
          },
        });
      } else {
        await prisma.smartPlug.create({
          data: {
            name: plug.name || `Plug ${plug.deviceId.slice(-4)}`,
            type: "tapo",
            deviceId: plug.deviceId,
            isOn: plug.isOn,
            powerW: plug.powerW || 0,
          },
        });
      }
    }

    // Hand over the plug commands that are still fresh. Expired ones are
    // dropped, so a plug never switches long after someone tapped it.
    const reported: ReportedPlugState[] = plugs.filter(
      (plug: { deviceId?: unknown; isOn?: unknown }): plug is ReportedPlugState =>
        typeof plug?.deviceId === "string" && typeof plug?.isOn === "boolean"
    );
    const commandRows = await prisma.systemStatus.findMany({
      where: { system: { startsWith: PLUG_COMMAND_PREFIX } },
      orderBy: { recordedAt: "asc" },
    });
    const plan = planRelayPickup(commandRows, reported, new Date());

    if (plan.deleteIds.length > 0) {
      await prisma.systemStatus.deleteMany({ where: { id: { in: plan.deleteIds } } });
    }
    if (plan.markSentIds.length > 0) {
      await prisma.systemStatus.updateMany({
        where: { id: { in: plan.markSentIds } },
        data: { status: "sent" },
      });
    }
    const commands = plan.deliver;

    return NextResponse.json({
      ok: true,
      commands,
      synced: plugs.length,
    });
  } catch (error) {
    console.error("[tapo-relay] Status sync error:", error);
    return NextResponse.json({ ok: false, error: "sync failed" }, { status: 500 });
  }
}
