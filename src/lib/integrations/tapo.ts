import { prisma } from "@/lib/prisma";
import axios from "axios";
import { v4 as uuidv4 } from "uuid";

const EMAIL = process.env.TAPO_EMAIL;
const PASSWORD = process.env.TAPO_PASSWORD;

interface TapoCloudDevice {
  deviceId: string;
  deviceName: string;
  alias: string;
  deviceModel: string;
  deviceType: string;
  status: number;
  appServerUrl: string;
  fwVer: string;
  deviceMac: string;
  hwId: string;
  oemId: string;
  deviceHwVer: string;
  deviceRegion: string;
  isSameRegion: boolean;
  role: number;
  accountApiUrl: string;
  appServerUrlV2: string;
  lastBindTime: number;
}

function decodeTapoName(name: string): string {
  try {
    // Tapo API returns base64-encoded names
    const decoded = Buffer.from(name, "base64").toString("utf-8");
    // If it looks like valid text, use it; otherwise use the original
    if (decoded && /^[\x20-\x7E]+$/.test(decoded)) {
      return decoded.trim();
    }
  } catch {
    // Not base64
  }
  return name.trim();
}

// Describe a failed request without the request itself: an axios error
// carries its config, which holds the cloud token (and on login, the
// password), so it must never be logged whole.
function describeError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    return [err.code, status ? `HTTP ${status}` : null, err.message].filter(Boolean).join(" ");
  }
  return err instanceof Error ? err.message : "unknown error";
}

// Last four characters only, enough to tell plugs apart in the logs.
function shortId(deviceId: string): string {
  return deviceId.slice(-4);
}

let cachedToken: string | null = null;
let cachedBaseUrl: string | null = null;
let tokenExpiry = 0;

// Try different regional endpoints
const REGION_URLS = [
  "https://aps1-wap.tplinkcloud.com/",  // Asia Pacific (AU)
  "https://use1-wap.tplinkcloud.com/",  // US East
  "https://eu-wap.tplinkcloud.com/",    // Europe
  "https://aps1-wap.tplinknbu.com/",    // AP alternate
];

async function login(): Promise<{ token: string; baseUrl: string } | null> {
  if (!EMAIL || !PASSWORD) {
    console.error("[tapo] Missing TAPO_EMAIL or TAPO_PASSWORD");
    return null;
  }

  if (cachedToken && cachedBaseUrl && Date.now() < tokenExpiry) {
    return { token: cachedToken, baseUrl: cachedBaseUrl };
  }

  const loginRequest = {
    method: "login",
    params: {
      appType: "Tapo_Android",
      cloudUserName: EMAIL,
      cloudPassword: PASSWORD,
      terminalUUID: uuidv4(),
    },
  };

  // Try each regional URL
  for (const url of REGION_URLS) {
    try {
      const response = await axios({
        method: "post",
        url,
        data: loginRequest,
        timeout: 10000,
      });

      if (response.data?.error_code === 0 && response.data?.result?.token) {
        const token: string = response.data.result.token;
        cachedToken = token;
        cachedBaseUrl = url;
        tokenExpiry = Date.now() + 23 * 60 * 60 * 1000;
        console.log("[tapo] Logged in via", url);
        return { token, baseUrl: url };
      }
    } catch {
      // Try next region
    }
  }

  console.error("[tapo] Login failed on all regional endpoints");
  return null;
}

async function listDevices(): Promise<TapoCloudDevice[]> {
  const auth = await login();
  if (!auth) return [];

  try {
    const response = await axios({
      method: "post",
      url: auth.baseUrl,
      data: { method: "getDeviceList" },
      params: { token: auth.token },
      timeout: 10000,
    });

    if (response.data?.error_code !== 0) {
      console.error("[tapo] List devices error:", response.data?.error_code, response.data?.msg);
      return [];
    }

    return (response.data?.result?.deviceList || []) as TapoCloudDevice[];
  } catch (err) {
    console.error("[tapo] List devices failed:", describeError(err));
    return [];
  }
}

async function sendDeviceCommand(
  device: TapoCloudDevice,
  token: string,
  request: Record<string, unknown>
): Promise<boolean> {
  try {
    const deviceRequest = {
      method: "passthrough",
      params: {
        deviceId: device.deviceId,
        requestData: JSON.stringify(request),
      },
    };

    const response = await axios({
      method: "post",
      url: device.appServerUrl,
      data: deviceRequest,
      params: { token },
      timeout: 15000,
    });

    if (response.data?.error_code !== 0) {
      console.error("[tapo] Command error:", response.data?.error_code, response.data?.msg);
      return false;
    }

    return true;
  } catch (err) {
    console.error("[tapo] Command failed:", describeError(err));
    return false;
  }
}

