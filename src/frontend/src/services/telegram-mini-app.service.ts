export interface TelegramMiniAppApi {
  initData?: string;
  version?: string;
  platform?: string;
  isExpanded?: boolean;
  isFullscreen?: boolean;
  onEvent?(
    event: "fullscreenChanged" | "fullscreenFailed",
    callback: () => void,
  ): void;
  ready?(): void;
  expand?(): void;
  requestFullscreen?(): void;
  openLink?(url: string): void;
  openTelegramLink?(url: string): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  isVerticalSwipesEnabled?: boolean;
  disableVerticalSwipes?(): void;
}

export interface TelegramEventReceiver {
  receiveEvent(eventType: string, eventData: unknown): void;
}

declare global {
  interface Window {
    TelegramGameProxy?: TelegramEventReceiver;
  }
}

const TELEGRAM_WEB_ORIGIN = "https://web.telegram.org";
const CLUB_BACKGROUND = "#101010";
const LAUNCH_KEY = "chillpong.telegram.layout";
const PAIRING_KEY = /^cp_link_[A-Za-z0-9_-]{43}$/;

interface MiniAppLaunch {
  version?: string;
  platform?: string;
}

/** Telegram owns the Mini App window, including its close and minimize controls. */
export class TelegramMiniAppService {
  private initialized = false;
  // The router can remove launch parameters when opening a shared bracket URL.
  private readonly launch = this.initialLaunch();
  // Capture before the router removes the launch hash. Never cache proof in storage.
  private readonly launchData =
    typeof window === "undefined"
      ? null
      : new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");

  signInFields(): [string, string][] | null {
    if (!this.isInTelegramMiniApp()) return null;
    const current = new URLSearchParams(window.location.hash.slice(1)).get(
      "tgWebAppData",
    );
    const raw = current || window.Telegram?.WebApp?.initData || this.launchData;
    if (!raw || raw.length > 32768) return null;
    const fields = new URLSearchParams(raw);
    if (
      !fields.has("signature") ||
      !fields.has("user") ||
      !fields.has("auth_date")
    )
      return null;
    // Preserve the signed JSON verbatim and leave duplicate detection to the verifier.
    fields.delete("hash");
    return Array.from(fields.entries());
  }

  pairingLaunch(): [string, string][] | null {
    const fields = this.signInFields();
    const start = fields?.find(([key]) => key === "start_param")?.[1];
    return start && PAIRING_KEY.test(start) ? fields : null;
  }

  pairingUrl(key: string): string {
    const url = new URL("https://t.me/chill_pong_bot");
    url.searchParams.set("startapp", key);
    return url.href;
  }

  reopenFromTelegram(): boolean {
    if (!this.isInTelegramMiniApp()) return false;
    if (
      typeof window.TelegramWebviewProxy?.postEvent !== "function" &&
      window.parent === window &&
      !window.Telegram?.WebApp?.openTelegramLink &&
      typeof (window.external as External & { notify?: unknown })?.notify !==
        "function"
    ) {
      return false;
    }
    const url = new URL("https://t.me/chill_pong_bot");
    // An explicit launch requests fresh signed initData from Telegram.
    const params = new URLSearchParams({ startapp: `cp_signin_${Date.now()}` });
    url.search = params.toString();
    try {
      const app = window.Telegram?.WebApp;
      if (app?.openTelegramLink) app.openTelegramLink(url.href);
      else
        this.postEvent("web_app_open_tg_link", {
          path_full: url.pathname + url.search,
        });
      return true;
    } catch {
      return false;
    }
  }

  private initialLaunch(): MiniAppLaunch {
    const launch = this.readLaunchParameters();
    if (
      typeof window === "undefined" ||
      typeof window.TelegramWebviewProxy?.postEvent !== "function"
    )
      return launch;

    // A reload after in-app navigation has no launch hash. Keep only layout
    // metadata for this WebView, never Telegram's signed user data.
    try {
      if (this.hasLaunchContext(launch)) {
        sessionStorage.setItem(LAUNCH_KEY, JSON.stringify(launch));
        return launch;
      }
      const navigation = performance.getEntriesByType?.("navigation")[0] as
        | PerformanceNavigationTiming
        | undefined;
      if (navigation?.type === "reload") {
        const saved = JSON.parse(sessionStorage.getItem(LAUNCH_KEY) ?? "null");
        if (this.hasLaunchContext(saved)) return saved;
      }
      sessionStorage.removeItem(LAUNCH_KEY);
    } catch {
      // Storage may be disabled in an embedded browser.
    }
    return launch;
  }

