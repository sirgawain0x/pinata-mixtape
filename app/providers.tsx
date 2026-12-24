"use client";

import { base, mainnet, lens } from "viem/chains";
import { PrivyProvider } from "@privy-io/react-auth";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { queryClient } from "../config";
import { MIXTAPE_PRIVY_LOGIN_METHODS } from "../lib/privy-client-config";
import { LensSessionProvider } from "./context/LensSessionContext";
import { ConnectLensModal } from "./components/ConnectLensModal";
import { PwaRegistrar } from "./components/PwaRegistrar";
import { AdFreeMembershipSync } from "./components/AdFreeMembershipSync";

type Props = {
  children: ReactNode;
};

export function Providers({ children }: Props) {
  const privyAppId = process.env.NEXT_PUBLIC_PRIVY_APP_ID || "missing-privy-app-id";
  const privyClientId = process.env.NEXT_PUBLIC_PRIVY_CLIENT_ID?.trim() || undefined;

  return (
    <PrivyProvider
      appId={privyAppId}
      clientId={privyClientId}
      config={{
        walletConnectCloudProjectId: process.env.NEXT_PUBLIC_WC_PROJECT_ID || undefined,
        supportedChains: [base, mainnet, lens],
        appearance: {
          accentColor: "#00f5a0",
          theme: "dark",
          logo: "/app/mixtape/mark.svg",
          landingHeader: "Welcome to Creative Platform",
          loginMessage: "Your music. Your video. One Creative login.",
          showWalletLoginFirst: false,
        },
        embeddedWallets: {
          ethereum: {
            createOnLogin: "users-without-wallets",
          },
        },
        loginMethods: [...MIXTAPE_PRIVY_LOGIN_METHODS],
      }}
    >
      <QueryClientProvider client={queryClient}>
        <LensSessionProvider>
          <PwaRegistrar />
          <AdFreeMembershipSync />
          {children}
          <ConnectLensModal />
        </LensSessionProvider>
      </QueryClientProvider>
    </PrivyProvider>
  );
}
