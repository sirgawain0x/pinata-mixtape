import { getCurrentCreator } from "../../../../lib/auth";
import {
  ALCHEMY_WALLET_API_URL,
  getServerAlchemyApiKey,
  getServerAlchemyUpstreamHeaders,
  validateJsonRpcMethods,
  WALLET_API_ALLOWED_METHODS
} from "../../../../lib/alchemy-server";
import {
  extractBearerToken,
  verifyPrivyAccessToken
} from "../../../../lib/privy-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 65_536;
const UPSTREAM_TIMEOUT_MS = 20_000;

export async function POST(request: Request) {
  const creator = await getCurrentCreator();
  if (!creator) {
    const token = extractBearerToken(request);
    if (!token) {
      return Response.json(
        { error: "Authentication required." },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }
    try {
      await verifyPrivyAccessToken(token);
    } catch (error) {
      const status = (error as Error & { status?: number }).status ?? 401;
      return Response.json(
        {
          error:
            status === 500
              ? (error as Error).message
              : "Invalid Privy access token."
        },
        { status: status === 500 ? 500 : 401, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json(
      { error: "Request body too large." },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const validation = validateJsonRpcMethods(payload, WALLET_API_ALLOWED_METHODS, 5);
  if (!validation.ok) {
    return Response.json(
      { error: validation.error },
      { status: validation.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  const apiKey = getServerAlchemyApiKey();
  if (!apiKey) {
    return Response.json(
      { error: "Alchemy server API key is not configured (set ALCHEMY_API_KEY)." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(ALCHEMY_WALLET_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...getServerAlchemyUpstreamHeaders(request)
      },
      body: rawBody,
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (error) {
    console.error("[alchemy-wallet-proxy] fetch failed", {
      name: error instanceof Error ? error.name : "Error"
    });
    return Response.json(
      { error: "Alchemy Wallet API request failed." },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    let errorCode: number | undefined;
    let errorMessage: string | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: { code?: number; message?: string } };
      errorCode = parsed?.error?.code;
      if (typeof parsed?.error?.message === "string") {
        errorMessage = parsed.error.message.slice(0, 120);
      }
    } catch {
      // non-JSON upstream error body
    }
    console.error("[alchemy-wallet-proxy] upstream error", {
      status: upstream.status,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {})
    });
  }

  const trimmed = text.trim();
  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson) {
    return new Response(text, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      }
    });
  }

  return Response.json(
    { error: "Alchemy Wallet API request failed." },
    {
      status: upstream.status >= 400 ? upstream.status : 502,
      headers: { "Cache-Control": "no-store" }
    }
  );
}
