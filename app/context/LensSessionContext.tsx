"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useConnectWallet, usePrivy, useWallets } from "@privy-io/react-auth";
import { evmAddress, type SessionClient } from "@lens-protocol/client";
import { fetchAccountsAvailable } from "@lens-protocol/client/actions";
import { signMessageWith } from "@lens-protocol/client/viem";
import { createWalletClient, custom, getAddress, type Address, type WalletClient } from "viem";
import { lens } from "viem/chains";
import { lensClient } from "../../lib/lens-client";
import { MIXTAPE_LENS } from "../../lib/lens-config";

export type LensSessionStatus =
  | "idle"
  | "wallet-picker"
  | "connecting"
  | "selecting"
  | "authenticating"
  | "linked";

export type LensAvailableAccount = {
  address: Address;
  handle: string | null;
  label: string;
  owner: Address;
  role: "owner" | "manager";
};

export type LensSessionContextValue = {
  sessionClient: SessionClient | null;
  walletClient: WalletClient | null;
  selectedAccount: LensAvailableAccount | null;
  availableAccounts: LensAvailableAccount[];
  status: LensSessionStatus;
  isConnectModalOpen: boolean;
  connectError: string | null;
  lensAccount: Address | null;
  canWrite: boolean;
  connectedExternalWallets: Address[];
  hasEmbeddedWallet: boolean;
  openConnectModal: () => void;
  closeConnectModal: () => void;
  clearConnectError: () => void;
  connectEmbeddedWallet: () => Promise<void>;
  connectExternalWallet: () => void;
  selectExternalWallet: (address: Address) => Promise<void>;
  chooseWallet: () => void;
  selectAccount: (account: LensAvailableAccount) => Promise<void>;
  disconnect: () => void;
};

const LensSessionContext = createContext<LensSessionContextValue | null>(null);

