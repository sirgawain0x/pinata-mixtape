import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { alchemyWalletTransport } from "@alchemy/wallet-apis";
import {
  extractAlchemyKeyFromRpcUrl,
  getServerAlchemyApiKey,
  getServerAlchemyRpcUrl,
  getServerAlchemyUpstreamHeaders,
  isSameOriginBrowserRequest,
  PUBLIC_RPC_ALLOWED_METHODS,
  resolveServerAlchemySmartAccount,
  validateJsonRpcMethods,
  WALLET_API_ALLOWED_METHODS
} from "../lib/alchemy-server";
import { ALCHEMY_RPC_PROXY_PATH, ALCHEMY_WALLET_PROXY_PATH, chain } from "../lib/chain";

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

test("alchemyWalletTransport uses same-origin wallet proxy path without client Alchemy key", () => {
  const transport = alchemyWalletTransport({ url: ALCHEMY_WALLET_PROXY_PATH });
  const resolved = transport({ chain });
  const value = resolved.value as {
    alchemyRpcUrl?: string;
    fetchOptions?: { headers?: Record<string, string> };
  };
  assert.equal(value?.alchemyRpcUrl, "/app/api/alchemy/wallet");
  assert.equal(ALCHEMY_RPC_PROXY_PATH, "/app/api/alchemy/rpc");
  assert.equal(value?.fetchOptions?.headers?.Authorization, undefined);
});

test("extractAlchemyKeyFromRpcUrl handles Alchemy URLs and ignores invalid/placeholder values", () => {
  assert.equal(
    extractAlchemyKeyFromRpcUrl("https://base-mainnet.g.alchemy.com/v2/abc123"),
    "abc123"
  );
  assert.equal(
    extractAlchemyKeyFromRpcUrl("https://base-sepolia.g.alchemy.com/v2/PLACEHOLDER_VALUE_NOT_SET"),
    ""
  );
  assert.equal(extractAlchemyKeyFromRpcUrl("https://rpc.example.com/v2/abc123"), "");
  assert.equal(extractAlchemyKeyFromRpcUrl("not-a-url"), "");
});

test("getServerAlchemyApiKey and getServerAlchemyRpcUrl respect server env precedence", () => {
  const prevKey = process.env.ALCHEMY_API_KEY;
  const prevRpc = process.env.ALCHEMY_RPC_URL;
  try {
    process.env.ALCHEMY_API_KEY = "direct-key";
    process.env.ALCHEMY_RPC_URL = "https://base-mainnet.g.alchemy.com/v2/rpc-key";
    assert.equal(getServerAlchemyApiKey(), "direct-key");
    assert.equal(
      getServerAlchemyRpcUrl(),
      "https://base-mainnet.g.alchemy.com/v2/rpc-key"
    );

    delete process.env.ALCHEMY_API_KEY;
    assert.equal(getServerAlchemyApiKey(), "rpc-key");

    delete process.env.ALCHEMY_RPC_URL;
    process.env.ALCHEMY_API_KEY = "only-key";
    assert.equal(
      getServerAlchemyRpcUrl(),
      "https://base-mainnet.g.alchemy.com/v2/only-key"
    );

    delete process.env.ALCHEMY_API_KEY;
    assert.equal(getServerAlchemyApiKey(), "");
    assert.equal(getServerAlchemyRpcUrl(), chain.rpcUrls.default.http[0]);
  } finally {
    if (prevKey === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = prevKey;
    if (prevRpc === undefined) delete process.env.ALCHEMY_RPC_URL;
    else process.env.ALCHEMY_RPC_URL = prevRpc;
  }
});

test("validateJsonRpcMethods enforces allowlists, batch limits, and object shape", () => {
  assert.deepEqual(
    validateJsonRpcMethods(
      { jsonrpc: "2.0", id: 1, method: "wallet_requestAccount", params: [] },
      WALLET_API_ALLOWED_METHODS,
      5
    ),
    { ok: true }
  );
  assert.deepEqual(
    validateJsonRpcMethods(
      [
        { jsonrpc: "2.0", id: 1, method: "eth_call", params: [] },
        { jsonrpc: "2.0", id: 2, method: "eth_chainId", params: [] }
      ],
      PUBLIC_RPC_ALLOWED_METHODS,
      10
    ),
    { ok: true }
  );

  const denied = validateJsonRpcMethods(
    { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [] },
    PUBLIC_RPC_ALLOWED_METHODS,
    10
  );
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.status, 403);

  const deniedAlchemy = validateJsonRpcMethods(
    { jsonrpc: "2.0", id: 1, method: "alchemy_getAssetTransfers", params: [] },
    PUBLIC_RPC_ALLOWED_METHODS,
    10
  );
  assert.equal(deniedAlchemy.ok, false);
  if (!deniedAlchemy.ok) assert.equal(deniedAlchemy.status, 403);

  const tooMany = validateJsonRpcMethods(
    Array.from({ length: 6 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i,
      method: "wallet_requestAccount"
    })),
    WALLET_API_ALLOWED_METHODS,
    5
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.status, 400);

  const malformed = validateJsonRpcMethods([], PUBLIC_RPC_ALLOWED_METHODS, 10);
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.status, 400);
});

