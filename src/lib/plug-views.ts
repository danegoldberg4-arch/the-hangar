import { prisma } from "@/lib/prisma";
import { PLUG_COMMAND_PREFIX, activeCommandsByDevice, commandKeyFor, toPlugView } from "@/lib/plug-commands";
import { getSmartThingsConnection } from "@/lib/integrations/smartthings";
import { refreshPlugFromSmartThings } from "@/lib/plug-smartthings-sync";
import { finishProbes, openProbePlugIds } from "@/lib/plug-power-estimate";

function loadCommandRows() {
  return prisma.systemStatus.findMany({
    where: { system: { startsWith: PLUG_COMMAND_PREFIX } },
    orderBy: { recordedAt: "asc" },
  });
}

// Every plug as the Plugs page needs it: the stored row, a change still
// waiting for confirmation, whether the state is out of date, whether the
// site can switch it, and whether a power estimate is being measured.
//
// While the page waits on a change it asks again every few seconds, so this
// is also where a waiting plug is re-read from SmartThings and a due power
// estimate is finished.
export async function listPlugViews(only?: { id: string }) {
  const connection = await getSmartThingsConnection();

  if (connection.connected) {
    const active = activeCommandsByDevice(await loadCommandRows(), new Date());
    if (active.size > 0) {
      const linked = await prisma.smartPlug.findMany({
        where: { ...(only && { id: only.id }), smartthingsDeviceId: { not: "" } },
        select: { id: true, name: true, deviceId: true, smartthingsDeviceId: true },
      });
      const waiting = linked.filter((plug) => active.has(commandKeyFor(plug)));
      await Promise.all(waiting.map((plug) => refreshPlugFromSmartThings(plug, new Date())));
    }
  }

  let probing = await openProbePlugIds();
  if (probing.size > 0 && (!only || probing.has(only.id))) {
    if ((await finishProbes(new Date(), true)) > 0) probing = await openProbePlugIds();
  }

  const now = new Date();
  const [plugs, rows] = await Promise.all([
    prisma.smartPlug.findMany({ where: only ? { id: only.id } : {}, orderBy: { name: "asc" } }),
    loadCommandRows(),
  ]);
  const active = activeCommandsByDevice(rows, now);
  return plugs.map((plug) => ({
    ...toPlugView(plug, active, now),
    canSwitch: connection.connected && !!plug.smartthingsDeviceId,
    estimating: probing.has(plug.id),
  }));
}

export async function getPlugView(id: string) {
  const [view] = await listPlugViews({ id });
  return view ?? null;
}
