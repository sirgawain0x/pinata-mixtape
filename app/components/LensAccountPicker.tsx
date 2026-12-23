"use client";

import type { useLensPublishing } from "../hooks/useLensPublishing";

export default function LensAccountPicker({
  lens,
  locked = false,
}: {
  lens: ReturnType<typeof useLensPublishing>;
  locked?: boolean;
}) {
  if (lens.connectedAccount) {
    return (
      <div className="mt-lens-account-picker mt-lens-account-connected">
        <span className="mt-note">
          Lens: <strong>{lens.accountLabel || lens.connectedAccount}</strong>
        </span>
        <button
          type="button"
          className="secondary-button"
          disabled={lens.busy || locked}
          onClick={lens.openConnectModal}
        >
          Manage Lens
        </button>
      </div>
    );
  }

  return (
    <div className="mt-lens-account-picker">
      <button type="button" disabled={lens.busy || locked} onClick={lens.openConnectModal}>
        Connect Lens
      </button>
    </div>
  );
}