test("isSameOriginBrowserRequest allows same-origin and blocks cross-site requests", () => {
  assert.equal(
    isSameOriginBrowserRequest(
      new Request("https://mixtape.creativeplatform.xyz/app/api/alchemy/rpc", {
        method: "POST",
        headers: {
          host: "mixtape.creativeplatform.xyz",
          origin: "https://mixtape.creativeplatform.xyz",
          "sec-fetch-site": "same-origin"
        }
      })
    ),
    true
  );
  assert.equal(
    isSameOriginBrowserRequest(
      new Request("https://mixtape.creativeplatform.xyz/app/api/alchemy/rpc", {
        method: "POST",
        headers: {
          host: "mixtape.creativeplatform.xyz",
          origin: "https://evil.example"
        }
      })
    ),
    false
  );
  assert.equal(
    isSameOriginBrowserRequest(
      new Request("https://mixtape.creativeplatform.xyz/app/api/alchemy/rpc", {
        method: "POST",
        headers: {
          host: "mixtape.creativeplatform.xyz",
          "sec-fetch-site": "cross-site"
        }
      })
    ),
    false
  );
});

test("no NEXT_PUBLIC_ALCHEMY_API_KEY references remain in app/ or lib/", () => {
  const root = process.cwd();
  const files = [
    ...collectSourceFiles(path.join(root, "app")),
    ...collectSourceFiles(path.join(root, "lib"))
  ];
  const offenders = files.filter((file) =>
    fs.readFileSync(file, "utf8").includes("NEXT_PUBLIC_ALCHEMY_API_KEY")
  );
  assert.deepEqual(offenders, []);

  const smartWalletSrc = fs.readFileSync(
    path.join(root, "lib", "smart-wallet.ts"),
    "utf8"
  );
  assert.match(smartWalletSrc, /ALCHEMY_WALLET_PROXY_PATH/);
  assert.match(smartWalletSrc, /creationHint:\s*\{\s*accountType:\s*"sma-b"\s*\}/);
  assert.equal(smartWalletSrc.includes("ALCHEMY_API_KEY"), false);
});

test("getServerAlchemyUpstreamHeaders forwards validated origin, env override, and siteOrigin fallback", () => {
  const prevAllowed = process.env.ALCHEMY_ALLOWED_ORIGIN;
  const prevSite = process.env.NEXT_PUBLIC_SITE_URL;
  try {
    delete process.env.ALCHEMY_ALLOWED_ORIGIN;
    process.env.NEXT_PUBLIC_SITE_URL = "https://mixtape.creativeplatform.xyz";

    const sameOriginReq = new Request("https://mixtape.creativeplatform.xyz/app/api/alchemy/rpc", {
      method: "POST",
      headers: {
        host: "mixtape.creativeplatform.xyz",
        origin: "https://mixtape.creativeplatform.xyz",
        "sec-fetch-site": "same-origin"
      }
    });
    assert.deepEqual(getServerAlchemyUpstreamHeaders(sameOriginReq), {
      Origin: "https://mixtape.creativeplatform.xyz",
      Referer: "https://mixtape.creativeplatform.xyz/"
    });

    assert.deepEqual(getServerAlchemyUpstreamHeaders(), {
      Origin: "https://mixtape.creativeplatform.xyz",
      Referer: "https://mixtape.creativeplatform.xyz/"
    });

    process.env.ALCHEMY_ALLOWED_ORIGIN = "https://air.creativeplatform.xyz";
    assert.deepEqual(getServerAlchemyUpstreamHeaders(sameOriginReq), {
      Origin: "https://air.creativeplatform.xyz",
      Referer: "https://air.creativeplatform.xyz/"
    });
  } finally {
    if (prevAllowed === undefined) delete process.env.ALCHEMY_ALLOWED_ORIGIN;
    else process.env.ALCHEMY_ALLOWED_ORIGIN = prevAllowed;
    if (prevSite === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prevSite;
  }
});

test("resolveServerAlchemySmartAccount requests sma-b account with Origin/Referer and Bearer auth", async () => {
  const prevKey = process.env.ALCHEMY_API_KEY;
  const prevFetch = globalThis.fetch;
  const signer = "0x1111111111111111111111111111111111111111";
  const expectedSca = "0x2222222222222222222222222222222222222222";
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: { method?: string; params?: Array<Record<string, unknown>> } = {};

  process.env.ALCHEMY_API_KEY = "test-server-key";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    capturedBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { accountAddress: expectedSca } }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const req = new Request("https://mixtape.creativeplatform.xyz/app/api/auth/session", {
      method: "POST",
      headers: {
        host: "mixtape.creativeplatform.xyz",
        origin: "https://mixtape.creativeplatform.xyz"
      }
    });
    const resolved = await resolveServerAlchemySmartAccount(signer, req);
    assert.equal(resolved, expectedSca);
    assert.equal(capturedUrl, "https://api.g.alchemy.com/v2");
    assert.equal(capturedHeaders.Authorization, "Bearer test-server-key");
    assert.equal(capturedHeaders.Origin, "https://mixtape.creativeplatform.xyz");
    assert.equal(capturedHeaders.Referer, "https://mixtape.creativeplatform.xyz/");
    assert.equal(capturedBody.method, "wallet_requestAccount");
    assert.deepEqual(capturedBody.params?.[0], {
      signerAddress: signer,
      creationHint: { accountType: "sma-b" }
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = prevKey;
  }
});

test("SignInButton displays only the resolved Alchemy Smart Wallet without EOA fallback", () => {
  const signInSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "components", "SignInButton.tsx"),
    "utf8"
  );
  assert.match(signInSrc, /const displayAddress = smartAccountAddress;/);
  assert.equal(signInSrc.includes("postSession(signerAddress)"), false);
  assert.equal(signInSrc.includes("user?.wallet?.address"), false);
  assert.match(signInSrc, /Smart Wallet/);
});
