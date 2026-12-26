import { BracketGraph } from "@/components/tournaments/BracketGraph";
import {
  type TelegramMiniAppApi,
  TelegramMiniAppService,
} from "@/services/telegram-mini-app.service";
import type {
  TournamentMatchView,
  TournamentPlayerView,
} from "@/types/tournament-manager";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function miniApp(enabled = true, version = "8.0") {
  const app: TelegramMiniAppApi & { enableVerticalSwipes(): void } = {
    version,
    platform: "ios",
    isVerticalSwipesEnabled: enabled,
    disableVerticalSwipes: vi.fn(() => {
      app.isVerticalSwipesEnabled = false;
    }),
    enableVerticalSwipes: vi.fn(() => {
      app.isVerticalSwipesEnabled = true;
    }),
  };
  return app;
}
beforeEach(() => {
  window.Telegram = undefined;
  window.TelegramWebviewProxy = undefined;
  window.history.replaceState(null, "", "/tournaments/0");
});
afterEach(() => {
  cleanup();
  window.Telegram = undefined;
  window.TelegramWebviewProxy = undefined;
  window.TelegramGameProxy = undefined;
  const root = document.documentElement;
  delete root.dataset.telegramMiniApp;
  delete root.dataset.telegramFullscreen;
  sessionStorage.removeItem("chillpong.telegram.layout");
  for (const property of Array.from(root.style)) {
    if (property.startsWith("--tg-")) root.style.removeProperty(property);
  }
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Telegram Mini App launch", () => {
  it("requests fullscreen and disables swipe-to-minimize once for the entire Mini App", () => {
    const app = {
      ...miniApp(),
      ready: vi.fn(),
      expand: vi.fn(),
      requestFullscreen: vi.fn(),
      setHeaderColor: vi.fn(),
      setBackgroundColor: vi.fn(),
    };
    window.Telegram = { WebApp: app };
    const service = new TelegramMiniAppService();
    service.initialize();
    window.history.replaceState(null, "", "/profile");
    service.initialize();
    expect(app.ready).toHaveBeenCalledOnce();
    expect(app.expand).toHaveBeenCalledOnce();
    expect(app.requestFullscreen).toHaveBeenCalledOnce();
    expect(app.setHeaderColor).toHaveBeenCalledWith("#101010");
    expect(app.setBackgroundColor).toHaveBeenCalledWith("#101010");
    expect(app.disableVerticalSwipes).toHaveBeenCalledOnce();
    expect(app.enableVerticalSwipes).not.toHaveBeenCalled();
    expect(document.documentElement).toHaveAttribute("data-telegram-mini-app");
    expect(document.documentElement.dataset.telegramFullscreen).toBe("ios");
  });

  it("leaves an already fullscreen Mini App in place", () => {
    const app = {
      ...miniApp(),
      isFullscreen: true,
      ready: vi.fn(),
      expand: vi.fn(),
      requestFullscreen: vi.fn(),
    };
    window.Telegram = { WebApp: app };
    new TelegramMiniAppService().initialize();
    expect(app.ready).toHaveBeenCalledOnce();
    expect(app.expand).not.toHaveBeenCalled();
    expect(app.requestFullscreen).not.toHaveBeenCalled();
    expect(app.disableVerticalSwipes).toHaveBeenCalledOnce();
  });

  it.each(["7.10", "8.0"])(
    "keeps the expanded view when fullscreen is unsupported on %s",
    (version) => {
      const app = {
        ...miniApp(true, version),
        ready: vi.fn(),
        expand: vi.fn(),
        requestFullscreen: vi.fn(() => {
          throw new Error("UNSUPPORTED");
        }),
      };
      window.Telegram = { WebApp: app };
      expect(() => new TelegramMiniAppService().initialize()).not.toThrow();
      expect(app.ready).toHaveBeenCalledOnce();
      expect(app.expand).toHaveBeenCalledOnce();
      expect(app.disableVerticalSwipes).toHaveBeenCalledOnce();
      expect(app.requestFullscreen).toHaveBeenCalledTimes(
        version === "7.10" ? 0 : 1,
      );
      expect(
        document.documentElement.dataset.telegramFullscreen,
      ).toBeUndefined();
    },
  );

  it("keeps mobile bracket clearance until Telegram leaves or rejects fullscreen", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0?view=bracket#tgWebAppVersion=9.1&tgWebAppPlatform=ios",
    );
    window.TelegramWebviewProxy = { postEvent: vi.fn() };
    new TelegramMiniAppService().initialize();
    const root = document.documentElement;
    const bridge = window.TelegramGameProxy!;
    expect(root.dataset.telegramFullscreen).toBe("ios");
    bridge.receiveEvent("safe_area_changed", { top: 0 });
    bridge.receiveEvent("content_safe_area_changed", { top: 0 });
    bridge.receiveEvent("fullscreen_failed", { error: "ALREADY_FULLSCREEN" });
    expect(root.dataset.telegramFullscreen).toBe("ios");
    bridge.receiveEvent("fullscreen_changed", { is_fullscreen: false });
    expect(root.dataset.telegramFullscreen).toBeUndefined();
    bridge.receiveEvent("fullscreen_changed", { is_fullscreen: true });
    expect(root.dataset.telegramFullscreen).toBe("ios");
    bridge.receiveEvent("fullscreen_failed", { error: "UNSUPPORTED" });
    expect(root.dataset.telegramFullscreen).toBeUndefined();
  });

  it("restores layout on a native WebView reload without leaking it to ordinary tabs", () => {
    window.history.replaceState(
      null,
      "",
      "/#tgWebAppVersion=9.1&tgWebAppPlatform=android&tgWebAppData=private",
    );
    const proxy = { postEvent: vi.fn() };
    window.TelegramWebviewProxy = proxy;
    new TelegramMiniAppService().initialize();
    expect(
      JSON.parse(sessionStorage.getItem("chillpong.telegram.layout")!),
    ).toEqual({ version: "9.1", platform: "android" });
    window.history.replaceState(null, "", "/tournaments/0?view=bracket");
    window.Telegram = undefined;
    window.TelegramGameProxy = undefined;
    delete document.documentElement.dataset.telegramFullscreen;
    vi.stubGlobal("performance", {
      getEntriesByType: () => [{ type: "reload" }],
    });
    window.TelegramWebviewProxy = undefined;
    expect(new TelegramMiniAppService().isInTelegramMiniApp()).toBe(false);
    window.TelegramWebviewProxy = proxy;
    new TelegramMiniAppService().initialize();
    expect(document.documentElement.dataset.telegramFullscreen).toBe("android");
    vi.stubGlobal("performance", {
      getEntriesByType: () => [{ type: "navigate" }],
    });
    expect(new TelegramMiniAppService().isInTelegramMiniApp()).toBe(false);
  });

  it("uses the native bridge after the router strips the launch hash and follows rotated safe areas", () => {
    window.history.replaceState(
      null,
      "",
      "/#tgWebAppVersion=9.1&tgWebAppPlatform=ios",
    );
    const postEvent = vi.fn();
    window.TelegramWebviewProxy = { postEvent };
    const service = new TelegramMiniAppService();
    window.history.replaceState(null, "", "/tournaments");
    service.initialize();
    expect(postEvent.mock.calls.map(([type]) => type)).toEqual([
      "web_app_set_header_color",
      "web_app_set_background_color",
      "web_app_setup_swipe_behavior",
      "web_app_ready",
      "web_app_expand",
      "web_app_request_fullscreen",
      "web_app_request_safe_area",
      "web_app_request_content_safe_area",
    ]);
    expect(postEvent).toHaveBeenCalledWith(
      "web_app_setup_swipe_behavior",
      '{"allow_vertical_swipe":false}',
    );
    const bridge = window.Telegram?.WebView;
    const style = document.documentElement.style;
    bridge?.receiveEvent("safe_area_changed", { top: 47, bottom: 34 });
    bridge?.receiveEvent("content_safe_area_changed", { top: 44 });
    expect(style.getPropertyValue("--tg-safe-area-inset-top")).toBe("47px");
    expect(style.getPropertyValue("--tg-content-safe-area-inset-top")).toBe(
      "44px",
    );
    expect(style.getPropertyValue("--tg-safe-area-inset-bottom")).toBe("34px");
    bridge?.receiveEvent("safe_area_changed", { top: 0, left: 47, right: 47 });
    expect(style.getPropertyValue("--tg-safe-area-inset-top")).toBe("0px");
    expect(style.getPropertyValue("--tg-safe-area-inset-left")).toBe("47px");
    expect(style.getPropertyValue("--tg-safe-area-inset-right")).toBe("47px");
    bridge?.receiveEvent("content_safe_area_changed", {
      top: -1,
      left: "invalid",
    });
    expect(style.getPropertyValue("--tg-content-safe-area-inset-top")).toBe(
      "44px",
    );
    expect(style.getPropertyValue("--tg-content-safe-area-inset-left")).toBe(
      "",
    );
  });

  it("keeps signed fields in memory across hash removal without changing encoded user data", () => {
    const user = JSON.stringify({ id: 1234, first_name: "A+B & 100%" });
    const raw = new URLSearchParams({
      user,
      signature: "launch-proof",
      auth_date: "123",
      hash: "omit",
    }).toString();
    window.history.replaceState(
      null,
      "",
      `/#tgWebAppVersion=8.0&tgWebAppPlatform=ios&tgWebAppData=${encodeURIComponent(raw)}`,
    );
    const outside = new TelegramMiniAppService();
    expect(outside.signInFields()).toBeNull();
    window.TelegramWebviewProxy = { postEvent: vi.fn() };
    const service = new TelegramMiniAppService();
    window.history.replaceState(null, "", "/tournaments");
    expect(service.signInFields()).toEqual([
      ["user", user],
      ["signature", "launch-proof"],
      ["auth_date", "123"],
    ]);
    expect(sessionStorage.getItem("chillpong.telegram.layout")).not.toContain(
      "launch-proof",
    );
    expect(new TelegramMiniAppService().signInFields()).toBeNull();
    window.Telegram = {
      WebApp: { ...miniApp(), initData: "user=unsigned&auth_date=123" },
    };
    expect(service.signInFields()).toBeNull();
  });

  it("opens the browser fallback without forwarding the signed launch or a session", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/1#tgWebAppPlatform=ios&tgWebAppVersion=8.0&tgWebAppData=private",
    );
    window.TelegramWebviewProxy = { postEvent: vi.fn() };
    const service = new TelegramMiniAppService();
    expect(
      service.openInBrowser(new URL("/profile", window.location.origin)),
    ).toBe(true);
    expect(
      window.TelegramWebviewProxy.postEvent,
    ).toHaveBeenCalledExactlyOnceWith(
      "web_app_open_link",
      JSON.stringify({ url: new URL("/profile", window.location.origin).href }),
    );
  });

  it("requests a fresh launch through Telegram without passing the old launch data", () => {
    const openTelegramLink = vi.fn();
    window.Telegram = {
      WebApp: { ...miniApp(), openTelegramLink, initData: "private" },
    };
    const service = new TelegramMiniAppService();
    expect(service.reopenFromTelegram()).toBe(true);
    const url = new URL(openTelegramLink.mock.calls[0]?.[0]);
    expect(url.origin).toBe("https://t.me");
    expect(url.pathname).toBe("/chill_pong_bot");
    expect(url.searchParams.get("startapp")).toMatch(/^cp_signin_\d+$/);
    expect(url.href).not.toContain("private");
  });

  it.each(["ios", "android"])(
    "handles native %s approval and keeps receiving layout events",
    async (platform) => {
      const { TelegramLoginService } = await import(
        "@/services/telegram-login.service"
      );
      window.history.replaceState(
        null,
        "",
        `/profile#tgWebAppVersion=8.0&tgWebAppPlatform=${platform}`,
      );
      window.TelegramWebviewProxy = { postEvent: vi.fn() };
      new TelegramMiniAppService().initialize();
      const originalWeb = window.Telegram?.WebView;
      const originalGame = window.TelegramGameProxy;
      const link = "tg://resolve?domain=oauth&startapp=test";
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ url: link }))
        .mockResolvedValueOnce(Response.json({ result: "signed-token" }));
      vi.stubGlobal("fetch", fetch);
      const open = vi.spyOn(window, "open");
      const login = await new TelegramLoginService().load();
      const done = vi.fn();
      login.auth(
        { client_id: 12345, nonce: "n+1", scope: ["profile"], lang: "en" },
        done,
      );
      const receiver =
        platform === "ios"
          ? window.TelegramGameProxy
          : window.Telegram?.WebView;
      expect(window.TelegramWebviewProxy.postEvent).toHaveBeenCalledWith(
        "oauth_request",
        "{}",
      );
      receiver?.receiveEvent("oauth_supported", {});
      await vi.waitFor(() =>
        expect(window.TelegramWebviewProxy?.postEvent).toHaveBeenCalledWith(
          "oauth_request",
          JSON.stringify({ url: link }),
        ),
      );
      expect(new URL(fetch.mock.calls[0]![0]).searchParams.get("nonce")).toBe(
        "n+1",
      );
      receiver?.receiveEvent("content_safe_area_changed", {
        top: 42,
      });
      receiver?.receiveEvent("oauth_supported", {});
      const payload = {
        result_url: "https://oauth.telegram.org/?token=code%2B1",
      };
      receiver?.receiveEvent(
        "oauth_result_confirmed",
        platform === "ios" ? JSON.stringify(payload) : payload,
      );
      receiver?.receiveEvent("oauth_result_confirmed", payload);
      await vi.waitFor(() =>
        expect(done).toHaveBeenCalledExactlyOnceWith({
          id_token: "signed-token",
        }),
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("code")).toBe(
        "code+1",
      );
      expect(open).not.toHaveBeenCalled();
      expect(window.Telegram?.WebView).toBe(originalWeb);
      expect(window.TelegramGameProxy).toBe(originalGame);
      expect(
        document.documentElement.style.getPropertyValue(
          "--tg-content-safe-area-inset-top",
        ),
      ).toBe("42px");
    },
  );

  it("releases the Mini App bridge on cancellation, unsupported hosts and failed requests", async () => {
    const { TelegramLoginService } = await import(
      "@/services/telegram-login.service"
    );
    window.Telegram = { WebApp: miniApp() };
    window.TelegramWebviewProxy = { postEvent: vi.fn() };
    const login = await new TelegramLoginService().load();
    const options = {
      client_id: 123,
      nonce: "nonce",
      scope: ["profile"] as ["profile"],
      lang: "en",
    };
    const done = vi.fn();
    login.auth(options, done);
    window.TelegramGameProxy?.receiveEvent("oauth_result_failed", {});
    expect(done).toHaveBeenCalledExactlyOnceWith({ error: "cancelled" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    login.auth(options, done);
    window.TelegramGameProxy?.receiveEvent("oauth_supported", {});
    await vi.waitFor(() =>
      expect(done).toHaveBeenCalledWith({ error: "oauth_failed" }),
    );
    vi.useFakeTimers();
    try {
      login.auth(options, done);
      vi.advanceTimersByTime(2500);
      expect(done).toHaveBeenCalledWith({ error: "oauth_unsupported" });
      expect(window.TelegramGameProxy).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing for an ordinary Telegram browser tab with the login bridge", () => {
    const postEvent = vi.fn();
    window.TelegramWebviewProxy = { postEvent };
    window.Telegram = { Login: { auth: vi.fn(), close: vi.fn() } };
    new TelegramMiniAppService().initialize();
    expect(postEvent).not.toHaveBeenCalled();
    expect(window.Telegram.WebView).toBeUndefined();
    expect(document.documentElement).not.toHaveAttribute(
      "data-telegram-mini-app",
    );
  });
});

describe("Telegram Mini App swipe policy", () => {
  it("does nothing in an ordinary browser", () => {
    const send = vi.spyOn(window, "postMessage");
    const service = new TelegramMiniAppService();
    expect(service.isInTelegramMiniApp()).toBe(false);
    service.initialize();
    expect(send).not.toHaveBeenCalled();
    expect(window.Telegram).toBeUndefined();
  });

  it("does not treat a WebApp SDK loaded in an ordinary browser as an active Mini App", () => {
    const app = { ...miniApp(), platform: "unknown" };
    window.Telegram = { WebApp: app };
    const service = new TelegramMiniAppService();
    expect(service.isInTelegramMiniApp()).toBe(false);
    service.initialize();
    expect(app.disableVerticalSwipes).not.toHaveBeenCalled();
    expect(app.enableVerticalSwipes).not.toHaveBeenCalled();
  });

  it("does not treat Telegram login or its native browser bridge alone as a Mini App", () => {
    const postEvent = vi.fn();
    window.TelegramWebviewProxy = { postEvent };
    window.Telegram = { Login: { auth: vi.fn(), close: vi.fn() } };
    const service = new TelegramMiniAppService();
    expect(service.isInTelegramMiniApp()).toBe(false);
    service.initialize();
    expect(postEvent).not.toHaveBeenCalled();
  });

  it("ignores a generic browser notify hook without Telegram launch metadata", () => {
    const notify = vi.fn();
    vi.stubGlobal("external", { notify });
    const service = new TelegramMiniAppService();
    expect(service.isInTelegramMiniApp()).toBe(false);
    service.initialize();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["", "#tgWebAppVersion=8.0"])(
    "ignores an unrelated iframe with incomplete launch metadata: %s",
    (hash) => {
      window.history.replaceState(null, "", `/tournaments/0${hash}`);
      const postMessage = vi.fn();
      vi.stubGlobal("parent", { postMessage });
      const service = new TelegramMiniAppService();
      expect(service.isInTelegramMiniApp()).toBe(false);
      service.initialize();
      expect(postMessage).not.toHaveBeenCalled();
    },
  );

  it("ignores copied launch parameters in a top-level browser without a Telegram host", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0#tgWebAppVersion=8.0&tgWebAppPlatform=android",
    );
    const service = new TelegramMiniAppService();
    expect(service.isInTelegramMiniApp()).toBe(false);
    expect(window.Telegram).toBeUndefined();
  });

  it("disables swipe-to-minimize on the first supported version even without fullscreen", () => {
    const app = miniApp(true, "7.7");
    window.Telegram = { WebApp: app };
    new TelegramMiniAppService().initialize();
    expect(app.isVerticalSwipesEnabled).toBe(false);
    expect(app.disableVerticalSwipes).toHaveBeenCalledOnce();
  });

  it("preserves a swipe policy that was already disabled at launch", () => {
    const app = miniApp(false);
    window.Telegram = { WebApp: app };
    new TelegramMiniAppService().initialize();
    expect(app.disableVerticalSwipes).not.toHaveBeenCalled();
    expect(app.enableVerticalSwipes).not.toHaveBeenCalled();
    expect(app.isVerticalSwipesEnabled).toBe(false);
  });

  it("uses Telegram's native transport without replacing the existing login or event handlers", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0#tgWebAppVersion=7.10&tgWebAppPlatform=android",
    );
    const postEvent = vi.fn();
    window.TelegramWebviewProxy = { postEvent };
    const telegram = {
      Login: { auth: vi.fn(), close: vi.fn() },
      WebView: { receiveEvent: vi.fn() },
    };
    window.Telegram = telegram;
    const service = new TelegramMiniAppService();
    service.initialize();
    window.history.replaceState(null, "", "/players");
    service.initialize();
    expect(postEvent).toHaveBeenCalledWith(
      "web_app_setup_swipe_behavior",
      '{"allow_vertical_swipe":false}',
    );
    expect(window.Telegram).toBe(telegram);
    expect(telegram.Login.auth).not.toHaveBeenCalled();
    expect(telegram.Login.close).not.toHaveBeenCalled();
    expect(telegram.WebView.receiveEvent).not.toHaveBeenCalled();
    expect(
      postEvent.mock.calls.filter(
        ([type]) => type === "web_app_setup_swipe_behavior",
      ),
    ).toHaveLength(1);
  });

  it("supports the desktop notify transport", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0#tgWebAppVersion=8.0&tgWebAppPlatform=tdesktop",
    );
    const notify = vi.fn();
    vi.stubGlobal("external", { notify });
    new TelegramMiniAppService().initialize();
    expect(document.documentElement.dataset.telegramFullscreen).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(
      JSON.stringify({
        eventType: "web_app_setup_swipe_behavior",
        eventData: { allow_vertical_swipe: false },
      }),
    );
  });

  it("supports Telegram Web after SPA navigation removes the launch hash, with a fixed Telegram target origin", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0#tgWebAppVersion=8.0&tgWebAppPlatform=web",
    );
    const postMessage = vi.fn();
    vi.stubGlobal("parent", { postMessage });
    const service = new TelegramMiniAppService();
    window.history.replaceState(null, "", "/tournaments/0?view=bracket");
    service.initialize();
    expect(service.isInTelegramMiniApp()).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      '{"eventType":"web_app_setup_swipe_behavior","eventData":{"allow_vertical_swipe":false}}',
      "https://web.telegram.org",
    );
    expect(
      postMessage.mock.calls.every(
        ([, origin]) => origin === "https://web.telegram.org",
      ),
    ).toBe(true);
  });

  it.each(["7.6", "bad", "7.bad"])(
    "leaves unsupported Telegram client version %s alone",
    (version) => {
      const app = miniApp(true, version);
      const postEvent = vi.fn();
      window.Telegram = { WebApp: app };
      window.TelegramWebviewProxy = { postEvent };
      new TelegramMiniAppService().initialize();
      expect(app.disableVerticalSwipes).not.toHaveBeenCalled();
      expect(postEvent).not.toHaveBeenCalledWith(
        "web_app_setup_swipe_behavior",
        expect.anything(),
      );
    },
  );

  it("keeps launching even if the host rejects swipe setup", () => {
    window.history.replaceState(
      null,
      "",
      "/tournaments/0#tgWebAppVersion=8.0&tgWebAppPlatform=android",
    );
    const postEvent = vi.fn((event: string) => {
      if (event === "web_app_setup_swipe_behavior")
        throw new Error("Host not available");
    });
    window.TelegramWebviewProxy = { postEvent };
    expect(() => new TelegramMiniAppService().initialize()).not.toThrow();
    expect(postEvent).toHaveBeenCalledWith(
      "web_app_request_fullscreen",
      expect.anything(),
    );
  });
});

