// Plug on/off commands that wait for the house relay.
//
// When the Tapo cloud can't switch a plug, the command is stored as a
// SystemStatus row (system = "tapo_command_<deviceId>") for the relay to
// collect on its next report. A command is only good for a short time: a
// heater or pump must never switch on minutes or days after someone tapped it.
//
// Lifecycle of a row:
//   pending  -> waiting for the relay to collect it
//   sent     -> handed to the relay, waiting for a report that shows the plug
//               in the requested state
// A row is deleted when the relay reports the requested state, when a newer
// command for the same plug replaces it, or when it expires.

export const PLUG_COMMAND_PREFIX = "tapo_command_";

// The relay reports every 30 seconds, so two minutes allows for a few missed
// reports and no more.
export const PLUG_COMMAND_TTL_MS = 2 * 60 * 1000;

// Plug state comes from the cloud sync (every 15 minutes) and the relay
// (every 30 seconds). Older than this, the page shows it as a last known value.
export const PLUG_STALE_AFTER_MS = 20 * 60 * 1000;

export type PlugAction = "turn_on" | "turn_off";
export type PlugCommandStatus = "pending" | "sent";

export interface PlugCommandRow {
  id: string;
  system: string;
  status: string;
  data: string;
  recordedAt: Date;
}

export interface PlugCommand {
  id: string;
  deviceId: string;
  action: PlugAction;
  status: PlugCommandStatus;
  queuedAt: Date;
  expiresAt: Date;
}

export interface ReportedPlugState {
  deviceId: string;
  isOn: boolean;
}

export interface PendingPlugChange {
  action: PlugAction;
  expiresAt: string;
}

// Commands are filed under the plug's Tapo device id, or its own id for a
// plug added by hand without one.
export function commandKeyFor(plug: { id: string; deviceId: string }): string {
  return plug.deviceId || plug.id;
}

export function commandSystemFor(deviceId: string): string {
  return `${PLUG_COMMAND_PREFIX}${deviceId}`;
}

export function isPlugAction(value: unknown): value is PlugAction {
  return value === "turn_on" || value === "turn_off";
}

export function actionTargetOn(action: PlugAction): boolean {
  return action === "turn_on";
}

// Rows written before this change carry only { deviceId, action } and the
// status "pending"; they parse the same way and expire from recordedAt.
export function parsePlugCommand(row: PlugCommandRow): PlugCommand | null {
  if (!row.system.startsWith(PLUG_COMMAND_PREFIX)) return null;
  const status = row.status;
  if (status !== "pending" && status !== "sent") return null;

  let data: unknown;
  try {
    data = JSON.parse(row.data);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;

  const { deviceId, action } = data as { deviceId?: unknown; action?: unknown };
  if (typeof deviceId !== "string" || deviceId.length === 0) return null;
  if (!isPlugAction(action)) return null;

  const queuedAt = new Date(row.recordedAt);
  if (Number.isNaN(queuedAt.getTime())) return null;

  return {
    id: row.id,
    deviceId,
    action,
    status,
    queuedAt,
    expiresAt: new Date(queuedAt.getTime() + PLUG_COMMAND_TTL_MS),
  };
}

export function isCommandExpired(command: PlugCommand, now: Date): boolean {
  return now.getTime() >= command.expiresAt.getTime();
}

// The newest unexpired command for each plug. Older ones are superseded.
export function activeCommandsByDevice(
  rows: PlugCommandRow[],
  now: Date
): Map<string, PlugCommand> {
  const active = new Map<string, PlugCommand>();
  for (const row of rows) {
    const command = parsePlugCommand(row);
    if (!command || isCommandExpired(command, now)) continue;
    const current = active.get(command.deviceId);
    if (!current || command.queuedAt.getTime() >= current.queuedAt.getTime()) {
      active.set(command.deviceId, command);
    }
  }
  return active;
}

export interface RelayPickupPlan {
  // Commands to hand to the relay in this response.
  deliver: { deviceId: string; action: PlugAction }[];
  // Rows to mark as sent, so they are not handed over twice.
  markSentIds: string[];
  // Expired, superseded, confirmed or unreadable rows.
  deleteIds: string[];
}

export function planRelayPickup(
  rows: PlugCommandRow[],
  reported: ReportedPlugState[],
  now: Date
): RelayPickupPlan {
  const active = activeCommandsByDevice(rows, now);
  const reportedByDevice = new Map(reported.map((plug) => [plug.deviceId, plug.isOn]));
  const activeIds = new Set([...active.values()].map((command) => command.id));

  const plan: RelayPickupPlan = { deliver: [], markSentIds: [], deleteIds: [] };

  for (const row of rows) {
    if (!activeIds.has(row.id)) plan.deleteIds.push(row.id);
  }

  for (const command of active.values()) {
    const reportedOn = reportedByDevice.get(command.deviceId);
    if (reportedOn !== undefined && reportedOn === actionTargetOn(command.action)) {
      // The relay already sees the plug in the requested state.
      plan.deleteIds.push(command.id);
      continue;
    }
    if (command.status === "pending") {
      plan.deliver.push({ deviceId: command.deviceId, action: command.action });
      plan.markSentIds.push(command.id);
    }
  }

  return plan;
}

export function pendingChangeFor(
  deviceId: string,
  active: Map<string, PlugCommand>
): PendingPlugChange | null {
  const command = active.get(deviceId);
  if (!command) return null;
  return { action: command.action, expiresAt: command.expiresAt.toISOString() };
}

export function isPlugStale(lastSeen: Date | string | null | undefined, now: Date): boolean {
  if (!lastSeen) return true;
  const seen = new Date(lastSeen).getTime();
  if (Number.isNaN(seen)) return true;
  return now.getTime() - seen > PLUG_STALE_AFTER_MS;
}

// What the Plugs page needs on top of the stored row: a change that is still
// waiting to be confirmed, and whether the stored state is out of date.
export function toPlugView<
  T extends { id: string; deviceId: string; lastSeen?: Date | string | null }
>(
  plug: T,
  active: Map<string, PlugCommand>,
  now: Date
): T & { pending: PendingPlugChange | null; stale: boolean } {
  return {
    ...plug,
    pending: pendingChangeFor(commandKeyFor(plug), active),
    stale: isPlugStale(plug.lastSeen, now),
  };
}

// Where a "toggle" should end up: the opposite of a change still waiting,
// otherwise the opposite of the stored state.
export function toggleTargetOn(isOn: boolean, pending: PlugCommand | undefined): boolean {
  if (pending) return !actionTargetOn(pending.action);
  return !isOn;
}
