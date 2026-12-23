import { InternetIdentityProvider } from "@caffeineai/core-infrastructure";
import ReactDOM from "react-dom/client";
import App from "./App";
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

ReactDOM.createRoot(document.getElementById("root")!).render(
  <InternetIdentityProvider>
    <SignInProvider>
      <App />
    </SignInProvider>
  </InternetIdentityProvider>,
);
