import {
  buildAdFreeSetCookieHeader,
  hasActiveCreativePass
} from "../../../../lib/ad-free";
import {
  extractBearerToken,
  getLinkedEthereumAddresses,
  getPrivyClient,
  verifyPrivyAccessToken
} from "../../../../lib/privy-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!getPrivyClient()) {
    return Response.json(
      { error: "Privy server auth is not configured (PRIVY_APP_SECRET)." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  const token = extractBearerToken(request);
  if (!token) {
    return Response.json(
      { error: "Missing authorization token." },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  let linked: Set<string>;
  try {
    const { user } = await verifyPrivyAccessToken(token);
    linked = getLinkedEthereumAddresses(user);
  } catch {
    return Response.json(
      { error: "Invalid authorization token." },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  const result = await hasActiveCreativePass(Array.from(linked));
  return Response.json(result, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": buildAdFreeSetCookieHeader(request, result.adFree)
    }
  });
}

export async function DELETE(request: Request) {
  return Response.json(
    { adFree: false, tier: null },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Set-Cookie": buildAdFreeSetCookieHeader(request, false)
      }
    }
  );
}
