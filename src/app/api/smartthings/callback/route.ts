import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  SMARTTHINGS_STATE_COOKIE,
  callbackUrl,
  exchangeCode,
  saveNewConnection,
  smartThingsConfigured,
} from "@/lib/integrations/smartthings";
import { linkPlugsToSmartThings } from "@/lib/plug-smartthings-sync";

export const maxDuration = 30;

function sameState(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

// SmartThings sends the admin back here after they allow access.
export async function GET(request: NextRequest) {
  const access = await requireAdmin();
  if (!access.ok) return access.response;

  const done = (result: "connected" | "failed") => {
    const response = NextResponse.redirect(new URL(`/plugs?smartthings=${result}`, request.nextUrl.origin));
    response.cookies.delete({ name: SMARTTHINGS_STATE_COOKIE, path: "/api/smartthings" });
    return response;
  };

  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  const expected = request.cookies.get(SMARTTHINGS_STATE_COOKIE)?.value;
  if (!smartThingsConfigured() || !code || !state || !expected || !sameState(state, expected)) {
    return done("failed");
  }

  const tokens = await exchangeCode(code, callbackUrl(request.nextUrl.origin));
  if (!tokens) return done("failed");

  await saveNewConnection(tokens);
  try {
    await linkPlugsToSmartThings();
  } catch (error) {
    console.error("[smartthings] Linking plugs failed:", error instanceof Error ? error.message : "error");
  }
  return done("connected");
}
