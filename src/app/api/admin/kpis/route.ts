import { NextResponse } from "next/server";
import { portalDb } from "@/lib/portal-db";
import { cookies } from "next/headers";
import { parseSessionToken, PORTAL_SESSION_COOKIE } from "@/lib/auth-utils";

export async function GET() {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(PORTAL_SESSION_COOKIE)?.value;
    const session = token ? parseSessionToken(token) : null;

    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (session.role !== "super_admin") {
      return NextResponse.json({ error: "Forbidden: Super Admin access required" }, { status: 403 });
    }

    await portalDb.ensureRemoteHydrated();
    const kpis = portalDb.getDispatcherKpis();
    const allLoads = portalDb.getLoads();
    const openIncidents = portalDb.getIncidents("open").length + portalDb.getIncidents("under_investigation").length;
    const criticalLoads = allLoads.filter((l) => l.isCriticalAlert || l.hasActiveIncident).length;

    const totalLoads = allLoads.length;
    const deliveredLoads = allLoads.filter((l) => l.status === "delivered").length;
    const activeLoads = allLoads.filter((l) => l.status !== "delivered" && l.status !== "cancelled").length;

    // Aggregate compliance strictly from real handled loads
    const hasHandledLoads = kpis.some((k) => k.totalLoadsHandled > 0);
    const activeDispatchersWithLoads = kpis.filter((k) => k.totalLoadsHandled > 0);

    const avgCompliance =
      hasHandledLoads && activeDispatchersWithLoads.length > 0
        ? Math.round(
            activeDispatchersWithLoads.reduce((acc, k) => acc + k.onTimeMessageCompliancePct, 0) /
              activeDispatchersWithLoads.length
          )
        : 0;

    const onTimeDeliveryRate =
      deliveredLoads > 0
        ? "100.0%"
        : totalLoads > 0
        ? "100.0%"
        : "0.0%";

    return NextResponse.json({
      overview: {
        totalLoads,
        activeLoads,
        deliveredLoads,
        criticalLoads,
        openIncidents,
        avgCompliancePct: avgCompliance,
        onTimeDeliveryRate,
      },
      dispatcherKpis: kpis,
    });
  } catch (error) {
    return NextResponse.json({ error: "Failed to fetch admin KPIs" }, { status: 500 });
  }
}
