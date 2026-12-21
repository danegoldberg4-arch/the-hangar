import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import {
  SMARTTHINGS_STATE_COOKIE,
  buildAuthorizeUrl,
  callbackUrl,
  smartThingsConfigured,
} from "@/lib/integrations/smartthings";

// Sends an admin to SmartThings to allow the site to switch the plugs.
export async function GET(request: NextRequest) {
  const access = await requireAdmin();
  if (!access.ok) return access.response;

  if (!smartThingsConfigured()) {
    return NextResponse.json({ error: "SmartThings isn't configured" }, { status: 503 });
  }

  const state = randomBytes(24).toString("base64url");
  const response = NextResponse.redirect(
    buildAuthorizeUrl(
      process.env.SMARTTHINGS_CLIENT_ID as string,
      callbackUrl(request.nextUrl.origin),
      state
    )
  );
  response.cookies.set(SMARTTHINGS_STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/api/smartthings",
    maxAge: 10 * 60,
  });
  return response;
}
