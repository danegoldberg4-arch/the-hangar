import { prisma } from "@/lib/prisma";
import { fetchWithTimeout } from "@/lib/integrations/http";
import { openSecret, sealSecret } from "@/lib/secret-box";

// Switches the Tapo plugs through SmartThings. Tapo's own cloud no longer
// answers the commands this site can send ("Device is offline"), but a Tapo
// account linked in the SmartThings app can be switched through SmartThings'
// public API.
//
// Sign-in is OAuth: an access token lasts about a day and each refresh token
// works once, so the newest pair is kept (encrypted) in IntegrationCredential
// and refreshed before it runs out.

const API_BASE = "https://api.smartthings.com";
export const SMARTTHINGS_AUTHORIZE_URL = `${API_BASE}/oauth/authorize`;
const TOKEN_URL = `${API_BASE}/oauth/token`;
// Read devices and send them commands. No permission to change or delete them.
export const SMARTTHINGS_SCOPES = ["r:devices:*", "x:devices:*"];
const CREDENTIAL_ID = "smartthings";
// Holds the random state between sending an admin to SmartThings and their return.
export const SMARTTHINGS_STATE_COOKIE = "smartthings_oauth_state";
const SECRET_PURPOSE = "smartthings-oauth";
// Refresh when less than this is left on the access token.
const REFRESH_MARGIN_MS = 2 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;

export interface SmartThingsTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  // Set when a refresh was refused and the account has to be connected again.
  needsReconnect?: boolean;
}

export interface SmartThingsDevice {
  deviceId: string;
  label: string;
}

export interface SwitchState {
  isOn: boolean;
  powerW: number | null;
}

export function smartThingsConfigured(): boolean {
  return !!process.env.SMARTTHINGS_CLIENT_ID && !!process.env.SMARTTHINGS_CLIENT_SECRET;
}

export function callbackUrl(origin: string): string {
  return `${origin}/api/smartthings/callback`;
}

export function buildAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SMARTTHINGS_SCOPES.join(" "),
    state,
  });
  return `${SMARTTHINGS_AUTHORIZE_URL}?${params.toString()}`;
}

export function parseTokenResponse(body: unknown, now: number): SmartThingsTokens | null {
  if (!body || typeof body !== "object") return null;
  const { access_token, refresh_token, expires_in } = body as Record<string, unknown>;
  if (typeof access_token !== "string" || typeof refresh_token !== "string") return null;
  const seconds = typeof expires_in === "number" && expires_in > 0 ? expires_in : 24 * 60 * 60;
  return { accessToken: access_token, refreshToken: refresh_token, expiresAt: now + seconds * 1000 };
}

export function needsRefresh(tokens: SmartThingsTokens, now: number): boolean {
  return tokens.expiresAt - now < REFRESH_MARGIN_MS;
}

// SmartThings reports a switch as components.main.switch.switch.value.
export function parseSwitchStatus(body: unknown): SwitchState | null {
  if (!body || typeof body !== "object") return null;
  const main = body as Record<string, unknown>;
  const value = (main.switch as { switch?: { value?: unknown } } | undefined)?.switch?.value;
  if (value !== "on" && value !== "off") return null;
  const power = (main.powerMeter as { power?: { value?: unknown } } | undefined)?.power?.value;
  return {
    isOn: value === "on",
    powerW: typeof power === "number" && Number.isFinite(power) && power >= 0 ? power : null,
  };
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Pair each plug with the SmartThings device of the same name. A name that
// two devices share is skipped rather than guessed.
export function matchDevicesToPlugs(
  devices: SmartThingsDevice[],
  plugs: { id: string; name: string; smartthingsDeviceId: string }[]
): Map<string, string> {
  const byName = new Map<string, SmartThingsDevice[]>();
  for (const device of devices) {
    const key = normalizeName(device.label);
    if (!key) continue;
    byName.set(key, [...(byName.get(key) ?? []), device]);
  }
  const taken = new Set(plugs.map((plug) => plug.smartthingsDeviceId).filter(Boolean));
  const matches = new Map<string, string>();
  for (const plug of plugs) {
    if (plug.smartthingsDeviceId) continue;
    const candidates = (byName.get(normalizeName(plug.name)) ?? []).filter(
      (device) => !taken.has(device.deviceId)
    );
    if (candidates.length !== 1) continue;
    matches.set(plug.id, candidates[0].deviceId);
    taken.add(candidates[0].deviceId);
  }
  return matches;
}

// --- Stored sign-in ---------------------------------------------------------

interface StoredCredential {
  tokens: SmartThingsTokens;
  version: number;
}

async function loadCredential(): Promise<StoredCredential | null> {
  const row = await prisma.integrationCredential.findUnique({ where: { id: CREDENTIAL_ID } });
  if (!row) return null;
  const plain = openSecret(SECRET_PURPOSE, row.data);
  if (!plain) return null;
  try {
    return { tokens: JSON.parse(plain) as SmartThingsTokens, version: row.version };
  } catch {
    return null;
  }
}

export async function saveNewConnection(tokens: SmartThingsTokens): Promise<void> {
  const data = sealSecret(SECRET_PURPOSE, JSON.stringify(tokens));
  await prisma.integrationCredential.upsert({
    where: { id: CREDENTIAL_ID },
    create: { id: CREDENTIAL_ID, data, version: 1 },
    update: { data, version: { increment: 1 } },
  });
}

// Writes only if nobody else changed the row since it was read.
async function replaceCredential(tokens: SmartThingsTokens, version: number): Promise<boolean> {
  const result = await prisma.integrationCredential.updateMany({
    where: { id: CREDENTIAL_ID, version },
    data: { data: sealSecret(SECRET_PURPOSE, JSON.stringify(tokens)), version: version + 1 },
  });
  return result.count === 1;
}

export interface SmartThingsConnection {
  configured: boolean;
  connected: boolean;
  needsReconnect: boolean;
}

export async function getSmartThingsConnection(): Promise<SmartThingsConnection> {
  const configured = smartThingsConfigured();
  if (!configured) return { configured, connected: false, needsReconnect: false };
  const stored = await loadCredential();
  if (!stored) return { configured, connected: false, needsReconnect: false };
  const needsReconnect = !!stored.tokens.needsReconnect;
  return { configured, connected: !needsReconnect, needsReconnect };
}

async function postToken(form: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const clientId = process.env.SMARTTHINGS_CLIENT_ID ?? "";
  const clientSecret = process.env.SMARTTHINGS_CLIENT_SECRET ?? "";
  const res = await fetchWithTimeout(
    TOKEN_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ ...form, client_id: clientId }).toString(),
    },
    REQUEST_TIMEOUT_MS
  );
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Leave body empty
  }
  return { status: res.status, body };
}

