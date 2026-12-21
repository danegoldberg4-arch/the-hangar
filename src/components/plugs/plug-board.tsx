"use client";

import { useState, useEffect, useCallback, useRef } from "react";

interface Plug {
  id: string;
  name: string;
  type: string;
  deviceId: string;
  room: string;
  isOn: boolean;
  powerW: number;
  automation: string;
  lastSeen: string | null;
  // A change that is waiting for the cloud or the house relay to confirm it.
  pending: { action: "turn_on" | "turn_off"; expiresAt: string } | null;
  // The stored state hasn't been read from the plug recently.
  stale: boolean;
  // The site can switch this plug (through SmartThings).
  canSwitch: boolean;
  // A power estimate from the house load is being measured.
  estimating: boolean;
  estimatedW: number | null;
  estimatedAt: string | null;
}

interface SmartThingsStatus {
  configured: boolean;
  connected: boolean;
  needsReconnect: boolean;
  canConnect: boolean;
}

// While a change is waiting, check back this often until it is confirmed or
// expires (a queued change lasts two minutes).
const PENDING_REFRESH_MS = 10_000;

function lastReadLabel(lastSeen: string | null): string {
  if (!lastSeen) return "Never read";
  const seen = new Date(lastSeen);
  if (Number.isNaN(seen.getTime())) return "Never read";
  return `Last read ${seen.toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

interface PlugAutomation {
  enabled: boolean;
  solarThresholdW: number;
  batteryThresholdPct: number;
  turnOffWhenBatteryBelow: number;
}

function parseAutomation(data: string): PlugAutomation {
  try {
    return { enabled: false, solarThresholdW: 2000, batteryThresholdPct: 80, turnOffWhenBatteryBelow: 50, ...JSON.parse(data) };
  } catch {
    return { enabled: false, solarThresholdW: 2000, batteryThresholdPct: 80, turnOffWhenBatteryBelow: 50 };
  }
}

export function PlugBoard() {
  const [plugs, setPlugs] = useState<Plug[]>([]);
  const [loading, setLoading] = useState(true);
  const [toggling, setToggling] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  // Plugs whose waiting change ran out without the plug switching.
  const [notSwitched, setNotSwitched] = useState<string[]>([]);
  const plugsRef = useRef<Plug[]>([]);
  const [smartThings, setSmartThings] = useState<SmartThingsStatus | null>(null);
  const [toggleMessage, setToggleMessage] = useState<string | null>(null);

  useEffect(() => {
    plugsRef.current = plugs;
  }, [plugs]);

  const loadPlugs = useCallback(async () => {
    try {
      const [res, status] = await Promise.all([
        fetch("/api/plugs", { credentials: "same-origin" }),
        fetch("/api/smartthings/status", { credentials: "same-origin" }).catch(() => null),
      ]);
      if (status?.ok) setSmartThings(await status.json());
      if (!res.ok) return;
      const next: Plug[] = await res.json();
      const failed = plugsRef.current
        .filter((before) => {
          if (!before.pending) return false;
          const after = next.find((p) => p.id === before.id);
          return !!after && !after.pending && after.isOn !== (before.pending.action === "turn_on");
        })
        .map((p) => p.id);
      if (failed.length > 0) {
        setNotSwitched((current) => [...current.filter((id) => !failed.includes(id)), ...failed]);
      }
      setPlugs(next);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPlugs();
  }, [loadPlugs]);

  const hasPending = plugs.some((p) => p.pending || p.estimating);
  useEffect(() => {
    if (!hasPending) return;
    const timer = setInterval(loadPlugs, PENDING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [hasPending, loadPlugs]);

  async function togglePlug(id: string) {
    const plug = plugs.find((p) => p.id === id);
    if (!plug || toggling) return;

    // Ask for the opposite of what the page shows: a change still waiting
    // counts as where the plug is heading.
    const showsOn = plug.pending ? plug.pending.action === "turn_on" : plug.isOn;
    setToggling(id);
    setToggleError(null);
    setToggleMessage(null);
    setNotSwitched((current) => current.filter((other) => other !== id));

    try {
      const res = await fetch(`/api/plugs/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: showsOn ? "turn_off" : "turn_on" }),
      });
      const updated = await res.json().catch(() => null);
      if (res.ok && updated) {
        setPlugs((prev) => prev.map((p) => (p.id === id ? { ...updated } : p)));
      } else {
        setToggleError(id);
        setToggleMessage(typeof updated?.error === "string" ? updated.error : null);
      }
    } catch {
      setToggleError(id);
    } finally {
      setToggling(null);
    }
  }

  async function updateAutomation(id: string, automation: Partial<PlugAutomation>) {
    const res = await fetch(`/api/plugs/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ automation }),
    });
    if (res.ok) await loadPlugs();
  }

  async function deletePlug(id: string) {
    await fetch(`/api/plugs/${id}`, { method: "DELETE", credentials: "same-origin" });
    await loadPlugs();
  }

  return (
    <div className="space-y-6">
      {smartThings && !smartThings.connected && (
        <div className="card-surface p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-galv-dim leading-relaxed">
            {!smartThings.configured
              ? "Remote switching needs SmartThings, which isn't set up on the server yet."
              : smartThings.needsReconnect
                ? "The SmartThings sign-in has run out, so the plugs can't be switched until it's connected again."
                : "Remote switching goes through SmartThings. Connect it to switch the plugs from here."}
            {smartThings.configured && !smartThings.canConnect && " An admin can connect it."}
          </p>
          {smartThings.configured && smartThings.canConnect && (
            <a
              href="/api/smartthings/connect"
              className="font-narrow uppercase tracking-wider text-xs font-bold px-3 py-2 rounded-md bg-steel-3 border border-line text-paper hover:border-iron"
            >
              {smartThings.needsReconnect ? "Reconnect SmartThings" : "Connect SmartThings"}
            </a>
          )}
        </div>
      )}

      <div className="card-surface p-4">
        <p className="text-sm text-galv-dim leading-relaxed">
          Plugs switch through SmartThings. Power is estimated from the change in the house load when a plug switches on, so it&apos;s approximate. Solar automation isn&apos;t active yet: you can save settings, but nothing switches the plugs from them.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {loading ? (
          <div className="card-surface p-6 col-span-full">
            <div className="skeleton h-4 w-32 rounded mb-3" />
            <div className="skeleton h-8 w-full rounded" />
          </div>
        ) : plugs.length === 0 ? (
          <div className="card-surface p-8 text-center fade-in col-span-full">
            <svg viewBox="0 0 24 24" className="w-12 h-12 stroke-galv-dim fill-none mx-auto mb-4" strokeWidth={1}>
              <path d="M12 2v8M6.4 6.4l1.4 1.4M17.6 6.4l-1.4 1.4M3 12h2M19 12h2M6.4 17.6l1.4-1.4M17.6 17.6l-1.4-1.4M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z" />
            </svg>
            <p className="text-sm text-galv-dim">
              No plugs found. Set up your Tapo account in Vercel env vars and the plugs will sync automatically.
            </p>
          </div>
        ) : (
          plugs.map((plug, index) => {
            const auto = parseAutomation(plug.automation);
            const isToggling = toggling === plug.id;
            const pendingOn = plug.pending ? plug.pending.action === "turn_on" : null;
            const statusLabel =
              pendingOn !== null
                ? pendingOn
                  ? "Turning on"
                  : "Turning off"
                : plug.stale
                  ? plug.lastSeen
                    ? `Last known ${plug.isOn ? "on" : "off"}`
                    : "Unknown"
                  : plug.isOn
                    ? "On"
                    : "Off";

            return (
              <div
                key={plug.id}
                className="card-surface p-5 fade-in-up"
                style={{ animationDelay: `${index * 60}ms` }}
              >
                {/* Header row */}
                <div className="flex items-start justify-between mb-4">
                  <div className="flex items-center gap-4">
                    <button
                      onClick={() => togglePlug(plug.id)}
                      disabled={isToggling || !plug.canSwitch}
                      title={plug.canSwitch ? undefined : "Remote switching isn't set up for this plug"}
                      className={`plug-toggle w-14 h-14 rounded-full flex items-center justify-center flex-none transition-all duration-300 ${
                        plug.isOn
                          ? "on bg-green-950/50 border-2 border-green-600/40"
                          : "off bg-steel-3 border-2 border-line"
                      } ${isToggling ? "opacity-50 cursor-wait" : plug.canSwitch ? "cursor-pointer hover:scale-105" : "opacity-40 cursor-not-allowed"}`}
                      aria-label={
                        (pendingOn ?? plug.isOn) ? "Turn off" : "Turn on"
                      }
                    >
                      {isToggling ? (
                        <svg viewBox="0 0 24 24" className="w-6 h-6 text-galv animate-spin" fill="none" stroke="currentColor" strokeWidth={2}>
                          <path d="M21 12a9 9 0 1 1-6.219-8.56" strokeLinecap="round" />
                        </svg>
                      ) : (
                        <svg
                          viewBox="0 0 24 24"
                          className={`w-6 h-6 transition-colors ${plug.isOn ? "text-green-400" : "text-galv-dim"}`}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={1.5}
                        >
                          <path d="M12 2v8M6.4 6.4l1.4 1.4M17.6 6.4l-1.4 1.4M3 12h2M19 12h2M6.4 17.6l1.4-1.4M17.6 17.6l-1.4-1.4M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z" />
                        </svg>
                      )}
                    </button>
                    <div>
                      <div className="font-narrow font-bold text-base text-paper">{plug.name}</div>
                      <div className="font-narrow text-xs text-galv-dim mt-0.5">
                        {plug.room || "No room"} · {plug.type}
                      </div>
                    </div>
                  </div>
                  <button
                    onClick={() => deletePlug(plug.id)}
                    className="text-galv-dim hover:text-red-400 transition-colors p-1.5 rounded hover:bg-steel-3"
                    aria-label="Delete"
                  >
                    <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={1.5}>
                      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                    </svg>
                  </button>
                </div>

                {/* Power reading */}
                <div className="flex items-center justify-between mb-4 pb-4 border-b border-line">
                  <div className="flex items-center gap-3">
                    <span
                      className={`font-narrow uppercase tracking-wider text-xs font-bold px-3 py-1.5 rounded-md ${
                        pendingOn !== null
                          ? "text-amber-400 bg-amber-950/30"
                          : plug.stale
                            ? "text-galv-dim bg-steel-3 border border-dashed border-line"
                            : plug.isOn
                              ? "text-green-400 bg-green-950/30"
                              : "text-galv-dim bg-steel-3"
                      }`}
                    >
                      {statusLabel}
                    </span>
                    {toggleError === plug.id && (
                      <span className="font-narrow text-xs text-red-400">
                        {toggleMessage ?? "Couldn't send. Try again."}
                      </span>
                    )}
                    {toggleError !== plug.id && notSwitched.includes(plug.id) && (
                      <span className="font-narrow text-xs text-red-400">
                        Didn&apos;t switch. The plug may be offline.
                      </span>
                    )}
                    {auto.enabled && (
                      <span className="font-narrow uppercase tracking-wider text-[0.6rem] text-galv-dim border border-line bg-steel-3 px-2 py-1 rounded">
                        Auto (not active)
                      </span>
                    )}
                  </div>
                  <div className="text-right">
                    {(() => {
                      const metered = plug.powerW > 0 && !plug.stale;
                      const estimate = !metered && plug.isOn && plug.estimatedW ? plug.estimatedW : null;
                      const value = metered
                        ? plug.powerW.toFixed(0)
                        : estimate !== null
                          ? `≈${estimate.toFixed(0)}`
                          : plug.stale && !plug.lastSeen
                            ? "–"
                            : plug.isOn
                              ? "–"
                              : "0";
                      const caption = plug.estimating
                        ? "Measuring"
                        : metered
                          ? "Now"
                          : estimate !== null
                            ? "Estimate from house load"
                            : plug.stale
                              ? lastReadLabel(plug.lastSeen)
                              : plug.isOn
                                ? "Not measured yet"
                                : "Now";
                      return (
                        <>
                          <div className={`font-narrow font-bold text-2xl ${metered || estimate !== null ? "text-amber-400" : "text-galv-dim"}`}>
                            {value}
                            <span className="text-sm text-galv-dim ml-1">W</span>
                          </div>
                          <div className="font-narrow uppercase tracking-wider text-[0.55rem] text-galv-dim">
                            {caption}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>

                {/* Solar automation — always visible */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-narrow uppercase tracking-wider text-xs text-galv flex items-center gap-2">
                      <svg viewBox="0 0 24 24" className="w-4 h-4 text-amber-400" fill="none" stroke="currentColor" strokeWidth={1.5}>
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 3v1M12 20v1M3 12h1M20 12h1M5.6 5.6l.7.7M17.7 17.7l.7.7M5.6 18.4l.7-.7M17.7 6.3l.7-.7" />
                      </svg>
                      Solar Automation
                      <span className="font-narrow uppercase tracking-wider text-[0.55rem] text-galv-dim border border-line rounded px-1.5 py-0.5">
                        Not active yet
                      </span>
                    </span>
                    <button
                      onClick={() => updateAutomation(plug.id, { enabled: !auto.enabled })}
                      className={`relative w-11 h-6 rounded-full transition-colors duration-300 ${
                        auto.enabled ? "bg-amber-400" : "bg-steel-3 border border-line"
                      }`}
                      aria-label="Save solar automation setting (not active yet)"
                    >
                      <span
                        className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform duration-300 ${
                          auto.enabled ? "translate-x-5" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>

                  {auto.enabled && (
                    <div className="space-y-3 fade-in">
                      <div className="grid grid-cols-3 gap-3">
                        <div>
                          <label className="font-narrow uppercase tracking-wider text-[0.6rem] text-galv-dim block mb-1">
                            Turn on when solar above
                          </label>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              value={auto.solarThresholdW}
                              onChange={(e) => updateAutomation(plug.id, { solarThresholdW: parseInt(e.target.value) || 0 })}
                              className="w-full bg-steel-3 border border-line rounded-lg px-3 py-2 text-paper text-sm focus:border-iron focus:outline-none transition-colors"
                            />
                            <span className="font-narrow text-xs text-galv-dim">W</span>
                          </div>
                        </div>
                        <div>
                          <label className="font-narrow uppercase tracking-wider text-[0.6rem] text-galv-dim block mb-1">
                            And battery above
                          </label>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              value={auto.batteryThresholdPct}
                              onChange={(e) => updateAutomation(plug.id, { batteryThresholdPct: parseInt(e.target.value) || 0 })}
                              className="w-full bg-steel-3 border border-line rounded-lg px-3 py-2 text-paper text-sm focus:border-iron focus:outline-none transition-colors"
                            />
                            <span className="font-narrow text-xs text-galv-dim">%</span>
                          </div>
                        </div>
                        <div>
                          <label className="font-narrow uppercase tracking-wider text-[0.6rem] text-galv-dim block mb-1">
                            Turn off when battery below
                          </label>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              value={auto.turnOffWhenBatteryBelow}
                              onChange={(e) => updateAutomation(plug.id, { turnOffWhenBatteryBelow: parseInt(e.target.value) || 0 })}
                              className="w-full bg-steel-3 border border-line rounded-lg px-3 py-2 text-paper text-sm focus:border-iron focus:outline-none transition-colors"
                            />
                            <span className="font-narrow text-xs text-galv-dim">%</span>
                          </div>
                        </div>
                      </div>
                      <div className="bg-amber-950/20 border border-amber-800/20 rounded-lg p-3 fade-in">
                        <p className="text-xs text-galv-dim leading-relaxed">
                          Not active yet. When it is, this will turn on when solar &gt; {auto.solarThresholdW}W and battery &gt; {auto.batteryThresholdPct}%, and off when battery drops below {auto.turnOffWhenBatteryBelow}%.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
