import { prisma } from "@/lib/prisma";
import {
  getSmartThingsConnection,
  getSwitchState,
  keepSmartThingsSignedIn,
  listSwitchDevices,
  matchDevicesToPlugs,
  type SwitchState,
} from "@/lib/integrations/smartthings";
import {
  activeCommandsByDevice,
  actionTargetOn,
  commandKeyFor,
  commandSystemFor,
} from "@/lib/plug-commands";
import { finishProbes } from "@/lib/plug-power-estimate";

// SmartThings usually reports a new switch state within a second or two.
export const CONFIRM_DELAY_MS = 1_500;
export function waitForConfirm(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY_MS));
}

type PlugRow = { id: string; name: string; deviceId: string; smartthingsDeviceId: string };

// Pair plugs with SmartThings devices of the same name. Returns how many
// plugs are linked once it's done.
export async function linkPlugsToSmartThings(): Promise<number> {
  const plugs = await prisma.smartPlug.findMany({
    select: { id: true, name: true, smartthingsDeviceId: true },
  });
  if (plugs.every((plug) => plug.smartthingsDeviceId)) return plugs.length;

  const devices = await listSwitchDevices();
  const matches = matchDevicesToPlugs(devices, plugs);
  for (const [plugId, deviceId] of matches) {
    await prisma.smartPlug.update({ where: { id: plugId }, data: { smartthingsDeviceId: deviceId } });
  }
  return plugs.filter((plug) => plug.smartthingsDeviceId).length + matches.size;
}

// Store what SmartThings reports for a plug, and clear a waiting change that
// the plug now matches.
export async function recordSwitchState(plug: PlugRow, state: SwitchState, now: Date) {
  await prisma.smartPlug.update({
    where: { id: plug.id },
    data: {
      isOn: state.isOn,
      lastSeen: now,
      ...(state.powerW !== null && { powerW: state.powerW }),
      ...(state.powerW === null && !state.isOn && { powerW: 0 }),
    },
  });

  const key = commandKeyFor(plug);
  const system = commandSystemFor(key);
  const rows = await prisma.systemStatus.findMany({ where: { system }, orderBy: { recordedAt: "asc" } });
  if (rows.length === 0) return;
  const pending = activeCommandsByDevice(rows, now).get(key);
  if (!pending || actionTargetOn(pending.action) === state.isOn) {
    await prisma.systemStatus.deleteMany({ where: { system } });
  }
}

export async function refreshPlugFromSmartThings(plug: PlugRow, now: Date): Promise<SwitchState | null> {
  if (!plug.smartthingsDeviceId) return null;
  const state = await getSwitchState(plug.smartthingsDeviceId);
  if (state) await recordSwitchState(plug, state, now);
  return state;
}

// The 15-minute plug check: keep the sign-in fresh, link new plugs, read
// every linked plug and finish any power measurement that is due.
export async function syncSmartThingsPlugs(now = new Date()): Promise<{ linked: number; read: number }> {
  const connection = await getSmartThingsConnection();
  if (!connection.connected) return { linked: 0, read: 0 };

  await keepSmartThingsSignedIn();
  const linked = await linkPlugsToSmartThings();

  const plugs = await prisma.smartPlug.findMany({
    where: { smartthingsDeviceId: { not: "" } },
    select: { id: true, name: true, deviceId: true, smartthingsDeviceId: true },
  });
  const states = await Promise.all(plugs.map((plug) => getSwitchState(plug.smartthingsDeviceId)));
  let read = 0;
  for (const [index, plug] of plugs.entries()) {
    const state = states[index];
    if (!state) continue;
    await recordSwitchState(plug, state, now);
    read++;
  }

  await finishProbes(now, true);
  console.log(`[smartthings] Sync: ${linked} plug(s) linked, ${read} read`);
  return { linked, read };
}
