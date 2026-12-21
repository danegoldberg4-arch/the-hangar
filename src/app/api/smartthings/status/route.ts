import { NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import { getSmartThingsConnection } from "@/lib/integrations/smartthings";

// Whether remote switching is set up, for the Plugs page.
export async function GET() {
  const access = await requireUser();
  if (!access.ok) return access.response;

  try {
    const connection = await getSmartThingsConnection();
    return NextResponse.json({ ...connection, canConnect: access.user.role === "admin" });
  } catch {
    return NextResponse.json({ error: "Failed to read SmartThings status" }, { status: 500 });
  }
}
