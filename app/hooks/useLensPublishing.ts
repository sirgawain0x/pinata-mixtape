"use client";

import { useEffect, useState } from "react";
import { useWallets } from "@privy-io/react-auth";
import { lens } from "viem/chains";
import {
  evmAddress,
  uri,
  txHash,
  postId,
  PostReactionType,
} from "@lens-protocol/client";
import {
  fetchPost,
  post,
  editPost,
  deletePost,
  addReaction,
  undoReaction,
  transactionStatus,
} from "@lens-protocol/client/actions";
import {
  completeDelegableLensMutation,
  completeLensReactionResult,
  isLensTransactionRequest,
} from "../../lib/lens-mutation-result";
import { lensClient } from "../../lib/lens-client";
import { MIXTAPE_LENS } from "../../lib/lens-config";
import { submitLensOperation } from "../../lib/lens-submit-operation";
import { useLensSession } from "../context/LensSessionContext";

type PendingChange = { id: string; action: "edit" | "delete"; hash: string };
type UseLensPublishingOptions = { restorePendingPost?: boolean };

export function useLensPublishing(options: UseLensPublishingOptions = {}) {
  const { restorePendingPost = false } = options;
  const { wallets } = useWallets();
  const lensSession = useLensSession();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(null);
  const [publishedId, setPublishedId] = useState("");
  const [pendingContent, setPendingContent] = useState("");
  const [pendingHash, setPendingHash] = useState<string | null>(null);

  useEffect(() => {
    try {
      const change = JSON.parse(sessionStorage.getItem("mixtape:pending-lens-change") || "null");
      if (
        change &&
        /^0x[0-9a-f]{64}$/i.test(change.hash) &&
        typeof change.id === "string" &&
        ["edit", "delete"].includes(change.action)
      ) {
        setPendingChange(change);
      }
      if (restorePendingPost) {
        const saved = JSON.parse(sessionStorage.getItem("mixtape:pending-lens-post") || "null");
        if (
          saved &&
          /^0x[0-9a-f]{64}$/i.test(saved.hash) &&
          typeof saved.content === "string"
        ) {
          setPendingHash(saved.hash);
          setPendingContent(saved.content);
          setStatus("A post was already submitted. Check its confirmation before publishing again.");
        }
      }
    } catch {
      /* Recovery storage is optional. */
    }
  }, [restorePendingPost]);

  function connectedWalletFor(signer: string) {
    const connected = wallets.find((item) => item.address.toLowerCase() === signer.toLowerCase());
    if (!connected) throw new Error("Reconnect your Lens wallet.");
    return connected;
  }

  function requireActiveSession() {
    if (!lensSession.sessionClient || !lensSession.walletClient || !lensSession.selectedAccount) {
      lensSession.openConnectModal();
      throw new Error("Connect your Lens profile to continue.");
    }
    const signer = lensSession.walletClient.account?.address;
    if (!signer) throw new Error("Reconnect your Lens wallet.");
    return {
      client: lensSession.sessionClient,
      wallet: lensSession.walletClient,
      signer,
      account: lensSession.selectedAccount.address,
    };
  }

  async function confirmPost(hash: string) {
    setStatus("Post submitted. Waiting for Lens confirmation…");
    for (let attempt = 0; attempt < 12; attempt++) {
      const confirmed = await fetchPost(lensClient, { txHash: txHash(hash) });
      if (confirmed.isOk() && confirmed.value) {
        setPublishedId(confirmed.value.id);
        setStatus("Published to Creative Platform on Lens.");
        try {
          sessionStorage.removeItem("mixtape:pending-lens-post");
        } catch {
          /* Optional recovery storage. */
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error("Your post was submitted. Check confirmation again shortly; do not publish a duplicate.");
  }

  async function publish(content: string) {
    if (busy || publishedId) return;
    setBusy(true);
    try {
      if (pendingHash) {
        await confirmPost(pendingHash);
        return;
      }
      const active = requireActiveSession();
      setStatus("Preparing your public post…");
      const response = await fetch("/app/api/lens/metadata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      const metadata = await response.json();
      if (!response.ok) throw new Error(metadata.error || "Could not prepare post metadata.");
      const result = await post(active.client, {
        contentUri: uri(metadata.contentUri),
        feed: evmAddress(MIXTAPE_LENS.feed),
      });
      if (result.isErr()) throw result.error;
      const hash = await completeDelegableLensMutation(result.value, () =>
        submitLensOperation(result.value, active.wallet, connectedWalletFor(active.signer), lens.id)
      );
      setPendingHash(hash);
      setPendingContent(content);
      try {
        sessionStorage.setItem("mixtape:pending-lens-post", JSON.stringify({ hash, content }));
      } catch {
        /* Optional recovery storage. */
      }
      await confirmPost(hash);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Lens publishing failed. Your draft is still here.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmChange(change: PendingChange) {
    setStatus("Change submitted. Waiting for Lens confirmation…");
    for (let attempt = 0; attempt < 12; attempt++) {
      const result = await transactionStatus(lensClient, { txHash: txHash(change.hash) });
      if (result.isOk() && result.value.__typename === "FinishedTransactionStatus") {
        setPendingChange(null);
        try {
          sessionStorage.removeItem("mixtape:pending-lens-change");
        } catch {
          /* Optional recovery storage. */
        }
        setStatus(change.action === "delete" ? "Post deleted." : "Post updated.");
        return true;
      }
      if (result.isOk() && result.value.__typename === "FailedTransactionStatus") {
        setPendingChange(null);
        try {
          sessionStorage.removeItem("mixtape:pending-lens-change");
        } catch {
          /* Optional recovery storage. */
        }
        throw new Error("Lens could not complete this change. You can try again.");
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error("Change submitted. Check confirmation again; your change will not be submitted twice.");
  }

  async function act(
    id: string,
    action: "edit" | "delete" | "hype" | "unhype",
    content?: string
  ): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    try {
      if (pendingChange) {
        if (pendingChange.id !== id || pendingChange.action !== action) {
          throw new Error("Check your submitted change before starting another action.");
        }
        return await confirmChange(pendingChange);
      }
      const active = requireActiveSession();
      if (action === "hype" || action === "unhype") {
        const result = await (action === "hype" ? addReaction : undoReaction)(active.client, {
          post: postId(id),
          reaction: PostReactionType.Upvote,
        });
        if (result.isErr()) throw result.error;
        const reactionValue = result.value;
        if (isLensTransactionRequest(reactionValue)) {
          await submitLensOperation(
            reactionValue,
            active.wallet,
            connectedWalletFor(active.signer),
            lens.id
          );
        } else {
          completeLensReactionResult(reactionValue);
        }
      } else {
        let contentUri: string | undefined;
        if (action === "edit") {
          const response = await fetch("/app/api/lens/metadata", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content }),
          });
          const metadata = await response.json();
          if (!response.ok) throw new Error(metadata.error || "Could not prepare edit.");
          contentUri = metadata.contentUri;
        }
        const result =
          action === "edit"
            ? await editPost(active.client, { post: postId(id), contentUri: uri(contentUri!) })
            : await deletePost(active.client, { post: postId(id) });
        if (result.isErr()) throw result.error;
        const hash = await completeDelegableLensMutation(result.value, () =>
          submitLensOperation(result.value, active.wallet, connectedWalletFor(active.signer), lens.id)
        );
        const change: PendingChange = { id, action, hash };
        setPendingChange(change);
        try {
          sessionStorage.setItem("mixtape:pending-lens-change", JSON.stringify(change));
        } catch {
          /* Optional recovery storage. */
        }
        await confirmChange(change);
      }
      setStatus(
        action === "delete"
          ? "Post deleted."
          : action === "edit"
            ? "Post updated."
            : action === "hype"
              ? "Hyped."
              : "Hype removed."
      );
      return true;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not complete this action.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    readClient: lensSession.sessionClient || lensClient,
    connectedAccount: lensSession.selectedAccount?.address,
    account: lensSession.selectedAccount?.address ?? "",
    accountLabel: lensSession.selectedAccount?.label ?? "",
    openConnectModal: lensSession.openConnectModal,
    disconnect: lensSession.disconnect,
    findAccounts: async () => {
      lensSession.openConnectModal();
    },
    connect: async () => {
      lensSession.openConnectModal();
    },
    status,
    busy,
    publishedId,
    pendingHash,
    pendingContent,
    pendingChange,
    publish,
    act,
  };
}
