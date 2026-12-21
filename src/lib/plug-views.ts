import { prisma } from "@/lib/prisma";
import { PLUG_COMMAND_PREFIX, activeCommandsByDevice, toPlugView } from "@/lib/plug-commands";

// Every plug with the change still waiting for it (if any) and whether its
// stored state is out of date.
export async function listPlugViews() {
  const [plugs, queued] = await Promise.all([
    prisma.smartPlug.findMany({ orderBy: { name: "asc" } }),
    prisma.systemStatus.findMany({
      where: { system: { startsWith: PLUG_COMMAND_PREFIX } },
      orderBy: { recordedAt: "asc" },
    }),
  ]);
  const now = new Date();
  const active = activeCommandsByDevice(queued, now);
  return plugs.map((plug) => toPlugView(plug, active, now));
}
