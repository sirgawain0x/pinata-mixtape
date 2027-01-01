"use client";

import { createSmartWalletClient, alchemyWalletTransport } from "@alchemy/wallet-apis";
import { toViemAccount, type ConnectedWallet } from "@privy-io/react-auth";
import type { LocalAccount } from "viem/accounts";
import { ALCHEMY_WALLET_PROXY_PATH, alchemyPolicyId, chain } from "./chain";

export type SmartWalletAuthOptions = {
  accessToken?: string | null;
  usePaymaster?: boolean;
};

export async function createAlchemySmartWalletClient(
  signerWallet: ConnectedWallet,
  options?: SmartWalletAuthOptions
) {
  const account = await toViemAccount({ wallet: signerWallet });
  const accessToken = options?.accessToken?.trim() || "";
  const transport = alchemyWalletTransport({
    url: ALCHEMY_WALLET_PROXY_PATH,
    fetchOptions: {
      credentials: "same-origin",
      ...(accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {})
    }
  });
  const includePaymaster = Boolean(alchemyPolicyId) && options?.usePaymaster !== false;
  return createSmartWalletClient({
    signer: account as unknown as LocalAccount,
    transport,
    chain,
    ...(includePaymaster ? { paymaster: { policyId: alchemyPolicyId } } : {})
  });
}

export async function resolveSmartAccountAddress(
  signerWallet: ConnectedWallet,
  options?: SmartWalletAuthOptions
): Promise<string | null> {
  const client = await createAlchemySmartWalletClient(signerWallet, options);
  const accountList = await client.requestAccount({
    creationHint: { accountType: "sma-b" }
  });
  return accountList.address ?? null;
}

export type CallRequest = {
  to: `0x${string}`;
  data?: `0x${string}`;
  value?: bigint;
};

export async function sendSmartWalletCalls(
  signerWallet: ConnectedWallet,
  calls: CallRequest[],
  options?: SmartWalletAuthOptions
): Promise<{ id: string; transactionHash?: `0x${string}` }> {
  const client = await createAlchemySmartWalletClient(signerWallet, options);
  const account = await client.requestAccount({
    creationHint: { accountType: "sma-b" }
  });
  const result = await client.sendCalls({
    account: account.address,
    calls: calls.map((call) => ({
      to: call.to,
      data: call.data,
      value: call.value ?? BigInt(0)
    })),
    ...(alchemyPolicyId
      ? { capabilities: { paymaster: { policyId: alchemyPolicyId } } }
      : {})
  });

  if (typeof client.waitForCallsStatus !== "function") {
    throw new Error("Smart wallet client cannot confirm transaction status.");
  }

  const status = await client.waitForCallsStatus({ id: result.id });
  const outcome =
    typeof status === "object" && status && "status" in status
      ? String((status as { status?: string }).status)
      : "";
  if (outcome === "failure" || outcome === "reverted") {
    throw new Error("Smart wallet transaction failed.");
  }

  const receipts =
    typeof status === "object" && status && "receipts" in status
      ? (status as { receipts?: Array<{ transactionHash?: string }> }).receipts
      : undefined;
  const rawHash = receipts?.[0]?.transactionHash;
  const transactionHash =
    typeof rawHash === "string" && /^0x[a-fA-F0-9]{64}$/.test(rawHash)
      ? (rawHash as `0x${string}`)
      : undefined;

  return { id: result.id, transactionHash };
}
