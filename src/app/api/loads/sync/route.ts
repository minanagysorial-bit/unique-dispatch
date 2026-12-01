import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { portalDb } from "@/lib/portal-db";
import {
  DEFAULT_API_KEY,
  PORTAL_API_KEY_HEADER,
  PORTAL_SESSION_COOKIE,
  parseSessionToken,
} from "@/lib/auth-utils";
import { BatchSyncPayload } from "@/lib/portal-types";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-unique-dispatch-key",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders,
  });
}

export async function GET() {
  await portalDb.ensureRemoteHydrated();
  return NextResponse.json(
    {
      status: "online",
      service: "Unique Dispatch Relay Sync Endpoint",
      syncHealth: portalDb.getSyncHealth(),
    },
    { headers: corsHeaders }
  );
}

export async function DELETE(req: Request) {
  try {
    const authHeader = req.headers.get("authorization") || "";
    const customKeyHeader = req.headers.get(PORTAL_API_KEY_HEADER) || "";
    const apiKey = authHeader.replace(/^Bearer\s+/i, "") || customKeyHeader;

    const validKey = process.env.SYNC_API_KEY || DEFAULT_API_KEY;
    if (!apiKey || (apiKey !== validKey && apiKey !== DEFAULT_API_KEY)) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: corsHeaders }
      );
    }

    const result = portalDb.clearAllLoads({ id: "api-sync", name: "Relay Extension Clear", role: "super_admin" });
    return NextResponse.json(
      { success: true, message: `Purged all ${result.deletedCount} loads from board.` },
      { headers: corsHeaders }
    );
  } catch (error: any) {
    return NextResponse.json(
      { error: error.message || "Failed to clear loads" },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function POST(req: Request) {
  try {
    const authHeader = req.headers.get("authorization") || "";
    const customKeyHeader = req.headers.get(PORTAL_API_KEY_HEADER) || "";

    const rawBody = await req.text();
    let payload: BatchSyncPayload | any = {};
    try {
      payload = JSON.parse(rawBody);
    } catch (e) {
      // invalid json
    }

    const bodyApiKey = payload?.apiKey || "";
    const apiKey = authHeader.replace(/^Bearer\s+/i, "") || customKeyHeader || bodyApiKey;

    // Validate API Key OR authenticated portal session cookie (allows portal UI "Clear Board")
    const validKey = process.env.SYNC_API_KEY || DEFAULT_API_KEY;
    const hasValidApiKey = Boolean(apiKey && (apiKey === validKey || apiKey === DEFAULT_API_KEY));

    let portalSession = null;
    if (!hasValidApiKey) {
      const cookieStore = await cookies();
      const token = cookieStore.get(PORTAL_SESSION_COOKIE)?.value;
      portalSession = token ? parseSessionToken(token) : null;
    }

    if (!hasValidApiKey && !portalSession) {
      return NextResponse.json(
        { error: "Unauthorized: Invalid or missing API Key for Amazon Relay Sync endpoint" },
        { status: 401, headers: corsHeaders }
      );
    }

    await portalDb.ensureRemoteHydrated();

    // If explicit clear requested
    if (payload?.mode === "clear" || payload?.action === "clear") {
      const actor = portalSession
        ? { id: portalSession.userId, name: portalSession.name, role: portalSession.role }
        : { id: "api-sync", name: "Relay Extension", role: "super_admin" };
      const result = portalDb.clearAllLoads(actor);
      await portalDb.flushRemote();
      return NextResponse.json(
        { success: true, message: `Purged ${result.deletedCount} loads from operations board.`, result },
        { headers: corsHeaders }
      );
    }

    if (!payload || !Array.isArray(payload.loads)) {
      return NextResponse.json(
        { error: "Invalid payload format. Expected { loads: [...] }" },
        { status: 400, headers: corsHeaders }
      );
    }

    const source = payload.source || "chrome_extension_amazon_relay";
    const result = portalDb.syncBatchLoads(
      {
        ...payload,
        source,
      },
      "Amazon Relay Extension Sync"
    );
    await portalDb.flushRemote();

    const removedMsg = result.removed ? `, ${result.removed} phantom loads pruned` : "";
    return NextResponse.json(
      {
        success: true,
        message: `Successfully ingested ${result.synced} tours from Amazon Relay (${result.added} new, ${result.updated} updated${removedMsg}).`,
        result,
      },
      { headers: corsHeaders }
    );
  } catch (error: any) {
    console.error("POST /api/loads/sync error:", error);
    return NextResponse.json(
      { error: error.message || "Failed to sync loads" },
      { status: 500, headers: corsHeaders }
    );
  }
}