export function LensSessionProvider({ children }: { children: ReactNode }) {
  const { authenticated, login } = usePrivy();
  const { wallets } = useWallets();

  const [sessionClient, setSessionClient] = useState<SessionClient | null>(null);
  const [selectedAccount, setSelectedAccount] = useState<LensAvailableAccount | null>(null);
  const [availableAccounts, setAvailableAccounts] = useState<LensAvailableAccount[]>([]);
  const [activeSigner, setActiveSigner] = useState<WalletClient | null>(null);
  const [status, setStatus] = useState<LensSessionStatus>("idle");
  const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const externalConnectionPending = useRef(false);

  const connectedExternalWallets = useMemo(
    () => [
      ...new Set(
        wallets
          .filter(
            (wallet) =>
              wallet.type === "ethereum" &&
              wallet.walletClientType !== "privy" &&
              wallet.walletClientType !== "privy-v2"
          )
          .map((wallet) => getAddress(wallet.address))
      ),
    ],
    [wallets]
  );

  const hasEmbeddedWallet = useMemo(
    () =>
      wallets.some(
        (wallet) =>
          wallet.type === "ethereum" &&
          (wallet.walletClientType === "privy" || wallet.walletClientType === "privy-v2")
      ),
    [wallets]
  );

  const lensAccount = selectedAccount?.address ?? null;
  const canWrite = status === "linked" && Boolean(sessionClient) && Boolean(selectedAccount);

  const clearSession = useCallback(() => {
    externalConnectionPending.current = false;
    setSessionClient(null);
    setSelectedAccount(null);
    setAvailableAccounts([]);
    setActiveSigner(null);
    setStatus("idle");
    setConnectError(null);
  }, []);

  const disconnect = useCallback(() => {
    clearSession();
  }, [clearSession]);

  // Clear Lens session if the user logs out of Privy or disconnects the active signer wallet.
  useEffect(() => {
    if (!authenticated && status !== "idle") {
      clearSession();
      return;
    }
    if (!activeSigner?.account?.address || status !== "linked") return;
    const signerLower = activeSigner.account.address.toLowerCase();
    if (!wallets.some((wallet) => wallet.address.toLowerCase() === signerLower)) {
      clearSession();
    }
  }, [authenticated, activeSigner, status, wallets, clearSession]);

  const loadAvailableAccounts = useCallback(async (signer: WalletClient) => {
    const signerAddress = signer.account?.address;
    if (!signerAddress) throw new Error("Cannot determine signer address.");
    const result = await fetchAccountsAvailable(lensClient, {
      managedBy: evmAddress(signerAddress),
      includeOwned: true,
    });
    if (result.isErr()) throw new Error(result.error.message);

    const accounts: LensAvailableAccount[] = result.value.items.map((entry) => {
      const { account } = entry;
      const handle = account.username?.localName ?? account.metadata?.name ?? null;
      const owner = getAddress(account.owner);
      const role =
        entry.__typename === "AccountManaged" &&
        owner.toLowerCase() !== signerAddress.toLowerCase()
          ? "manager"
          : "owner";
      return {
        address: getAddress(account.address),
        handle,
        label: account.username?.value || handle || account.address,
        owner,
        role,
      };
    });

    if (accounts.length === 0) {
      setStatus("idle");
      setConnectError("No Lens profile found for this wallet. Try another wallet.");
      return;
    }

    setActiveSigner(signer);
    setAvailableAccounts(accounts);
    setStatus("selecting");
  }, []);

  const loadConnectedWallet = useCallback(
    async (wallet: {
      address: string;
      getEthereumProvider: () => Promise<unknown>;
    }) => {
      setConnectError(null);
      setActiveSigner(null);
      setAvailableAccounts([]);
      setStatus("connecting");
      try {
        const provider = await wallet.getEthereumProvider();
        await loadAvailableAccounts(
          createWalletClient({
            account: getAddress(wallet.address),
            chain: lens,
            transport: custom(provider as Parameters<typeof custom>[0]),
          })
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to load Lens accounts.";
        setConnectError(message);
        setStatus("idle");
      }
    },
    [loadAvailableAccounts]
  );

  const { connectWallet } = useConnectWallet({
    onSuccess: ({ wallet }) => {
      if (!externalConnectionPending.current) return;
      externalConnectionPending.current = false;
      setIsConnectModalOpen(true);
      if (wallet.type === "ethereum") {
        void loadConnectedWallet(wallet);
      } else {
        setStatus("idle");
        setConnectError("Connect an Ethereum wallet for Lens.");
      }
    },
    onError: () => {
      if (!externalConnectionPending.current) return;
      externalConnectionPending.current = false;
      setStatus("idle");
      setConnectError("Wallet connection was canceled or could not be completed. Choose a wallet to try again.");
      setIsConnectModalOpen(true);
    },
  });

  const connectEmbeddedWallet = useCallback(async () => {
    const wallet = wallets.find(
      (item) =>
        item.type === "ethereum" &&
        (item.walletClientType === "privy" || item.walletClientType === "privy-v2")
    );
    if (!wallet) {
      setConnectError("Your Creative Platform wallet is unavailable. Connect another wallet.");
      return;
    }
    await loadConnectedWallet(wallet);
  }, [wallets, loadConnectedWallet]);

  const selectExternalWallet = useCallback(
    async (address: Address) => {
      const wallet = wallets.find(
        (item) =>
          item.type === "ethereum" &&
          item.address.toLowerCase() === address.toLowerCase()
      );
      if (!wallet) {
        setConnectError("This wallet disconnected. Connect it again to continue.");
        return;
      }
      await loadConnectedWallet(wallet);
    },
    [wallets, loadConnectedWallet]
  );

  const connectExternalWallet = useCallback(() => {
    setConnectError(null);
    setIsConnectModalOpen(false);
    setStatus("wallet-picker");
  }, []);

  // Give the Lens dialog a tick to close before Privy takes focus.
  useEffect(() => {
    if (status !== "wallet-picker" || externalConnectionPending.current) return;
    externalConnectionPending.current = true;
    connectWallet({ walletChainType: "ethereum-only" });
  }, [status, connectWallet]);

  const chooseWallet = useCallback(() => {
    setStatus("idle");
    setConnectError(null);
    setAvailableAccounts([]);
    setActiveSigner(null);
  }, []);

  const selectAccount = useCallback(
    async (account: LensAvailableAccount) => {
      if (!activeSigner?.account) {
        setConnectError("Wallet signer is not available.");
        return;
      }
      setStatus("authenticating");
      setConnectError(null);
      try {
        const signerAddress = activeSigner.account.address;
        // Link verified Lens account to Mixtape creator profile when server session is active.
        const linkBody = { account: account.address, signer: signerAddress };
        const challengeResponse = await fetch("/app/api/lens/account", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(linkBody),
        });
        if (challengeResponse.status === 401) {
          throw new Error("Sign in to Creative Platform before linking your Lens profile.");
        }
        const challenge = (await challengeResponse.json()) as { message?: string; error?: string };
        if (!challengeResponse.ok || !challenge.message) {
          throw new Error(challenge.error || "Could not prepare Lens account link.");
        }
        const signature = await activeSigner.signMessage({
          account: activeSigner.account,
          message: challenge.message,
        });
        const linkResponse = await fetch("/app/api/lens/account", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...linkBody, signature }),
        });
        if (!linkResponse.ok) {
          const errBody = (await linkResponse.json().catch(() => null)) as { error?: string } | null;
          throw new Error(errBody?.error || "Could not verify your Lens account link.");
        }

        const role =
          account.role === "owner"
            ? {
                accountOwner: {
                  app: evmAddress(MIXTAPE_LENS.app),
                  account: evmAddress(account.address),
                  owner: evmAddress(signerAddress),
                },
              }
            : {
                accountManager: {
                  app: evmAddress(MIXTAPE_LENS.app),
                  account: evmAddress(account.address),
                  manager: evmAddress(signerAddress),
                },
              };

        const signedIn = await lensClient.login({
          ...role,
          signMessage: signMessageWith(activeSigner),
        });
        if (signedIn.isErr()) throw new Error(signedIn.error.message);

        setSelectedAccount(account);
        setSessionClient(signedIn.value);
        setStatus("linked");
      } catch (err) {
        const message = err instanceof Error ? err.message : "Lens authentication failed.";
        setConnectError(message);
        setStatus("selecting");
      }
    },
    [activeSigner]
  );

  const openConnectModal = useCallback(() => {
    if (status === "wallet-picker") return;
    if (!authenticated) {
      login();
      return;
    }
    setConnectError(null);
    setIsConnectModalOpen(true);
  }, [authenticated, login, status]);

  const closeConnectModal = useCallback(() => {
    if (externalConnectionPending.current) return;
    setIsConnectModalOpen(false);
  }, []);

  const value = useMemo<LensSessionContextValue>(
    () => ({
      sessionClient,
      walletClient: activeSigner,
      selectedAccount,
      availableAccounts,
      status,
      isConnectModalOpen,
      connectError,
      lensAccount,
      canWrite,
      connectedExternalWallets,
      hasEmbeddedWallet,
      openConnectModal,
      closeConnectModal,
      clearConnectError: () => setConnectError(null),
      connectEmbeddedWallet,
      connectExternalWallet,
      selectExternalWallet,
      chooseWallet,
      selectAccount,
      disconnect,
    }),
    [
      sessionClient,
      activeSigner,
      selectedAccount,
      availableAccounts,
      status,
      isConnectModalOpen,
      connectError,
      lensAccount,
      canWrite,
      connectedExternalWallets,
      hasEmbeddedWallet,
      openConnectModal,
      closeConnectModal,
      connectEmbeddedWallet,
      connectExternalWallet,
      selectExternalWallet,
      chooseWallet,
      selectAccount,
      disconnect,
    ]
  );

  return <LensSessionContext.Provider value={value}>{children}</LensSessionContext.Provider>;
}

export function useLensSession(): LensSessionContextValue {
  const ctx = useContext(LensSessionContext);
  if (!ctx) {
    throw new Error("useLensSession must be used within LensSessionProvider");
  }
  return ctx;
}
