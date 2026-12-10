import { NextResponse } from "next/server";
import { getSystemHealthSnapshot } from "@/lib/system-health";
import { readSystemdServiceStates } from "@/lib/system-health-systemd";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const serviceStates = await readSystemdServiceStates();
  return NextResponse.json(await getSystemHealthSnapshot({ serviceStates }));
}
