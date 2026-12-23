"use client";

import { useLensSession } from "../context/LensSessionContext";
import DesignDialog from "./DesignDialog";

function shortenAddress(address: string) {
  return address.length > 10 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export function ConnectLensModal() {
  const {
    isConnectModalOpen,
    closeConnectModal,
    status,
    selectedAccount,
    availableAccounts,
    connectError,
    connectedExternalWallets,
    hasEmbeddedWallet,
    connectEmbeddedWallet,
    connectExternalWallet,
    selectExternalWallet,
    chooseWallet,
    selectAccount,
    clearConnectError,
    disconnect,
  } = useLensSession();

  if (!isConnectModalOpen) return null;

  const title = status === "linked" ? "Lens connected" : "Connect Lens";
  const description =
    status === "linked"
      ? "You can now post, hype, and comment across the Creative Platform feed."
      : status === "selecting"
        ? "Wallet connected. Choose your Lens profile to sign in."
        : status === "authenticating"
          ? "Approve the link and Lens sign-in requests in your wallet."
          : "Choose the wallet that owns or manages your Lens profile.";

  return (
    <DesignDialog title={title} onClose={closeConnectModal} className="mt-lens-modal">
      <p className="mt-note">{description}</p>

      {connectError ? (
        <div role="alert" className="mt-error">
          <p>{connectError}</p>
          <button type="button" onClick={clearConnectError}>
            Clear
          </button>
        </div>
      ) : null}

      {status === "idle" ? (
        <div className="mt-lens-wallet-list">
          {connectedExternalWallets.map((address) => (
            <button
              key={address}
              type="button"
              className="mt-lens-option"
              onClick={() => void selectExternalWallet(address)}
            >
              <strong>Use connected wallet</strong>
              <small>{shortenAddress(address)}</small>
            </button>
          ))}
          {hasEmbeddedWallet ? (
            <button
              type="button"
              className="mt-lens-option"
              onClick={() => void connectEmbeddedWallet()}
            >
              <strong>Use Creative Platform wallet</strong>
              <small>Sign with your embedded smart wallet</small>
            </button>
          ) : null}
          <button
            type="button"
            className="mt-lens-option"
            onClick={connectExternalWallet}
          >
            <strong>Connect external wallet</strong>
            <small>MetaMask, Rainbow, Coinbase Wallet, etc.</small>
          </button>
        </div>
      ) : null}

      {status === "connecting" ? (
        <p role="status" className="mt-note">
          Looking up Lens profiles for this wallet…
        </p>
      ) : null}

      {status === "authenticating" ? (
        <p role="status" className="mt-note">
          Waiting for Lens sign-in…
        </p>
      ) : null}

      {status === "selecting" ? (
        <div className="mt-lens-wallet-list">
          {availableAccounts.map((account) => (
            <button
              key={account.address}
              type="button"
              className="mt-lens-option"
              onClick={() => void selectAccount(account)}
            >
              <strong>{account.label}</strong>
              <small>
                {shortenAddress(account.address)} · {account.role}
              </small>
            </button>
          ))}
          <button type="button" className="secondary-button" onClick={chooseWallet}>
            Use a different wallet
          </button>
        </div>
      ) : null}

      {status === "linked" && selectedAccount ? (
        <div className="mt-lens-wallet-list">
          <div role="status" className="mt-lens-connected-card">
            <strong>{selectedAccount.label}</strong>
            <small>{shortenAddress(selectedAccount.address)}</small>
          </div>
          <div className="mt-post-actions">
            <button type="button" className="secondary-button" onClick={disconnect}>
              Disconnect
            </button>
            <button type="button" className="mt-primary" onClick={closeConnectModal}>
              Done
            </button>
          </div>
        </div>
      ) : null}
    </DesignDialog>
  );
}
