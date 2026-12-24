"use client";

import { useQuery } from "@tanstack/react-query";
import { chainId } from "../../lib/chain";
import styles from "./WalletBalances.module.css";

const assets = { USDC: "Top-ups", CRTVAI: "AI requests", ETH: "Network fees" };
type Balances = Record<keyof typeof assets, string>;

export default function WalletBalances({ address }: { address: string }) {
  const { data, isFetching, error, refetch } = useQuery<Balances>({
    queryKey: ["wallet-balances", chainId, address.toLowerCase()],
    enabled: chainId === 8453,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => {
      const response = await fetch("/app/api/wallet/balances", { cache: "no-store", signal });
      if (!response.ok) throw Error("Balances unavailable. Try refreshing.");
      const balances = await response.json();
      if (balances.address.toLowerCase() !== address.toLowerCase()) {
        throw Error("Wallet changed. Reopen your account to refresh.");
      }
      return balances;
    }
  });

  if (chainId !== 8453) return <small>Balances available on Base mainnet only.</small>;
  return <section className={styles.balances} aria-label="Base wallet balances">
    <div>
      <strong>Base balances</strong>
      <button type="button" disabled={isFetching} onClick={() => void refetch()}>
        {isFetching ? "Refreshing…" : "Refresh balances"}
      </button>
    </div>
    <div aria-live="polite" aria-busy={isFetching}>
      {error ? <span>{error.message}</span> : (Object.keys(assets) as (keyof Balances)[]).map(symbol =>
        <div key={symbol}>
          <span>{symbol} <small>{assets[symbol]}</small></span>
          <strong>{data?.[symbol] ?? "—"}</strong>
        </div>
      )}
    </div>
    <small>Base uses ETH for gas unless fees are sponsored.</small>
  </section>;
}