async function getDeviceInfo(
  device: TapoCloudDevice,
  token: string,
  timeoutMs = 15000
): Promise<{ device_on: boolean; current_power?: number } | null> {
  try {
    const response = await axios({
      method: "post",
      url: device.appServerUrl,
      data: {
        method: "passthrough",
        params: {
          deviceId: device.deviceId,
          requestData: JSON.stringify({
            system: { get_sysinfo: null },
            "smartlife.iot.dimmer": { get_dimmer_parameters: null },
            "smartlife.iot.common.emeter": {
              get_realtime: null,
              get_monthstat: { year: new Date().getFullYear() },
              get_daystat: { month: new Date().getMonth() + 1, year: new Date().getFullYear() },
            },
          }),
        },
      },
      params: { token },
      timeout: timeoutMs,
    });

    if (response.data?.error_code !== 0) {
      console.error(
        "[tapo] Read error:",
        shortId(device.deviceId),
        device.deviceModel,
        response.data?.error_code,
        response.data?.msg
      );
      return null;
    }

    const responseData = JSON.parse(response.data?.result?.responseData || "{}");
    const sysInfo = responseData?.system?.get_sysinfo;
    const emeter = responseData?.["smartlife.iot.common.emeter"]?.get_realtime;

    // No on/off value means the read didn't work. Report it as a failed read
    // rather than as a plug that is off.
    if (typeof sysInfo?.device_on !== "boolean") {
      console.error(
        "[tapo] Read had no on/off state:",
        shortId(device.deviceId),
        device.deviceModel,
        "keys:",
        Object.keys(responseData ?? {}).join(",") || "none",
        "sysinfo error:",
        responseData?.system?.get_sysinfo?.err_code ?? responseData?.error_code ?? "none"
      );
      return null;
    }

    return {
      device_on: sysInfo.device_on,
      current_power: emeter?.power_mw ? emeter.power_mw / 1000 : undefined,  // mW to W
    };
  } catch (err) {
    console.error("[tapo] Read failed:", shortId(device.deviceId), describeError(err));
    return null;
  }
}

// A sync makes one cloud call per plug. Run them together, each with a
// shorter limit, so the whole sync fits well inside the cron route's limit.
const SYNC_DEVICE_TIMEOUT_MS = 8_000;

export async function syncDevicesToDb(): Promise<number> {
  const auth = await login();
  if (!auth) return 0;

  const devices = (await listDevices()).filter((device) => device.deviceId);
  if (devices.length === 0) return 0;

  const existingPlugs = await prisma.smartPlug.findMany({
    where: { deviceId: { in: devices.map((device) => device.deviceId) } },
    select: { id: true, deviceId: true, smartthingsDeviceId: true },
  });
  const existingByDeviceId = new Map(existingPlugs.map((plug) => [plug.deviceId, plug.id]));
  // Plugs linked to SmartThings are read there. Tapo's cloud answers
  // "Device is offline" for these plugs, so only the list and names come
  // from it.
  const viaSmartThings = new Set(
    existingPlugs.filter((plug) => plug.smartthingsDeviceId).map((plug) => plug.deviceId)
  );
  const infos = await Promise.all(
    devices.map((device) =>
      viaSmartThings.has(device.deviceId)
        ? Promise.resolve(null)
        : getDeviceInfo(device, auth.token, SYNC_DEVICE_TIMEOUT_MS)
    )
  );

  let synced = 0;
  for (const [index, device] of devices.entries()) {
    const deviceId = device.deviceId;
    const info = infos[index];
    const existingId = existingByDeviceId.get(deviceId);
    // A failed read keeps the last known state and its lastSeen time, so the
    // page can show it as out of date instead of as off at 0 W.
    const reading = info
      ? { isOn: info.device_on, powerW: info.current_power ?? 0, lastSeen: new Date() }
      : null;

    if (existingId) {
      const data = {
        ...reading,
        ...(device.alias && { name: decodeTapoName(device.alias) }),
      };
      if (Object.keys(data).length > 0) {
        await prisma.smartPlug.update({ where: { id: existingId }, data });
      }
    } else {
      await prisma.smartPlug.create({
        data: {
          name: decodeTapoName(device.alias || `Plug ${deviceId.slice(-4)}`),
          type: "tapo",
          deviceId,
          ...(reading ?? { isOn: false, powerW: 0 }),
        },
      });
    }
    synced++;
  }

  const read = infos.filter(Boolean).length;
  console.log(
    `[tapo] Sync: ${devices.length} plug(s) listed, ${read} read, ${viaSmartThings.size} via SmartThings`
  );
  return synced;
}

export async function setDevicePower(deviceId: string, on: boolean): Promise<boolean> {
  const auth = await login();
  if (!auth) return false;

  const devices = await listDevices();
  const device = devices.find((d) => d.deviceId === deviceId);
  if (!device) {
    console.error("[tapo] Device not found:", deviceId);
    return false;
  }

  // Clear token cache to get a fresh token for the command
  cachedToken = null;

  const freshAuth = await login();
  if (!freshAuth) return false;

  const success = await sendDeviceCommand(device, freshAuth.token, {
    system: {
      set_relay_state: {
        state: on ? 1 : 0,
      },
    },
  });

  if (success) {
    // The cloud accepted the command. Read the plug back so the stored state
    // is what the plug reports, not just what was asked for.
    const info = await getDeviceInfo(device, freshAuth.token);
    await prisma.smartPlug.updateMany({
      where: { deviceId },
      data: info
        ? { isOn: info.device_on, powerW: info.current_power ?? 0, lastSeen: new Date() }
        : { isOn: on, lastSeen: new Date() },
    });
  }

  return success;
}
