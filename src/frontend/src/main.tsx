import { InternetIdentityProvider } from "@caffeineai/core-infrastructure";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ReactDOM from "react-dom/client";
import App from "./App";
import { BrowserSignInPage } from "./components/auth/BrowserSignInPage";
import { SignInProvider } from "./components/auth/SignInProvider";
import { telegramMiniAppService } from "./services/telegram-mini-app.service";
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

const isDeviceApproval = window.location.pathname === "/authorize-device";
ReactDOM.createRoot(document.getElementById("root")!).render(
  isDeviceApproval ? (
    <QueryClientProvider client={new QueryClient()}>
      <BrowserSignInPage />
    </QueryClientProvider>
  ) : (
    <InternetIdentityProvider>
      <SignInProvider>
        <App />
      </SignInProvider>
    </InternetIdentityProvider>
  ),
);
