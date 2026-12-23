import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { alchemyWalletTransport } from "@alchemy/wallet-apis";
import {
  chain,
  getAlchemyRpcUrl,
  getAlchemyWalletTransportConfig
} from "../lib/chain";

test("getAlchemyWalletTransportConfig returns apiKey without url override", () => {
  const config = getAlchemyWalletTransportConfig("  test-key  ");
  assert.deepEqual(config, { apiKey: "test-key" });
  assert.equal("url" in config, false);
});

test("getAlchemyWalletTransportConfig rejects blank API key", () => {
  assert.throws(
    () => getAlchemyWalletTransportConfig("   "),
    /NEXT_PUBLIC_ALCHEMY_API_KEY/
  );
});

test("alchemyWalletTransport targets Alchemy Wallet API endpoint with Bearer auth, not base-mainnet RPC", () => {
  const transport = alchemyWalletTransport(
    getAlchemyWalletTransportConfig("test-key")
  );
  const resolved = transport({ chain });
  const value = resolved.value as {
    alchemyRpcUrl?: string;
    fetchOptions?: { headers?: Record<string, string> };
  };
  const url = value?.alchemyRpcUrl ?? "";
  assert.equal(url, "https://api.g.alchemy.com/v2");
  assert.equal(url.includes("base-mainnet.g.alchemy.com"), false);
  assert.equal(value?.fetchOptions?.headers?.Authorization, "Bearer test-key");
});

test("getAlchemyRpcUrl still resolves Base chain RPC URL and ALCHEMY_RPC_URL override", () => {
  const prevRpc = process.env.ALCHEMY_RPC_URL;
  const prevPublic = process.env.NEXT_PUBLIC_ALCHEMY_API_KEY;
  try {
    delete process.env.ALCHEMY_RPC_URL;
    process.env.NEXT_PUBLIC_ALCHEMY_API_KEY = "unit-test-key";
    assert.equal(
      getAlchemyRpcUrl(),
      "https://base-mainnet.g.alchemy.com/v2/unit-test-key"
    );

    process.env.ALCHEMY_RPC_URL = "https://rpc.example.com/base";
    assert.equal(getAlchemyRpcUrl(), "https://rpc.example.com/base");
  } finally {
    if (prevRpc === undefined) delete process.env.ALCHEMY_RPC_URL;
    else process.env.ALCHEMY_RPC_URL = prevRpc;
    if (prevPublic === undefined) delete process.env.NEXT_PUBLIC_ALCHEMY_API_KEY;
    else process.env.NEXT_PUBLIC_ALCHEMY_API_KEY = prevPublic;
  }
});

test("lib/smart-wallet.ts uses Wallet API transport config and sma-b creationHint", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "lib", "smart-wallet.ts"),
    "utf8"
  );
  assert.match(
    source,
    /alchemyWalletTransport\(getAlchemyWalletTransportConfig\(\)\)/
  );
  assert.equal(source.includes("getAlchemyRpcUrl"), false);
  assert.match(source, /creationHint:\s*\{\s*accountType:\s*"sma-b"\s*\}/);
});
