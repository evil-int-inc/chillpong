export interface TelegramMiniAppApi {
  version?: string;
  platform?: string;
  isExpanded?: boolean;
  isFullscreen?: boolean;
  ready?(): void;
  expand?(): void;
  requestFullscreen?(): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  isVerticalSwipesEnabled: boolean;
  disableVerticalSwipes(): void;
  enableVerticalSwipes(): void;
}

export interface TelegramEventReceiver {
  receiveEvent(eventType: string, eventData: unknown): void;
}

declare global {
  interface Window {
    TelegramGameProxy?: TelegramEventReceiver;
  }
}

const SWIPE_EVENT = "web_app_setup_swipe_behavior";
const TELEGRAM_WEB_ORIGIN = "https://web.telegram.org";
const CLUB_BACKGROUND = "#101010";

interface MiniAppLaunch {
  version?: string;
  platform?: string;
}

/** Telegram owns the Mini App window, including its close and minimize controls. */
export class TelegramMiniAppService {
  private initialized = false;
  private locks = 0;
  private restore?: () => void;
  // The router can remove launch parameters when opening a shared bracket URL.
  private readonly launch = this.readLaunchParameters();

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
    if (fullscreen) {
      document.documentElement.dataset.telegramMiniApp = "";
      // The WebApp SDK maintains its own safe-area CSS variables. Most native
      // launches provide only a message transport, without the SDK.
      if (!app) this.listenForInsets();
    }

    const send = (event: string, action?: () => void, data?: object) => {
      try {
        if (action) action.call(app);
        else this.postEvent(event, data);
      } catch {
        // A host may reject individual capabilities even on a recent client.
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

  private listenForInsets(): void {
    const receiveEvent = (type: string, data: unknown) => {
      if (type !== "safe_area_changed" && type !== "content_safe_area_changed")
        return;
      if (!data || typeof data !== "object") return;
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

  protectBracketGestures(): () => void {
    if (!this.isInTelegramMiniApp()) return () => {};
    if (!this.locks) {
      const restore = this.disableVerticalSwipes();
      if (!restore) return () => {};
      this.restore = restore;
    }
    this.locks += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.locks -= 1;
      if (this.locks) return;
      const restore = this.restore;
      this.restore = undefined;
      try {
        restore?.();
      } catch {
        // A closing or older Telegram host must not interrupt app navigation.
      }
    };
  }

  private disableVerticalSwipes(): (() => void) | undefined {
    if (!this.supports(7, 7)) return;
    const app = window.Telegram?.WebApp;
    try {
      if (
        app &&
        app.platform !== "unknown" &&
        typeof app.disableVerticalSwipes === "function" &&
        typeof app.enableVerticalSwipes === "function"
      ) {
        if (!app.isVerticalSwipesEnabled) return () => {};
        app.disableVerticalSwipes();
        return () => app.enableVerticalSwipes();
      }

      const toggle = (enabled: boolean) =>
        this.postEvent(SWIPE_EVENT, { allow_vertical_swipe: enabled });
      toggle(false);
      return () => toggle(true);
    } catch {
      // Ordinary browsers and hosts without this API keep existing gestures.
    }
  }
}

export const telegramMiniAppService = new TelegramMiniAppService();
