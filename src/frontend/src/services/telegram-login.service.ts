import {
  type TelegramEventReceiver,
  type TelegramMiniAppApi,
  telegramMiniAppService,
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
    popup?: Window,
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

// Use Telegram Login's in-app exchange without letting the popup SDK fall
// back to a browser that cannot post the approval back to this WebView.
class MiniAppTelegramLogin implements TelegramLoginSdk {
  private dispose?: () => void;

  close() {
    this.dispose?.();
    this.dispose = undefined;
  }

  auth(
    options: TelegramLoginOptions,
    callback: (result: TelegramLoginResult) => void,
  ) {
    this.close();
    const controller = new AbortController();
    const { signal } = controller;
    let stage: "probe" | "request" | "approval" | "exchange" = "probe";
    const finish = (result: TelegramLoginResult) => {
      if (signal.aborted) return;
      this.close();
      callback(result);
    };
    const request = async (params: URLSearchParams) => {
      const response = await fetch(`${TELEGRAM_ORIGIN}/inapp?${params}`, {
        signal,
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) throw new Error("Telegram authorization failed");
      return response.json();
    };
    const receive = async (type: string, data: unknown) => {
      if (signal.aborted) return;
      if (type === "oauth_result_failed") return finish({ error: "cancelled" });
      if (type === "oauth_supported" && stage === "probe") {
        window.clearTimeout(probe);
        stage = "request";
        const { url } = await request(
          new URLSearchParams({
            scope: ["openid", ...options.scope].join(" "),
            origin: window.location.origin,
            client_id: String(options.client_id),
            response_type: "id_token",
            nonce: options.nonce,
          }),
        );
        if (signal.aborted) return;
        const link = new URL(url);
        if (
          !(
            (link.origin === "https://t.me" && link.pathname === "/oauth") ||
            (link.protocol === "tg:" &&
              (link.hostname === "oauth" ||
                (link.hostname === "resolve" &&
                  link.searchParams.get("domain") === "oauth")))
          )
        ) {
          return finish({ error: "invalid_oauth_link" });
        }
        stage = "approval";
        telegramMiniAppService.requestOAuth(url);
      } else if (type === "oauth_result_confirmed" && stage === "approval") {
        stage = "exchange";
        const payload = typeof data === "string" ? JSON.parse(data) : data;
        const code = new URL(payload.result_url).searchParams.get("token");
        if (!code) return finish({ error: "missing_token" });
        const { result } = await request(new URLSearchParams({ code }));
        finish(
          typeof result === "string" && result
            ? { id_token: result }
            : { error: "missing_id_token" },
        );
      }
    };
    const unsubscribe = telegramMiniAppService.onOAuthEvent((type, data) => {
      void receive(type, data).catch(() => finish({ error: "oauth_failed" }));
    });
    const probe = window.setTimeout(
      () => finish({ error: "oauth_unsupported" }),
      2500,
    );
    this.dispose = () => {
      controller.abort();
      window.clearTimeout(probe);
      unsubscribe();
    };
    try {
      telegramMiniAppService.requestOAuth();
    } catch {
      finish({ error: "oauth_unsupported" });
    }
  }
}

class BrowserTelegramLogin implements TelegramLoginSdk {
  private dispose: (() => void) | undefined;

  close(): void {
    const cleanup = this.dispose;
    this.dispose = undefined;
    cleanup?.();
  }

  openPopup(url = "about:blank"): Window {
    const popup = window.open(
      url,
      "chillpong_telegram_link",
      "popup=yes,width=550,height=650",
    );
    if (!popup) throw new Error("Telegram popup was blocked");
    return popup;
  }

  auth(
    options: TelegramLoginOptions,
    callback: (result: TelegramLoginResult) => void,
    reservedPopup?: Window,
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
    const popup = reservedPopup ?? this.openPopup(url.href);
    if (popup.closed) {
      callback({ error: "popup_closed" });
      return;
    }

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
    if (reservedPopup) {
      try {
        popup.location.replace(url.href);
      } catch {
        finish({ error: "popup_navigation_failed" });
        return;
      }
    }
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
  private miniAppLogin = new MiniAppTelegramLogin();
  private loading: Promise<TelegramLoginSdk> | undefined;
  private browserLogin: BrowserTelegramLogin | undefined;

  forBrowser(): BrowserTelegramLogin {
    this.browserLogin ??= new BrowserTelegramLogin();
    return this.browserLogin;
  }

  reserveBrowserPopup(): Window | undefined {
    if (
      telegramMiniAppService.isInTelegramMiniApp() ||
      typeof window.TelegramWebviewProxy?.postEvent === "function"
    ) {
      return undefined;
    }
    return this.forBrowser().openPopup();
  }

  load(): Promise<TelegramLoginSdk> {
    if (telegramMiniAppService.isInTelegramMiniApp())
      return Promise.resolve(this.miniAppLogin);
    if (typeof window.TelegramWebviewProxy?.postEvent !== "function") {
      return Promise.resolve(this.forBrowser());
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
