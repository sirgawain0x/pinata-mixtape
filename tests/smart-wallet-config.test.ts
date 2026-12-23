import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { alchemyWalletTransport } from "@alchemy/wallet-apis";
import {
  extractAlchemyKeyFromRpcUrl,
  getServerAlchemyApiKey,
  getServerAlchemyRpcUrl,
  isSameOriginBrowserRequest,
  PUBLIC_RPC_ALLOWED_METHODS,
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
