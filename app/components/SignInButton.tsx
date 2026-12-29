"use client";

import { useLinkAccount, useLogin, useLogout, useModalStatus, usePrivy, useWallets } from "@privy-io/react-auth";
import { useMutation } from "@tanstack/react-query";
import Link from "next/link";
import { isAddress } from "viem";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hasPrivyRecoveryLogin } from "../../lib/privy-recovery-login";
import { resolveSmartAccountAddress } from "../../lib/smart-wallet";
import { useLensSession } from "../context/LensSessionContext";
import WalletBalances from "./WalletBalances";

const APP_BASE = "/app";
const SIGN_IN_STARTUP_TIMEOUT_MS = 20_000;

type SignInButtonProps = {
  onChange?: (
    creator: { address: string; authenticated: boolean; sessionReady: boolean } | null
  ) => void;
  initialCreator?: { address: string } | null;
  onNewTape?: () => void;
  onTipOwnMeToken?: (meTokenAddress: string) => void;
};

export function SignInButton({
  onChange,
  initialCreator,
  onNewTape,
  onTipOwnMeToken
}: SignInButtonProps) {
  const { ready, authenticated, user, getAccessToken } = usePrivy();
  const { login } = useLogin();
  const { logout } = useLogout();
  const { isOpen: privyModalOpen } = useModalStatus();
  const linkFeedbackPendingRef = useRef(false);
  const [passkeyLinkStatus, setPasskeyLinkStatus] = useState("");
  const { linkPasskey, linkEmail, linkGoogle } = useLinkAccount({
    onSuccess: () => {
      setPasskeyLinkStatus("Account updated.");
      linkFeedbackPendingRef.current = true;
    },
    onError: (error) => {
      setPasskeyLinkStatus(error || "Could not update account.");
      linkFeedbackPendingRef.current = true;
    }
  });
  const { wallets } = useWallets();
  const lensSession = useLensSession();
  const [startupTimedOut, setStartupTimedOut] = useState(false);
  const [smartAccountAddress, setSmartAccountAddress] = useState<string | null>(null);
  const [smartWalletError, setSmartWalletError] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [panel, setPanel] = useState<"menu" | "metoken">("menu");
  const [meTokenInput, setMeTokenInput] = useState("");
  const [meTokenSaved, setMeTokenSaved] = useState("");
  const [meTokenStatus, setMeTokenStatus] = useState("");
  const [meTokenSaving, setMeTokenSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sessionReady, setSessionReady] = useState(Boolean(initialCreator));
  const menuRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sessionAddressRef = useRef<string | null>(initialCreator?.address.toLowerCase() ?? null);
  const drawerVisible = isOpen && !privyModalOpen;

  useEffect(() => {
    if (privyModalOpen && isOpen) {
      setIsOpen(false);
      setPanel("menu");
    }
  }, [privyModalOpen, isOpen]);

  useEffect(() => {
    if (privyModalOpen || !linkFeedbackPendingRef.current) return;
    linkFeedbackPendingRef.current = false;
    setIsOpen(true);
    setPanel("menu");
  }, [privyModalOpen]);

  useEffect(() => {
    if (ready) return;

    const timeout = window.setTimeout(() => {
      setStartupTimedOut(true);
    }, SIGN_IN_STARTUP_TIMEOUT_MS);

    return () => window.clearTimeout(timeout);
  }, [ready]);

  const closeDrawer = useCallback(() => {
    setIsOpen(false);
    setPanel("menu");
  }, []);

  const hasLinkedPasskey = useMemo(
    () => user?.linkedAccounts?.some((account) => account.type === "passkey") ?? false,
    [user?.linkedAccounts]
  );

  const hasRecoveryLogin = useMemo(
    () => hasPrivyRecoveryLogin(user?.linkedAccounts),
    [user?.linkedAccounts]
  );

  const signerWallet = useMemo(() => {
    const active = wallets.find((w) => w.type === "ethereum" && w.address);
    const embedded = wallets.find(
      (w) =>
        w.type === "ethereum" &&
        (w.walletClientType === "privy" || w.walletClientType === "privy-v2")
    );
    return embedded ?? active ?? null;
  }, [wallets]);

  const displayAddress = smartAccountAddress;
  const resolvedForSignerRef = useRef<string | null>(null);

  const { mutate: resolveSmartWallet, isPending } = useMutation({
    mutationFn: async () => {
      if (!signerWallet) return null;
      const accessToken = await getAccessToken().catch(() => null);
      return resolveSmartAccountAddress(signerWallet, { accessToken });
    },
    onSuccess: (address) => {
      if (address && isAddress(address)) {
        setSmartAccountAddress(address);
        setSmartWalletError(null);
      } else {
        setSmartAccountAddress(null);
        setSmartWalletError("Could not load your Alchemy Smart Wallet.");
      }
    },
    onError: (err) => {
      console.error("Smart wallet resolution failed:", err);
      setSmartAccountAddress(null);
      setSmartWalletError("Could not load your Alchemy Smart Wallet. Try retrying.");
    }
  });

  const syncSession = useCallback(
    async (walletAddress: string, signerAddress: string) => {
      if (sessionAddressRef.current === walletAddress.toLowerCase()) return;
      const accessToken = await getAccessToken();
      if (!accessToken) return;

      const response = await fetch(`${APP_BASE}/api/auth/session`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ walletAddress, signerAddress })
      });

      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        console.error("Session sync failed:", data?.error || response.status);
        setSessionReady(false);
        setSmartWalletError(data?.error || "Could not sync Smart Wallet session.");
        onChange?.({
          address: walletAddress,
          authenticated: true,
          sessionReady: false
        });
        return;
      }
      const data = (await response.json()) as {
        creator?: { meTokenAddress?: string; walletAddress?: string };
      };
      const sessionAddress = data.creator?.walletAddress || walletAddress;
      sessionAddressRef.current = sessionAddress.toLowerCase();
      setSessionReady(true);
      setSmartWalletError(null);
      if (data.creator?.meTokenAddress) {
        setMeTokenSaved(data.creator.meTokenAddress);
        setMeTokenInput(data.creator.meTokenAddress);
      }
      onChange?.({
        address: sessionAddress,
        authenticated: true,
        sessionReady: true
      });
    },
    [getAccessToken, onChange]
  );

  useEffect(() => {
    const nextSigner = signerWallet?.address?.toLowerCase() ?? null;
    if (resolvedForSignerRef.current !== nextSigner) {
      resolvedForSignerRef.current = nextSigner;
      setSmartAccountAddress(null);
      setSmartWalletError(null);
    }
    if (signerWallet && authenticated) {
      resolveSmartWallet();
    }
  }, [signerWallet, authenticated, resolveSmartWallet]);

  useEffect(() => {
    if (!ready) return;
    if (!authenticated) {
      onChange?.(null);
      setSessionReady(false);
      setSmartAccountAddress(null);
      setSmartWalletError(null);
      resolvedForSignerRef.current = null;
      sessionAddressRef.current = null;
      return;
    }
    onChange?.({
      address: displayAddress || "",
      authenticated: true,
      sessionReady
    });
  }, [ready, authenticated, displayAddress, onChange, sessionReady]);

  useEffect(() => {
    if (
      !authenticated ||
      !signerWallet?.address ||
      !isAddress(signerWallet.address) ||
      !smartAccountAddress ||
      !isAddress(smartAccountAddress)
    ) {
      return;
    }
    void syncSession(smartAccountAddress, signerWallet.address);
  }, [authenticated, smartAccountAddress, signerWallet, syncSession]);

  useEffect(() => {
    if (!isOpen || !sessionReady) return;
    void (async () => {
      const response = await fetch(`${APP_BASE}/api/creators/me`, { cache: "no-store" });
      if (!response.ok) return;
      const data = (await response.json()) as {
        creator?: { meTokenAddress?: string };
      };
      if (data.creator?.meTokenAddress) {
        setMeTokenSaved(data.creator.meTokenAddress);
        setMeTokenInput(data.creator.meTokenAddress);
      }
    })();
  }, [isOpen, sessionReady]);

  useEffect(() => {
    if (!drawerVisible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeDrawer();
        triggerRef.current?.focus();
      }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    const focusTimer = window.setTimeout(() => {
      panelRef.current?.querySelector<HTMLElement>("button, a, input")?.focus();
    }, 0);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(focusTimer);
    };
  }, [drawerVisible, closeDrawer]);

  const handleLogout = async () => {
    await fetch(`${APP_BASE}/api/auth/session`, { method: "DELETE" }).catch(() => null);
    await logout();
    setSmartAccountAddress(null);
    setSmartWalletError(null);
    resolvedForSignerRef.current = null;
    setIsOpen(false);
    setPanel("menu");
    setSessionReady(false);
    sessionAddressRef.current = null;
    onChange?.(null);
  };

  const handleCopy = async () => {
    if (!displayAddress) return;
    try {
      await navigator.clipboard.writeText(displayAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const handleSaveMeToken = async () => {
    const value = meTokenInput.trim();
    if (value && !isAddress(value)) {
      setMeTokenStatus("Enter a valid 0x address.");
      return;
    }
    setMeTokenSaving(true);
    setMeTokenStatus("");
    try {
      const response = await fetch(`${APP_BASE}/api/creators/me`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meTokenAddress: value || null })
      });
      const data = (await response.json().catch(() => null)) as {
        error?: string;
        creator?: { meTokenAddress?: string };
      } | null;
      if (!response.ok) {
        setMeTokenStatus(data?.error || "Could not save meToken.");
        return;
      }
      const saved = data?.creator?.meTokenAddress || "";
      setMeTokenSaved(saved);
      setMeTokenInput(saved);
      setMeTokenStatus(saved ? "Saved." : "Cleared.");
    } finally {
      setMeTokenSaving(false);
    }
  };

  if (!ready) {
    return (
      <button
        className="btn-led"
        type="button"
        disabled={!startupTimedOut}
        onClick={() => window.location.reload()}
      >
        {startupTimedOut ? "Retry sign-in" : "Loading…"}
      </button>
    );
  }

  if (authenticated) {
    const short =
      displayAddress && displayAddress.length > 10
        ? `${displayAddress.slice(0, 6)}…${displayAddress.slice(-4)}`
        : displayAddress || "My Account";

    return (
      <div className="account-menu" ref={menuRef}>
        <button
          ref={triggerRef}
          className="account-menu-trigger"
          onClick={() => {
            setIsOpen((v) => !v);
            setPanel("menu");
          }}
          disabled={isPending && !displayAddress}
          type="button"
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          aria-controls="account-drawer"
          aria-label={displayAddress ? `My Account ${short}` : "My Account"}
        >
          {displayAddress
            ? short
            : isPending || !smartWalletError
              ? "Connecting…"
              : "Retry Wallet"}
        </button>
        {passkeyLinkStatus && !drawerVisible ? (
          <p className="account-metoken-status account-link-status" role="status">
            {passkeyLinkStatus}
          </p>
        ) : null}
        {drawerVisible ? (
          <div className="account-drawer-root">
            <div
              className="account-menu-backdrop"
              aria-hidden="true"
              onClick={closeDrawer}
            />
            <div
              id="account-drawer"
              className="account-menu-panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby="account-drawer-title"
              ref={panelRef}
            >
              <div className="account-drawer-top">
                <h2 id="account-drawer-title" className="account-drawer-title">
                  Account
                </h2>
                <button
                  type="button"
                  className="account-drawer-close"
                  onClick={() => {
                    closeDrawer();
                    triggerRef.current?.focus();
                  }}
                  aria-label="Close account menu"
                >
                  ×
                </button>
              </div>
              {panel === "menu" ? (
                <>
                  <div className="account-menu-header">
                    <span className="account-menu-label">Smart Wallet</span>
                    {displayAddress ? (
                      <button
                        type="button"
                        className="account-menu-address"
                        onClick={() => void handleCopy()}
                        title={displayAddress}
                      >
                        {displayAddress}
                        {copied ? <em>Copied</em> : null}
                      </button>
                    ) : (
                      <p className="account-metoken-status">
                        {smartWalletError || "Resolving Alchemy Smart Wallet…"}
                      </p>
                    )}
                    {!displayAddress && smartWalletError ? (
                      <button
                        type="button"
                        className="account-menu-item"
                        disabled={isPending}
                        onClick={() => {
                          setSmartWalletError(null);
                          resolveSmartWallet();
                        }}
                      >
                        {isPending ? "Retrying…" : "Retry Smart Wallet"}
                      </button>
                    ) : null}
                    {sessionReady && displayAddress ? <WalletBalances address={displayAddress} /> : null}
                  </div>
                  <div className="account-menu-actions">
                    {!sessionReady ? (
                      <>
                        <p className="account-metoken-help">
                          {smartWalletError || "Finishing Smart Wallet sign-in…"}
                        </p>
                        {displayAddress && smartWalletError && signerWallet?.address ? (
                          <button
                            type="button"
                            className="account-menu-item"
                            onClick={() => {
                              setSmartWalletError(null);
                              void syncSession(displayAddress, signerWallet.address);
                            }}
                          >
                            Retry session sync
                          </button>
                        ) : null}
                      </>
                    ) : null}
                    {sessionReady && onNewTape ? (
                      <button
                        type="button"
                        className="account-menu-item"
                        onClick={() => {
                          closeDrawer();
                          onNewTape();
                        }}
                      >
                        New tape
                      </button>
                    ) : null}
                    {[
                      { href: "/", label: "Home" },
                      { href: "/?page=me", label: "My page", private: true },
                      { href: "/?page=playlists", label: "Playlists" },
                      { href: "/?page=tracks", label: "Tracks" },
                      { href: "/dashboard", label: "Creator studio", private: true },
                    ].filter(item => !item.private || sessionReady).map(item => (
                      <Link key={item.href} className="account-menu-item" href={item.href} onClick={closeDrawer}>
                        {item.label}
                      </Link>
                    ))}
                    {sessionReady ? (
                      <button
                        type="button"
                        className="account-menu-item"
                        onClick={() => {
                          closeDrawer();
                          lensSession.openConnectModal();
                        }}
                      >
                        {lensSession.selectedAccount
                          ? `Lens: ${lensSession.selectedAccount.label}`
                          : "Connect Lens"}
                      </button>
                    ) : null}
                    {sessionReady ? (
                      <button
                        type="button"
                        className="account-menu-item"
                        onClick={() => setPanel("metoken")}
                      >
                        meToken settings
                      </button>
                    ) : null}
                    {sessionReady ? (
                      <>
                        <button
                          type="button"
                          className="account-menu-item"
                          onClick={() => {
                            setPasskeyLinkStatus("");
                            closeDrawer();
                            linkPasskey({ name: "Mixtape" });
                          }}
                        >
                          {hasLinkedPasskey ? "Add another passkey" : "Add a passkey"}
                        </button>
                        {!hasRecoveryLogin ? (
                          <>
                            <p className="account-metoken-help">
                              Add email or Google so you can recover your account if you lose this
                              device.
                            </p>
                            <button
                              type="button"
                              className="account-menu-item"
                              onClick={() => {
                                setPasskeyLinkStatus("");
                                closeDrawer();
                                linkEmail();
                              }}
                            >
                              Link email for recovery
                            </button>
                            <button
                              type="button"
                              className="account-menu-item"
                              onClick={() => {
                                setPasskeyLinkStatus("");
                                closeDrawer();
                                linkGoogle();
                              }}
                            >
                              Link Google for recovery
                            </button>
                          </>
                        ) : null}
                        {passkeyLinkStatus ? (
                          <p className="account-metoken-status">{passkeyLinkStatus}</p>
                        ) : null}
                      </>
                    ) : null}
                    {sessionReady && meTokenSaved && onTipOwnMeToken ? (
                      <button
                        type="button"
                        className="account-menu-item"
                        onClick={() => {
                          closeDrawer();
                          onTipOwnMeToken(meTokenSaved);
                        }}
                      >
                        Tip my meToken
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="account-menu-item account-menu-item-danger"
                      onClick={() => void handleLogout()}
                    >
                      Log out
                    </button>
                  </div>
                </>
              ) : (
                <div className="account-metoken">
                  <button
                    type="button"
                    className="account-menu-back"
                    onClick={() => setPanel("menu")}
                  >
                    ← Back
                  </button>
                  <p className="account-menu-label">Your meToken address</p>
                  <p className="account-metoken-help">
                    Fans can tip you by buying this meToken with USDC (or swapped USDS/GHO).
                  </p>
                  <input
                    className="account-metoken-input"
                    value={meTokenInput}
                    onChange={(event) => setMeTokenInput(event.target.value)}
                    placeholder="0x…"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn-led account-metoken-save"
                    disabled={meTokenSaving}
                    onClick={() => void handleSaveMeToken()}
                  >
                    {meTokenSaving ? "Saving…" : "Save meToken"}
                  </button>
                  {meTokenStatus ? (
                    <p className="account-metoken-status">{meTokenStatus}</p>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <button className="btn-led" onClick={() => login()} disabled={isPending} type="button">
      {isPending ? "Connecting…" : "Sign In"}
    </button>
  );
}

export default SignInButton;