export async function exchangeCode(code: string, redirectUri: string): Promise<SmartThingsTokens | null> {
  const { status, body } = await postToken({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  if (status !== 200) {
    console.error("[smartthings] Code exchange refused: HTTP", status);
    return null;
  }
  return parseTokenResponse(body, Date.now());
}

async function refresh(stored: StoredCredential): Promise<SmartThingsTokens | null> {
  const { status, body } = await postToken({
    grant_type: "refresh_token",
    refresh_token: stored.tokens.refreshToken,
  });

  if (status === 200) {
    const tokens = parseTokenResponse(body, Date.now());
    if (!tokens) return null;
    if (await replaceCredential(tokens, stored.version)) return tokens;
    // Another request refreshed first; its tokens are the ones to use.
    return (await loadCredential())?.tokens ?? null;
  }

  // A refused refresh may only mean another request used the token first.
  const latest = await loadCredential();
  if (latest && latest.version !== stored.version && !latest.tokens.needsReconnect) {
    return latest.tokens;
  }
  if (status === 400 || status === 401) {
    console.error("[smartthings] Refresh refused; SmartThings has to be connected again");
    await replaceCredential({ ...stored.tokens, needsReconnect: true }, stored.version);
  } else {
    console.error("[smartthings] Refresh failed: HTTP", status);
  }
  return null;
}

async function accessToken(forceRefresh = false): Promise<string | null> {
  if (!smartThingsConfigured()) return null;
  const stored = await loadCredential();
  if (!stored || stored.tokens.needsReconnect) return null;
  if (!forceRefresh && !needsRefresh(stored.tokens, Date.now())) return stored.tokens.accessToken;
  const tokens = await refresh(stored);
  if (tokens) return tokens.accessToken;
  // A failed refresh with time left on the old token can still use it.
  return !forceRefresh && stored.tokens.expiresAt > Date.now() ? stored.tokens.accessToken : null;
}

// Keeps the sign-in fresh even on days nobody switches a plug.
export async function keepSmartThingsSignedIn(): Promise<void> {
  await accessToken();
}

async function api(path: string, init?: RequestInit): Promise<Response | null> {
  let token = await accessToken();
  if (!token) return null;
  const send = (bearer: string) =>
    fetchWithTimeout(
      `${API_BASE}${path}`,
      {
        ...init,
        headers: { ...init?.headers, Authorization: `Bearer ${bearer}`, Accept: "application/json" },
      },
      REQUEST_TIMEOUT_MS
    );
  let res = await send(token);
  if (res.status === 401) {
    token = await accessToken(true);
    if (!token) return null;
    res = await send(token);
  }
  return res;
}

export async function listSwitchDevices(): Promise<SmartThingsDevice[]> {
  try {
    const res = await api("/v1/devices?capability=switch");
    if (!res?.ok) {
      if (res) console.error("[smartthings] Device list failed: HTTP", res.status);
      return [];
    }
    const body = (await res.json()) as { items?: { deviceId?: unknown; label?: unknown; name?: unknown }[] };
    return (body.items ?? [])
      .filter((item) => typeof item.deviceId === "string")
      .map((item) => ({
        deviceId: item.deviceId as string,
        label: typeof item.label === "string" && item.label ? item.label : String(item.name ?? ""),
      }));
  } catch (err) {
    console.error("[smartthings] Device list failed:", err instanceof Error ? err.message : "error");
    return [];
  }
}

export async function getSwitchState(deviceId: string): Promise<SwitchState | null> {
  try {
    const res = await api(`/v1/devices/${encodeURIComponent(deviceId)}/components/main/status`);
    if (!res?.ok) {
      if (res) console.error("[smartthings] Status read failed: HTTP", res.status);
      return null;
    }
    return parseSwitchStatus(await res.json());
  } catch (err) {
    console.error("[smartthings] Status read failed:", err instanceof Error ? err.message : "error");
    return null;
  }
}

export async function sendSwitch(deviceId: string, on: boolean): Promise<boolean> {
  try {
    const res = await api(`/v1/devices/${encodeURIComponent(deviceId)}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commands: [{ component: "main", capability: "switch", command: on ? "on" : "off" }],
      }),
    });
    if (!res?.ok) {
      if (res) console.error("[smartthings] Switch command refused: HTTP", res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[smartthings] Switch command failed:", err instanceof Error ? err.message : "error");
    return false;
  }
}
