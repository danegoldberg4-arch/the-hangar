import { prisma } from "@/lib/prisma";
import { fetchPowerData } from "@/lib/integrations/selectlive";

// The plugs can't report their own power through SmartThings, so each switch
// is used as a measurement: the house load (from select.live) just before the
// switch is compared with the load a minute or more after it. Other things
// in the house switching at the same moment throw it off, so it is always
// shown as an estimate.

export const PROBE_PREFIX = "plug_power_probe_";
// select.live has to have a reading from at least this long after the switch.
export const SETTLE_MS = 60 * 1000;
// Give up on a measurement after this long.
export const PROBE_TTL_MS = 20 * 60 * 1000;
// The "before" reading must be this recent when the plug switches.
export const BEFORE_MAX_AGE_MS = 3 * 60 * 1000;
// A change smaller than this can't be told apart from the house's own drift.
export const MIN_ESTIMATE_W = 10;

export interface PowerProbe {
  plugId: string;
  targetOn: boolean;
  beforeW: number;
  beforeAt: string;
  switchedAt: string;
}

export interface LoadReading {
  loadW: number;
  observedAt: Date;
}

export function probeSystemFor(plugId: string): string {
  return `${PROBE_PREFIX}${plugId}`;
}

export function parseProbe(data: string): PowerProbe | null {
  try {
    const probe = JSON.parse(data) as Partial<PowerProbe>;
    if (
      typeof probe.plugId !== "string" ||
      typeof probe.targetOn !== "boolean" ||
      typeof probe.beforeW !== "number" ||
      typeof probe.beforeAt !== "string" ||
      typeof probe.switchedAt !== "string"
    ) {
      return null;
    }
    return probe as PowerProbe;
  } catch {
    return null;
  }
}

// A usable "before" reading: sampled at the house no later than the switch,
// and not long before it.
export function beforeReadingUsable(reading: LoadReading, switchedAt: Date): boolean {
  const age = switchedAt.getTime() - reading.observedAt.getTime();
  return age >= 0 && age <= BEFORE_MAX_AGE_MS && Number.isFinite(reading.loadW);
}

export function afterReadingUsable(reading: LoadReading, probe: PowerProbe): boolean {
  return reading.observedAt.getTime() >= new Date(probe.switchedAt).getTime() + SETTLE_MS;
}

export function probeExpired(probe: PowerProbe, now: Date): boolean {
  return now.getTime() - new Date(probe.switchedAt).getTime() > PROBE_TTL_MS;
}

// The plug's draw from the load step: up when it turned on, down when off.
export function estimateFromStep(probe: PowerProbe, afterW: number): number | null {
  const step = probe.targetOn ? afterW - probe.beforeW : probe.beforeW - afterW;
  if (!Number.isFinite(step) || step < MIN_ESTIMATE_W) return null;
  return Math.round(step);
}

// --- Database side ----------------------------------------------------------

async function liveLoad(): Promise<LoadReading | null> {
  try {
    const power = await fetchPowerData();
    if (!power?.observedAt) return null;
    return { loadW: power.loadW, observedAt: new Date(power.observedAt) };
  } catch {
    return null;
  }
}

// Started at the moment a plug is switched, alongside the command, so the
// switch isn't held up. select.live stamps each reading with when the house
// sampled it, so a reading sampled before the switch is still "before".
export async function readLoadBeforeSwitch(switchedAt: Date): Promise<LoadReading | null> {
  const live = await liveLoad();
  if (live && beforeReadingUsable(live, switchedAt)) return live;
  try {
    const stored = await prisma.powerReading.findFirst({
      where: { sourceTimestampTrusted: true, observedAt: { lte: switchedAt } },
      orderBy: { observedAt: "desc" },
      select: { loadW: true, observedAt: true },
    });
    return stored && beforeReadingUsable(stored, switchedAt) ? stored : null;
  } catch {
    return null;
  }
}

export async function openProbe(
  plugId: string,
  targetOn: boolean,
  before: LoadReading,
  switchedAt: Date
): Promise<void> {
  const system = probeSystemFor(plugId);
  const probe: PowerProbe = {
    plugId,
    targetOn,
    beforeW: before.loadW,
    beforeAt: before.observedAt.toISOString(),
    switchedAt: switchedAt.toISOString(),
  };
  await prisma.systemStatus.deleteMany({ where: { system } });
  await prisma.systemStatus.create({
    data: { system, status: "open", data: JSON.stringify(probe) },
  });
}

export async function openProbePlugIds(): Promise<Set<string>> {
  const rows = await prisma.systemStatus.findMany({
    where: { system: { startsWith: PROBE_PREFIX } },
    select: { data: true },
  });
  return new Set(
    rows.map((row) => parseProbe(row.data)?.plugId).filter((id): id is string => !!id)
  );
}

// Finish any measurement whose "after" reading is due. A live select.live
// read is made at most once per call, and only when a stored reading won't do.
export async function finishProbes(now: Date, allowLiveRead: boolean): Promise<number> {
  const rows = await prisma.systemStatus.findMany({
    where: { system: { startsWith: PROBE_PREFIX } },
    orderBy: { recordedAt: "asc" },
  });
  if (rows.length === 0) return 0;

  let live: LoadReading | null | undefined;
  let finished = 0;

  for (const row of rows) {
    const probe = parseProbe(row.data);
    if (!probe || probeExpired(probe, now)) {
      await prisma.systemStatus.deleteMany({ where: { id: row.id } });
      continue;
    }
    const due = new Date(new Date(probe.switchedAt).getTime() + SETTLE_MS);
    if (now < due) continue;

    const plug = await prisma.smartPlug.findUnique({ where: { id: probe.plugId } });
    if (!plug) {
      await prisma.systemStatus.deleteMany({ where: { id: row.id } });
      continue;
    }
    // Only measure a switch that actually happened.
    if (plug.isOn !== probe.targetOn) continue;

    const stored = await prisma.powerReading.findFirst({
      where: { sourceTimestampTrusted: true, observedAt: { gte: due } },
      orderBy: { observedAt: "asc" },
      select: { loadW: true, observedAt: true },
    });
    let after: LoadReading | null = stored;
    if (!after && allowLiveRead) {
      if (live === undefined) live = await liveLoad();
      after = live && afterReadingUsable(live, probe) ? live : null;
    }
    if (!after) continue;

    const estimate = estimateFromStep(probe, after.loadW);
    if (estimate !== null) {
      await prisma.smartPlug.update({
        where: { id: plug.id },
        data: { estimatedW: estimate, estimatedAt: after.observedAt },
      });
    }
    await prisma.systemStatus.deleteMany({ where: { id: row.id } });
    finished++;
  }
  return finished;
}
