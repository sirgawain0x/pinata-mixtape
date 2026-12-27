import { getMix } from "../../../../lib/mixtapes";
import {
  authorizePartyRemote,
  authorizePartyTv,
  getPartySession,
  managePartySession,
  partyManageSchema,
  toPartyPublicState,
  touchPartyRemote
} from "../../../../lib/party-sessions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

type Context = {
  params: Promise<{ code: string }>;
};

export async function GET(request: Request, context: Context) {
  const { code } = await context.params;
  const session = await getPartySession(code);
  if (!session) {
    return Response.json(
      { error: "TV session not found or expired." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  const remoteToken = request.headers.get("x-party-token")?.trim() ?? "";
  const tvSecret = request.headers.get("x-party-tv-secret")?.trim() ?? "";
  const isRemote = Boolean(remoteToken && authorizePartyRemote(session, remoteToken));
  const isTv = Boolean(tvSecret && authorizePartyTv(session, tvSecret));

  if (!isRemote && !isTv) {
    return Response.json(
      { error: "Pairing required for this TV session." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const mix = await getMix(session.mixId);
  if (!mix) {
    return Response.json(
      { error: "Mix not found." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  const now = Date.now();
  let effectiveSession = session;
  if (isRemote) {
    await touchPartyRemote(session.code, now);
    effectiveSession = { ...session, remoteConnectedAt: now };
  }

  return Response.json(
    {
      code: session.code,
      formattedCode: session.formattedCode,
      mix,
      state: toPartyPublicState(effectiveSession, now)
    },
    { headers: NO_STORE_HEADERS }
  );
}

export async function PATCH(request: Request, context: Context) {
  const { code } = await context.params;
  const tvSecret = request.headers.get("x-party-tv-secret")?.trim() ?? "";
  if (!tvSecret) {
    return Response.json(
      { error: "TV secret required." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = partyManageSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid session action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await managePartySession(code, tvSecret, parsed.data.action);
  if (result.status === "not_found") {
    return Response.json(
      { error: "TV session not found or expired." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (result.status === "unauthorized") {
    return Response.json(
      { error: "Invalid TV secret." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  return Response.json(result, { headers: NO_STORE_HEADERS });
}
