"use client";

import { usePrivy, useWallets } from "@privy-io/react-auth";
import { useRef, useState } from "react";
import { formatUnits, type Hex } from "viem";
import { alchemyPolicyId, chainId } from "../../lib/chain";
import { purchaseCalls, type Quote } from "../../lib/crtvai";
import { createAlchemySmartWalletClient } from "../../lib/smart-wallet";
import { FundUsdcButton } from "./FundUsdcButton";

async function post(body: object) {
  const response = await fetch("/app/api/agent/checkout", {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "Checkout unavailable.");
  return result;
}

type Pending = {id: string; calls: Hex; topUp: boolean};
const units = (amount: string) => formatUnits(BigInt(amount), 18);

export function PlaylistCheckout({payer, onCredit}: {payer: string; onCredit: (credit: boolean) => void}) {
  const { wallets } = useWallets();
  const { getAccessToken } = usePrivy();
  const key = "mixtape:checkout:" + payer.toLowerCase();
  const [pending, setPending] = useState<Pending | null>(() => {
    try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; }
  });
  const [quote, setQuote] = useState<Quote>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  async function run(action: "quote" | "pay" | "mint" | "resume") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (chainId !== 8453) throw Error("Base mainnet required.");
      if (action === "quote") {
        setQuote(await post({action}));
        return;
      }
      const signer = wallets.find(w => w.walletClientType === "privy" || w.walletClientType === "privy-v2")
        ?? wallets.find(w => w.type === "ethereum");
      if (!signer) throw Error("Reconnect your wallet.");
      const client = await createAlchemySmartWalletClient(signer, {accessToken: await getAccessToken()});
      const account = await client.requestAccount({creationHint: {accountType: "sma-b"}});
      if (account.address.toLowerCase() !== payer.toLowerCase()) throw Error("Reconnect the signed-in wallet.");
      let order = pending;
      if (!order) {
        if (action === "resume" || !quote || quote.payer.toLowerCase() !== payer.toLowerCase()) return;
        if (localStorage.getItem(key)) throw Error("Reopen checkout to check the pending payment.");
        if (Date.now() >= quote.expires * 1000) {
          setQuote(undefined);
          throw Error("Price expired. Refresh the quote.");
        }
        const topUp = action === "mint";
        const result = await client.sendCalls({
          account: account.address, calls: purchaseCalls(quote, topUp),
          ...(alchemyPolicyId ? {capabilities: {paymaster: {policyId: alchemyPolicyId}}} : {})
        });
        order = {id: quote.id, calls: result.id, topUp};
        setPending(order);
        localStorage.setItem(key, JSON.stringify(order));
      }
      setMessage("Confirming on Base…");
      const status = await client.waitForCallsStatus({id: order.calls});
      if (status.status === "failure") {
        localStorage.removeItem(key);
        setPending(null);
        setQuote(undefined);
        throw Error("Wallet transaction failed. Check your balance before retrying.");
      }
      const hash = status.receipts?.[0]?.transactionHash;
      if (status.status !== "success" || !hash) throw Error("Confirmation pending. Check again shortly.");
      const result = order.topUp ? null : await post({id: order.id, hash});
      localStorage.removeItem(key);
      setPending(null);
      setQuote(undefined);
      if (result?.credit) onCredit(true);
      else setMessage(order.topUp ? "Top-up confirmed. Refresh your balance to buy a request." : "Request already used.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message.slice(0, 180) : "Unable to confirm. Try again.");
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  return <section aria-label="AI checkout" aria-busy={busy}>
    {pending ? <button className="mt-primary" type="button" disabled={busy} onClick={() => run("resume")}>Check pending transaction</button> : <>
      {quote && <>
        <p>Base balance · {formatUnits(BigInt(quote.usdcBalance), 6)} USDC · {units(quote.balance)} CRTVAI</p>
        {BigInt(quote.balance) >= BigInt(quote.amount)
          ? <button type="button" className="mt-primary" disabled={busy} onClick={() => run("pay")}>Buy 1 AI request for {units(quote.amount)} CRTVAI</button>
          : BigInt(quote.usdcBalance) >= BigInt(1_000_000)
            ? <><p>Estimated {units(quote.mintEstimate)} CRTVAI. Actual amount varies with the curve. Purchase the request separately.</p>
              <button className="mt-primary" type="button" disabled={busy} onClick={() => run("mint")}>Top up with 1 USDC</button></>
            : <FundUsdcButton destinationAddress={quote.payer} />}
      </>}
      <button type="button" disabled={busy} onClick={() => run("quote")}>{quote ? "Refresh quote" : "Check CRTVAI price · $0.05 equivalent per request"}</button>
    </>}
    <p role="status">{message}</p>
  </section>;
}