const match: TournamentMatchView = {
  id: 1n,
  bracket: "winners",
  round: 1,
  position: 1,
  playerAId: 1n,
  playerBId: 2n,
  sourceA: { kind: "player", id: 1n },
  sourceB: { kind: "player", id: 2n },
  status: "ready",
  manualOverride: false,
  prioritized: false,
};
const players: TournamentPlayerView[] = ["Nino", "Giorgi"].map(
  (name, index) => ({
    id: BigInt(index + 1),
    name,
    skill: 2,
    registrationNumber: BigInt(index + 1),
    registeredAt: 0n,
    status: "ready",
    losses: 0,
    manualOverride: false,
  }),
);
function pointer(
  target: HTMLElement,
  type: string,
  id: number,
  x: number,
  y: number,
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: "touch" },
    isPrimary: { value: id === 1 },
  });
  fireEvent(target, event);
  return event;
}

describe("Telegram full bracket interaction", () => {
  it("does not activate the service in a regular browser and keeps match controls working", () => {
    const notify = vi.fn();
    vi.stubGlobal("external", { notify });
    const onSelect = vi.fn();
    render(
      <BracketGraph
        matches={[match]}
        players={players}
        onSelect={onSelect}
        fullscreen
      />,
    );
    expect(notify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("match.card.1"));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(match);
  });
  it.each([false, true])(
    "keeps swipes disabled when a bracket mounts, rerenders and unmounts (fullscreen=%s)",
    (fullscreen) => {
      const app = miniApp();
      window.Telegram = { WebApp: app };
      new TelegramMiniAppService().initialize();
      const page = render(
        <StrictMode>
          <BracketGraph
            matches={[match]}
            players={players}
            onSelect={vi.fn()}
            fullscreen={fullscreen}
          />
        </StrictMode>,
      );
      expect(app.isVerticalSwipesEnabled).toBe(false);
      page.rerender(
        <StrictMode>
          <BracketGraph
            matches={[{ ...match }]}
            players={players}
            onSelect={vi.fn()}
            fullscreen={fullscreen}
          />
        </StrictMode>,
      );
      expect(app.isVerticalSwipesEnabled).toBe(false);
      page.unmount();
      expect(app.isVerticalSwipesEnabled).toBe(false);
      expect(app.disableVerticalSwipes).toHaveBeenCalledOnce();
      expect(app.enableVerticalSwipes).not.toHaveBeenCalled();
    },
  );

  it("preserves touch panning, pinch zoom, match taps and the search controls while host swipes are disabled", () => {
    const app = miniApp();
    window.Telegram = { WebApp: app };
    new TelegramMiniAppService().initialize();
    const onSelect = vi.fn();
    render(
      <BracketGraph
        matches={[match]}
        players={players}
        onSelect={onSelect}
        fullscreen
      />,
    );
    const viewport = screen.getByTestId("tournament.bracket");
    const card = screen.getByTestId("match.card.1");
    Object.defineProperties(viewport, {
      clientWidth: { value: 300 },
      clientHeight: { value: 200 },
    });
    viewport.scrollLeft = 100;
    viewport.scrollTop = 100;
    pointer(viewport, "pointerdown", 1, 100, 100);
    const move = pointer(viewport, "pointermove", 1, 80, 70);
    expect(move.defaultPrevented).toBe(true);
    expect(viewport.scrollLeft).toBe(120);
    expect(viewport.scrollTop).toBe(130);
    pointer(viewport, "pointerup", 1, 80, 70);
    pointer(card, "pointerdown", 1, 100, 100);
    pointer(card, "pointerup", 1, 100, 100);
    fireEvent.click(card, { detail: 1 });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(match);
    pointer(viewport, "pointerdown", 1, 100, 100);
    pointer(viewport, "pointerdown", 2, 200, 100);
    pointer(viewport, "pointermove", 2, 250, 100);
    expect(screen.getByLabelText("Bracket zoom")).toHaveTextContent("150%");
    pointer(viewport, "pointerup", 2, 250, 100);
    pointer(viewport, "pointerup", 1, 100, 100);
    expect(
      screen.getByRole("searchbox", { name: "Find a player in the bracket" }),
    ).toBeVisible();
    expect(app.isVerticalSwipesEnabled).toBe(false);
  });
});
