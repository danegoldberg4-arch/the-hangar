import { NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import { listPlugViews } from "@/lib/plug-views";
export const maxDuration = 30;


export async function GET() {
  const access = await requireUser();
  if (!access.ok) return access.response;

  try {
    return NextResponse.json(await listPlugViews());
  } catch {
    return NextResponse.json([]);
  }
}