  /** UI environment detection only; account authentication still uses verified proofs. */
  isInTelegramMiniApp(): boolean {
    if (typeof window === "undefined") return false;
    if (this.hasLaunchContext(window.Telegram?.WebApp)) return true;

    const current = this.readLaunchParameters();
    if (
      !this.hasLaunchContext({
        version: current.version ?? this.launch.version,
        platform: current.platform ?? this.launch.platform,
      })
    )
      return false;

    // A login widget, a generic iframe, or external.notify alone is not a
    // Mini App. Require Telegram launch metadata together with a host transport.
    return (
      typeof window.TelegramWebviewProxy?.postEvent === "function" ||
      typeof (window.external as External & { notify?: unknown })?.notify ===
        "function" ||
      window.parent !== window
    );
  }

  private readLaunchParameters(): MiniAppLaunch {
    if (typeof window === "undefined") return {};
    const parameters = new URLSearchParams(window.location.hash.slice(1));
    return {
      version: parameters.get("tgWebAppVersion") ?? undefined,
      platform: parameters.get("tgWebAppPlatform") ?? undefined,
    };
  }

  private hasLaunchContext(context?: MiniAppLaunch): boolean {
    return (
      /^\d+\.\d+(?:\.\d+)?$/.test(context?.version ?? "") &&
      !!context?.platform?.trim() &&
      context.platform.trim() !== "unknown"
    );
  }

  private supports(major: number, minor = 0): boolean {
    const version =
      window.Telegram?.WebApp?.version ??
      this.readLaunchParameters().version ??
      this.launch.version;
    if (!version) return false;
    const [currentMajor, currentMinor] = version.split(".").map(Number);
    return (
      currentMajor > major || (currentMajor === major && currentMinor >= minor)
    );
  }

  /** Run once per document so navigation never undoes a user's choice to collapse. */
  initialize(): void {
    if (this.initialized || !this.isInTelegramMiniApp()) return;
    this.initialized = true;
    const app = window.Telegram?.WebApp;
    const fullscreen = this.supports(8);
    const platform =
      app?.platform ??
      this.readLaunchParameters().platform ??
      this.launch.platform;
    const setMobileFullscreen = (active: boolean) => {
      const root = document.documentElement;
      if (active && (platform === "ios" || platform?.startsWith("android")))
        root.dataset.telegramFullscreen = platform;
      else delete root.dataset.telegramFullscreen;
    };
    if (fullscreen) {
      document.documentElement.dataset.telegramMiniApp = "";
      // Reserve space before the first paint, even if the host sends zero
      // insets during its fullscreen transition.
      setMobileFullscreen(true);
      // The WebApp SDK maintains its own safe-area CSS variables. Most native
      // launches provide only a message transport, without the SDK.
      if (app) {
        const syncFullscreen = () => setMobileFullscreen(!!app.isFullscreen);
        app.onEvent?.("fullscreenChanged", syncFullscreen);
        app.onEvent?.("fullscreenFailed", syncFullscreen);
      } else this.listenForInsets(setMobileFullscreen);
    }

    const send = (event: string, action?: () => void, data?: object) => {
      try {
        if (action) action.call(app);
        else this.postEvent(event, data);
      } catch {
        // A host may reject individual capabilities even on a recent client.
        if (event === "web_app_request_fullscreen") setMobileFullscreen(false);
      }
    };
    if (fullscreen) {
      const color = { color: CLUB_BACKGROUND };
      send(
        "web_app_set_header_color",
        app?.setHeaderColor?.bind(app, CLUB_BACKGROUND),
        color,
      );
      send(
        "web_app_set_background_color",
        app?.setBackgroundColor?.bind(app, CLUB_BACKGROUND),
        color,
      );
    }
    // Fullscreen and swipe-to-minimize are independent Telegram settings.
    // Keep ordinary scrolling and bracket gestures inside the Mini App across
    // route changes. The native header still provides close and minimize.
    if (this.supports(7, 7) && app?.isVerticalSwipesEnabled !== false) {
      send("web_app_setup_swipe_behavior", app?.disableVerticalSwipes, {
        allow_vertical_swipe: false,
      });
    }
    send("web_app_ready", app?.ready);
    if (!app?.isExpanded && !app?.isFullscreen)
      send("web_app_expand", app?.expand);
    if (fullscreen && !app?.isFullscreen) {
      send("web_app_request_fullscreen", app?.requestFullscreen);
    }
    if (fullscreen && !app) {
      send("web_app_request_safe_area");
      send("web_app_request_content_safe_area");
    }
  }

