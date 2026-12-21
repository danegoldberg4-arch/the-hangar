import { NextResponse, type NextRequest } from "next/server";
import { hasValidBearerToken } from "@/lib/bearer-auth";
import { syncDevicesToDb } from "@/lib/integrations/tapo";
import { syncSmartThingsPlugs } from "@/lib/plug-smartthings-sync";

// Outside calls plus a Neon cold start can take longer than 15s. Hobby allows
// up to 60s for a function, the same limit /api/cron/poll uses.
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;

  if (!hasValidBearerToken(request, cronSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Tapo's cloud still lists the plugs and their names. SmartThings reads
  // and switches them. Either can fail without stopping the other.
  const [tapo, smartthings] = await Promise.allSettled([
    syncDevicesToDb(),
    syncSmartThingsPlugs(),
  ]);
  if (tapo.status === "rejected") console.error("[cron:plugs] Tapo sync error:", tapo.reason);
  if (smartthings.status === "rejected") {
    console.error("[cron:plugs] SmartThings sync error:", smartthings.reason);
  }

  const ok = tapo.status === "fulfilled" || smartthings.status === "fulfilled";
  return NextResponse.json(
    {
      ok,
      synced: tapo.status === "fulfilled" ? tapo.value : null,
      smartthings: smartthings.status === "fulfilled" ? smartthings.value : null,
      fetchedAt: new Date().toISOString(),
    },
    { status: ok ? 200 : 502 }
  );
}
