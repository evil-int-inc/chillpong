import type {
  TelegramEventReceiver,
  TelegramMiniAppApi,
} from "@/services/telegram-mini-app.service";

export interface TelegramLoginResult {
  id_token?: string;
  error?: string;
}

export interface TelegramLoginOptions {
  client_id: number;
  nonce: string;
  scope: ["profile"];
  lang: string;
}

export interface TelegramLoginSdk {
  auth(
    options: TelegramLoginOptions,
    callback: (result: TelegramLoginResult) => void,
  ): void;
  close(): void;
}

declare global {
  interface Window {
    Telegram?: {
      Login?: TelegramLoginSdk;
      WebApp?: TelegramMiniAppApi;
      WebView?: TelegramEventReceiver;
    };
    TelegramWebviewProxy?: {
      postEvent(eventType: string, eventData: string): void;
    };
  }
}

const TELEGRAM_ORIGIN = "https://oauth.telegram.org";
const SDK_URL = "https://oauth.telegram.org/js/telegram-login.js?6";
const POPUP_CLOSE_GRACE_MS = 1_000;

class BrowserTelegramLogin implements TelegramLoginSdk {
  private dispose: (() => void) | undefined;

  close(): void {
    const cleanup = this.dispose;
    this.dispose = undefined;
    cleanup?.();
  }

  auth(
    options: TelegramLoginOptions,
    callback: (result: TelegramLoginResult) => void,
  ): void {
    this.close();
    // Keep the site origin explicit. Bots without the new Login Widget enabled
    // fall back to legacy login; reject that response below with a setup error.
    const url = new URL("/auth", TELEGRAM_ORIGIN);
    url.search = new URLSearchParams({
      response_type: "post_message",
      client_id: String(options.client_id),
      origin: window.location.origin,
      // The registered callback is shared by linking and login from any route.
      redirect_uri: new URL("/profile", window.location.origin).href,
      scope: ["openid", ...options.scope].join(" "),
      nonce: options.nonce,
      lang: options.lang,
    }).toString();
    // Open inside the click handler, without awaiting a request, so mobile
    // browsers retain the user activation required to allow the popup.
    const popup = window.open(
      url.href,
      "chillpong_telegram_link",
      "popup=yes,width=550,height=650",
    );
    if (!popup) throw new Error("Telegram popup was blocked");

    let pending = true;
    let timer: number | undefined;
    let closeTimer: number | undefined;
    const finish = (result: TelegramLoginResult) => {
      if (!pending) return;
      this.close();
      callback(result);
    };
    const onMessage = (event: MessageEvent) => {
      // Both checks are required: another Telegram tab or an arbitrary
      // window must not be able to complete this popup's link request.
      if (event.origin !== TELEGRAM_ORIGIN || event.source !== popup) return;
      let data: unknown = event.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          return;
        }
      }
      if (!data || typeof data !== "object") return;
      const result = data as Record<string, unknown>;
      if (result.event !== "auth_result") return;
      if (typeof result.error === "string" && result.error) {
        finish({ error: result.error });
      } else if (typeof result.result === "string" && result.result) {
        // Only the signed token goes to the canister; all claims, including
        // the server nonce and client ID, are verified there as before.
        finish({ id_token: result.result });
      } else if (result.result && typeof result.result === "object") {
        // Legacy Login Widget returns a bot-token-signed user object, not the
        // OIDC ID token verified by the canister. Do not treat it as a link.
        finish({ error: "legacy_login" });
      } else {
        finish({ error: "missing_id_token" });
      }
    };
    this.dispose = () => {
      pending = false;
      window.clearInterval(timer);
      window.clearTimeout(closeTimer);
      window.removeEventListener("message", onMessage);
      try {
        popup.close();
      } catch {
        // The browser may prevent closing a window; its listener is removed.
      }
    };
    window.addEventListener("message", onMessage);
    timer = window.setInterval(() => {
      if (popup.closed && closeTimer === undefined) {
        window.clearInterval(timer);
        // Telegram posts the result and then closes its popup. The close check
        // can run before the queued message, especially after a suspended tab
        // resumes. Keep the listener briefly so approval wins over cancellation.
        closeTimer = window.setTimeout(
          () => finish({ error: "popup_closed" }),
          POPUP_CLOSE_GRACE_MS,
        );
      }
    }, 200);
    try {
      popup.focus();
    } catch {
      // Authorization can still finish if the browser refuses window focus.
    }
  }
}

export class TelegramLoginService {
  private loading: Promise<TelegramLoginSdk> | undefined;
  private browserLogin: TelegramLoginSdk | undefined;

  load(): Promise<TelegramLoginSdk> {
    if (typeof window.TelegramWebviewProxy?.postEvent !== "function") {
      this.browserLogin ??= new BrowserTelegramLogin();
      return Promise.resolve(this.browserLogin);
    }
    // Preserve Telegram's native in-app handoff. Its SDK already includes origin
    // for that route, and the Telegram client supplies the native event bridge.
    if (window.Telegram?.Login) return Promise.resolve(window.Telegram.Login);
    if (this.loading) return this.loading;
    this.loading = new Promise<TelegramLoginSdk>((resolve, reject) => {
      const miniAppBridge = window.Telegram?.WebView;
      const script = document.createElement("script");
      script.src = SDK_URL;
      script.async = true;
      const timeout = window.setTimeout(() => fail(), 15_000);
      const fail = () => {
        window.clearTimeout(timeout);
        script.remove();
        this.loading = undefined;
        reject(
          new Error(
            "Couldn't load Telegram. Check your connection and try again.",
          ),
        );
      };
      script.onerror = fail;
      script.onload = () => {
        window.clearTimeout(timeout);
        // Telegram Login installs its own WebView. Keep Mini App layout events
        // flowing after visiting Profile, and leave OAuth events with Login.
        const loginBridge = window.Telegram?.WebView;
        if (miniAppBridge && loginBridge && loginBridge !== miniAppBridge) {
          const receiveLogin = loginBridge.receiveEvent.bind(loginBridge);
          loginBridge.receiveEvent = (type, data) => {
            if (type.startsWith("oauth_")) receiveLogin(type, data);
            else miniAppBridge.receiveEvent(type, data);
          };
        }
        if (window.Telegram?.Login) resolve(window.Telegram.Login);
        else fail();
      };
      document.head.appendChild(script);
    });
    return this.loading;
  }
}

export const telegramLoginService = new TelegramLoginService();
