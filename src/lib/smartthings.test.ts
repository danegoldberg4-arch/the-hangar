import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SMARTTHINGS_SCOPES,
  buildAuthorizeUrl,
  matchDevicesToPlugs,
  needsRefresh,
  parseSwitchStatus,
  parseTokenResponse,
} from "./integrations/smartthings";
import { openSecret, sealSecret } from "./secret-box";

describe("SmartThings sign-in", () => {
  it("asks only to read devices and send them commands", () => {
    const url = new URL(buildAuthorizeUrl("client-1", "https://hangar.example/api/smartthings/callback", "s1"));

    expect(url.origin + url.pathname).toBe("https://api.smartthings.com/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe("r:devices:* x:devices:*");
    expect(url.searchParams.get("state")).toBe("s1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://hangar.example/api/smartthings/callback");
    expect(SMARTTHINGS_SCOPES).not.toContain("w:devices:*");
  });

  it("reads a token response and works out when it runs out", () => {
    const tokens = parseTokenResponse(
      { access_token: "a", refresh_token: "r", expires_in: 86_399 },
      1_000
    );

    expect(tokens).toEqual({ accessToken: "a", refreshToken: "r", expiresAt: 1_000 + 86_399_000 });
    expect(parseTokenResponse({ access_token: "a" }, 0)).toBeNull();
  });

  it("refreshes when less than two hours are left", () => {
    const tokens = { accessToken: "a", refreshToken: "r", expiresAt: 10 * 60 * 60 * 1000 };

    expect(needsRefresh(tokens, 0)).toBe(false);
    expect(needsRefresh(tokens, 9 * 60 * 60 * 1000)).toBe(true);
  });
});

describe("SmartThings switch status", () => {
  it("reads on, off and a power meter when there is one", () => {
    expect(parseSwitchStatus({ switch: { switch: { value: "on" } } })).toEqual({ isOn: true, powerW: null });
    expect(
      parseSwitchStatus({ switch: { switch: { value: "off" } }, powerMeter: { power: { value: 0 } } })
    ).toEqual({ isOn: false, powerW: 0 });
    expect(parseSwitchStatus({ switch: { switch: { value: "maybe" } } })).toBeNull();
    expect(parseSwitchStatus(null)).toBeNull();
  });
});

describe("pairing plugs with SmartThings devices", () => {
  const plugs = [
    { id: "p1", name: "Hot Water", smartthingsDeviceId: "" },
    { id: "p2", name: "Pump", smartthingsDeviceId: "" },
    { id: "p3", name: "Fridge", smartthingsDeviceId: "st-fridge" },
  ];

  it("matches by name, ignoring case and punctuation", () => {
    const matches = matchDevicesToPlugs(
      [
        { deviceId: "st-hw", label: "hot-water" },
        { deviceId: "st-pump", label: "PUMP" },
      ],
      plugs
    );

    expect([...matches]).toEqual([
      ["p1", "st-hw"],
      ["p2", "st-pump"],
    ]);
  });

  it("skips a name two devices share instead of guessing", () => {
    const matches = matchDevicesToPlugs(
      [
        { deviceId: "a", label: "Pump" },
        { deviceId: "b", label: "Pump" },
      ],
      plugs
    );

    expect(matches.has("p2")).toBe(false);
  });

  it("doesn't relink a plug or reuse a device that is already linked", () => {
    const matches = matchDevicesToPlugs([{ deviceId: "st-fridge", label: "Hot Water" }], plugs);

    expect(matches.size).toBe(0);
  });
});

describe("encrypting stored sign-ins", () => {
  const original = process.env.AUTH_SECRET;
  beforeEach(() => {
    process.env.AUTH_SECRET = "test-secret-one";
  });
  afterEach(() => {
    process.env.AUTH_SECRET = original;
  });

  it("round-trips and doesn't store the plain text", () => {
    const sealed = sealSecret("smartthings-oauth", '{"refreshToken":"r-123"}');

    expect(sealed).not.toContain("r-123");
    expect(openSecret("smartthings-oauth", sealed)).toBe('{"refreshToken":"r-123"}');
  });

  it("can't be read with another purpose or another AUTH_SECRET", () => {
    const sealed = sealSecret("smartthings-oauth", "secret");

    expect(openSecret("other", sealed)).toBeNull();
    process.env.AUTH_SECRET = "test-secret-two";
    expect(openSecret("smartthings-oauth", sealed)).toBeNull();
  });

  it("rejects text that was changed", () => {
    const sealed = sealSecret("smartthings-oauth", "secret");
    const tampered = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA");

    expect(openSecret("smartthings-oauth", tampered)).toBeNull();
  });
});