  private listenForInsets(setFullscreen: (active: boolean) => void): void {
    const receiveEvent = (type: string, data: unknown) => {
      if (!data || typeof data !== "object") return;
      if (
        type === "fullscreen_changed" &&
        "is_fullscreen" in data &&
        typeof data.is_fullscreen === "boolean"
      ) {
        setFullscreen(data.is_fullscreen);
        return;
      }
      if (type === "fullscreen_failed" && "error" in data) {
        setFullscreen(data.error === "ALREADY_FULLSCREEN");
        return;
      }
      if (type !== "safe_area_changed" && type !== "content_safe_area_changed")
        return;
      const prefix =
        type === "safe_area_changed"
          ? "--tg-safe-area-inset-"
          : "--tg-content-safe-area-inset-";
      for (const edge of ["top", "right", "bottom", "left"]) {
        const value = (data as Record<string, unknown>)[edge];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          document.documentElement.style.setProperty(
            prefix + edge,
            `${value}px`,
          );
        }
      }
    };
    if (window.parent !== window) {
      window.addEventListener("message", (event) => {
        if (
          event.origin !== TELEGRAM_WEB_ORIGIN ||
          event.source !== window.parent
        )
          return;
        try {
          const message = JSON.parse(event.data);
          receiveEvent(message.eventType, message.eventData);
        } catch {
          // Ignore unrelated frame messages.
        }
      });
      return;
    }

    const listen = (bridge: TelegramEventReceiver) => {
      const previous = bridge.receiveEvent;
      bridge.receiveEvent = (type, data) => {
        receiveEvent(type, data);
        previous.call(bridge, type, data);
      };
    };
    window.Telegram ??= {};
    const telegram = window.Telegram;
    if (telegram.WebView) listen(telegram.WebView);
    else telegram.WebView = { receiveEvent };
    if (window.TelegramGameProxy) listen(window.TelegramGameProxy);
    else window.TelegramGameProxy = { receiveEvent };
  }

  requestOAuth(url?: string) {
    this.postEvent("oauth_request", url ? { url } : {});
  }

  openInBrowser(url: URL): boolean {
    if (!this.isInTelegramMiniApp() || url.origin !== window.location.origin)
      return false;
    const app = window.Telegram?.WebApp;
    try {
      if (app?.openLink) app.openLink(url.href);
      else if (this.supports(6, 1))
        this.postEvent("web_app_open_link", { url: url.href });
      else return false;
      return true;
    } catch {
      // Let the ordinary link handle clients without the open-link capability.
      return false;
    }
  }

  // iOS can deliver replies through TelegramGameProxy, Android through
  // Telegram.WebView. Subscribe only for this approval and preserve the
  // existing SDK and layout handlers on both transports.
  onOAuthEvent(receive: TelegramEventReceiver["receiveEvent"]) {
    if (window.parent !== window) {
      const listen = (event: MessageEvent) => {
        if (
          event.source !== window.parent ||
          event.origin !== TELEGRAM_WEB_ORIGIN
        )
          return;
        try {
          const message =
            typeof event.data === "string"
              ? JSON.parse(event.data)
              : event.data;
          if (message?.eventType?.startsWith("oauth_"))
            receive(message.eventType, message.eventData);
        } catch {
          // Ignore unrelated messages.
        }
      };
      window.addEventListener("message", listen);
      return () => window.removeEventListener("message", listen);
    }
    window.Telegram ??= {};
    const telegram = window.Telegram;
    const web = telegram.WebView;
    const game = window.TelegramGameProxy;
    const wrap = (previous?: TelegramEventReceiver): TelegramEventReceiver => ({
      receiveEvent(type, data) {
        if (type.startsWith("oauth_")) receive(type, data);
        else previous?.receiveEvent(type, data);
      },
    });
    const webReceiver = wrap(web);
    const gameReceiver = wrap(game);
    telegram.WebView = webReceiver;
    window.TelegramGameProxy = gameReceiver;
    return () => {
      if (telegram.WebView === webReceiver) telegram.WebView = web;
      if (window.TelegramGameProxy === gameReceiver)
        window.TelegramGameProxy = game;
    };
  }

  private postEvent(eventType: string, eventData: object | string = ""): void {
    const proxy = window.TelegramWebviewProxy;
    if (typeof proxy?.postEvent === "function") {
      proxy.postEvent(eventType, JSON.stringify(eventData));
      return;
    }
    const payload = JSON.stringify({ eventType, eventData });
    const external = window.external as External & {
      notify?: (message: string) => void;
    };
    if (typeof external?.notify === "function") external.notify(payload);
    else if (window.parent !== window)
      window.parent.postMessage(payload, TELEGRAM_WEB_ORIGIN);
  }
}

export const telegramMiniAppService = new TelegramMiniAppService();
