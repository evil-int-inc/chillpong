import { InternetIdentityProvider } from "@caffeineai/core-infrastructure";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ReactDOM from "react-dom/client";
import App from "./App";
import { LegacyTelegramRecoveryPage } from "./components/auth/LegacyTelegramRecoveryPage";
import { SignInProvider } from "./components/auth/SignInProvider";
import { TelegramPairingPage } from "./components/auth/TelegramPairingPage";
import { telegramMiniAppService } from "./services/telegram-mini-app.service";
import { telegramSessionService } from "./services/telegram-session.service";
import { themeService } from "./services/themeService";
import "./index.css";

BigInt.prototype.toJSON = function () {
  return this.toString();
};

declare global {
  interface BigInt {
    toJSON(): string;
  }
}

// Apply the underground club theme before the first paint.
themeService.initialize();
telegramMiniAppService.initialize();

const telegramPairing = telegramMiniAppService.pairingLaunch();
const telegramRecovery = window.location.pathname === "/recover-telegram";
if (!telegramPairing && !telegramRecovery) {
  const fields = telegramMiniAppService.signInFields();
  if (fields) {
    // Verify the launch while fresh without creating a member or session.
    // A failed background request can still be retried when Sign in is pressed.
    void telegramSessionService
      .prepareMiniAppLaunch(fields)
      .catch(() => undefined);
  }
}
ReactDOM.createRoot(document.getElementById("root")!).render(
  telegramPairing ? (
    <TelegramPairingPage fields={telegramPairing} />
  ) : telegramRecovery ? (
    <QueryClientProvider client={new QueryClient()}>
      <LegacyTelegramRecoveryPage />
    </QueryClientProvider>
  ) : (
    <InternetIdentityProvider>
      <SignInProvider>
        <App />
      </SignInProvider>
    </InternetIdentityProvider>
  ),
);
