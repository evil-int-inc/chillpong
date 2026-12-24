import { createActor } from "@/backend";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { SignInProvider } from "@/components/auth/SignInProvider";
import { useAuth } from "@/hooks/useAuth";
import { useActor } from "@/hooks/useSession";
import { ProfilePage } from "@/pages/ProfilePage";
import { browserSignInService } from "@/services/browser-sign-in.service";
import { telegramMiniAppService } from "@/services/telegram-mini-app.service";
import { Principal } from "@icp-sdk/core/principal";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  ii: {
    isAuthenticated: false,
    isLoggingIn: false,
    isInitializing: false,
    login: vi.fn(),
    clear: vi.fn(),
  },
  sdk: { auth: vi.fn(), close: vi.fn(), reserveBrowserPopup: vi.fn() },
  service: {
    prepare: vi.fn(),
    complete: vi.fn(),
    signInMiniApp: vi.fn(),
    clear: vi.fn(),
    restore: vi.fn(),
  },
}));
vi.mock("@caffeineai/core-infrastructure", () => ({
  useInternetIdentity: () => state.ii,
  useActor: () => ({ actor: null, isFetching: false }),
}));
vi.mock("@/services/telegram-session.service", () => ({
  telegramSessionService: state.service,
}));
vi.mock("@/services/telegram-login.service", () => ({
  telegramLoginService: {
    load: async () => state.sdk,
    reserveBrowserPopup: state.sdk.reserveBrowserPopup,
  },
}));

const memberId = Principal.fromUint8Array(Uint8Array.of(33, 44, 2));
const alias = Principal.fromUint8Array(Uint8Array.of(55, 66, 2));
const profile = {
  id: memberId,
  username: "original_name",
  displayName: "Current member",
  role: "admin",
};
const actor = {
  getCallerProfile: vi.fn(async (): Promise<typeof profile | null> => profile),
  getMyRole: vi.fn(async () => "admin"),
  bootstrapOwner: vi.fn(async () => undefined),
};
function activeSession() {
  return {
    actor,
    profile,
    identity: { getPrincipal: () => alias },
    expiresAt: Date.now() + 60000,
  };
}
function TestApp() {
  const auth = useAuth();
  const { actor: backend } = useActor(createActor);
  if (auth.isInitializing) return null;
  return auth.isAuthenticated ? (
    <>
      {auth.isAdmin && Object.is(backend, actor) && <span>Admin access</span>}
      <button type="button" onClick={auth.logout}>
        Sign out
      </button>
      <ProfilePage />
    </>
  ) : (
    <button
      type="button"
      onClick={() => auth.login()}
      onFocus={auth.prepareSignIn}
      onPointerEnter={auth.prepareSignIn}
    >
      Sign in
    </button>
  );
}
async function openChooser() {
  const user = userEvent.setup();
  render(
    <SignInProvider>
      <TestApp />
    </SignInProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Sign in" }));
  return user;
}

async function chooseTelegram() {
  const user = await openChooser();
  const telegram = screen.getByRole("button", {
    name: "Continue with Telegram",
  });
  await waitFor(() => expect(telegram).toBeEnabled());
  await user.click(telegram);
  await waitFor(() =>
    expect(state.sdk.auth).toHaveBeenCalledWith(
      {
        client_id: 8851986381,
        nonce: "from-backend",
        scope: ["profile"],
        lang: "en",
      },
      expect.any(Function),
    ),
  );
  return { user, result: state.sdk.auth.mock.calls[0]![1] };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.sdk.reserveBrowserPopup.mockReset();
  state.service.restore.mockResolvedValue(null);
  state.service.prepare.mockResolvedValue({
    request: {
      nonce: "from-backend",
      clientId: "8851986381",
      expiresAt: BigInt(Date.now() + 300000) * 1000000n,
    },
  });
  state.service.complete.mockResolvedValue(activeSession());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sign-in chooser", () => {
  it("refreshes an old challenge on click without opening Telegram with the expired nonce", async () => {
    state.service.prepare.mockResolvedValueOnce({
      request: {
        nonce: "expired",
        clientId: "8851986381",
        expiresAt: BigInt(Date.now() - 1000) * 1000000n,
      },
    });
    const user = await openChooser();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    await waitFor(() =>
      expect(state.sdk.auth).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ nonce: "from-backend" }),
        expect.any(Function),
      ),
    );
    expect(state.service.prepare).toHaveBeenCalledTimes(2);
  });

  it("preloads sign-in on focus and reuses that challenge when the dialog opens", async () => {
    render(
      <SignInProvider>
        <TestApp />
      </SignInProvider>,
    );
    const signIn = await screen.findByRole("button", { name: "Sign in" });
    fireEvent.focus(signIn);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(state.service.prepare).toHaveBeenCalledOnce());
    await act(async () => {
      await state.service.prepare.mock.results[0]!.value;
    });
    fireEvent.click(signIn);
    const telegram = screen.getByRole("button", {
      name: "Continue with Telegram",
    });
    expect(telegram).toBeEnabled();
    expect(screen.queryByText("Signing in")).toBeNull();
    fireEvent.click(telegram);
    expect(state.sdk.auth).toHaveBeenCalledOnce();
    expect(state.sdk.reserveBrowserPopup).not.toHaveBeenCalled();
    expect(state.service.prepare).toHaveBeenCalledOnce();
  });

  it("keeps Telegram clickable while preloading and reserves a popup on an early click", async () => {
    const popup = { close: vi.fn() };
    state.sdk.reserveBrowserPopup.mockReturnValueOnce(popup);
    let finishPreparation!: () => void;
    const prepared = await state.service.prepare.getMockImplementation()!();
    state.service.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPreparation = () => resolve(prepared);
        }),
    );
    await openChooser();
    const telegram = screen.getByRole("button", {
      name: "Continue with Telegram",
    });
    expect(telegram).toBeEnabled();
    expect(telegram.querySelector(".animate-spin")).toBeNull();
    fireEvent.click(telegram);
    expect(state.sdk.reserveBrowserPopup).toHaveBeenCalledOnce();
    expect(state.sdk.auth).not.toHaveBeenCalled();
    await act(async () => finishPreparation());
    expect(state.service.prepare).toHaveBeenCalledOnce();
    expect(state.sdk.auth).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      popup,
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(popup.close).toHaveBeenCalledOnce();
  });

  it("uses a verified launch without opening the OAuth flow or waiting for storage", async () => {
    const fields: [string, string][] = [["signature", "signed"]];
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    vi.spyOn(telegramMiniAppService, "signInFields").mockReturnValue(fields);
    const persist = vi.fn(() => new Promise(() => {}));
    state.service.signInMiniApp.mockResolvedValueOnce({
      status: "signedIn",
      session: { ...activeSession(), persist },
    });
    const user = await openChooser();
    const button = screen.getByRole("button", {
      name: "Continue with Telegram",
    });
    await waitFor(() => expect(button).toBeEnabled());
    expect(state.service.signInMiniApp).not.toHaveBeenCalled();
    await user.click(button);
    expect(await screen.findByText("Admin access")).toBeInTheDocument();
    expect(state.service.signInMiniApp).toHaveBeenCalledExactlyOnceWith(fields);
    expect(state.service.prepare).not.toHaveBeenCalled();
    expect(state.sdk.auth).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
  });

  it("asks users with an expired or used launch to reopen Telegram without starting a browser flow", async () => {
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    vi.spyOn(telegramMiniAppService, "signInFields").mockReturnValue([
      ["signature", "signed"],
    ]);
    state.service.signInMiniApp.mockResolvedValueOnce({ status: "reopen" });
    const user = await openChooser();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Close and reopen ChillPong/,
    );
    expect(
      screen.queryByRole("link", { name: "Open ChillPong in browser" }),
    ).toBeNull();
    expect(state.sdk.auth).not.toHaveBeenCalled();
  });

  it("offers one-time confirmation when a legacy Telegram account might exist", async () => {
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    vi.spyOn(telegramMiniAppService, "signInFields").mockReturnValue([
      ["signature", "signed"],
    ]);
    state.service.signInMiniApp.mockResolvedValueOnce({
      status: "needsConfirmation",
    });
    const user = await openChooser();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    const link = (await screen.findByRole("link", {
      name: "Open ChillPong in browser",
    })) as HTMLAnchorElement;
    expect(new URL(link.href).pathname).toBe("/authorize-device");
    expect(state.sdk.auth).not.toHaveBeenCalled();
    expect(
      new URLSearchParams(new URL(link.href).hash.slice(1)).get("method"),
    ).toBe("telegram");
    expect(
      screen.getByRole("button", { name: "Continue with Internet Identity" }),
    ).toBeEnabled();
  });

  it("finishes Internet Identity browser approval inside the Mini App", async () => {
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    const redeem = vi
      .spyOn(browserSignInService, "redeem")
      .mockResolvedValueOnce({
        ...activeSession(),
        method: "internetIdentity",
        memberId: memberId.toText(),
        profile: null,
      } as never);
    const user = await openChooser();
    await user.click(
      screen.getByRole("button", { name: "Continue with Internet Identity" }),
    );
    const link = (await screen.findByRole("link", {
      name: "Open ChillPong in browser",
    })) as HTMLAnchorElement;
    expect(
      new URLSearchParams(new URL(link.href).hash.slice(1)).get("method"),
    ).toBe("internetIdentity");
    expect(state.ii.login).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Sign-in code"), "0123456789ab");
    await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect(await screen.findByText("Admin access")).toBeInTheDocument();
    expect(redeem).toHaveBeenCalledWith(
      expect.anything(),
      "0123456789ab",
      "internetIdentity",
    );
    expect(actor.bootstrapOwner).toHaveBeenCalled();
    expect(screen.queryByText("Signed in with Telegram")).toBeNull();
  });

  it.each(["approval", "verification"])(
    "unblocks sign-in after stalled %s and ignores late success",
    async (stage) => {
      const persist = vi.fn();
      let resolve!: () => void;
      state.service.complete.mockImplementation(
        () =>
          new Promise((done) => {
            resolve = () => done({ ...activeSession(), persist });
          }),
      );
      await openChooser();
      const button = screen.getByRole("button", {
        name: "Continue with Telegram",
      });
      await waitFor(() => expect(button).toBeEnabled());
      vi.useFakeTimers();
      fireEvent.click(button);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const result = state.sdk.auth.mock.calls[0]![1];
      if (stage === "verification") act(() => result({ id_token: "approved" }));
      expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
      await act(async () => vi.advanceTimersByTimeAsync(61000));
      expect(screen.getByRole("alert")).toHaveTextContent(/timed out/);
      expect(
        screen.getByRole("button", { name: "Continue with Internet Identity" }),
      ).toBeEnabled();
      await act(async () => {
        if (stage === "verification") resolve();
        else result({ id_token: "too-late" });
      });
      expect(persist).not.toHaveBeenCalled();
      expect(screen.queryByText("Admin access")).toBeNull();
    },
  );

  it("places Telegram before Internet Identity in the keyboard order", async () => {
    const user = await openChooser();
    const telegram = screen.getByRole("button", {
      name: "Continue with Telegram",
    });
    await waitFor(() => expect(telegram).toBeEnabled());
    screen.getByRole("button", { name: "Close" }).focus();
    await user.tab();
    expect(telegram).toHaveFocus();
    await user.tab();
    expect(
      screen.getByRole("button", { name: "Continue with Internet Identity" }),
    ).toHaveFocus();
  });

  it("waits for a method choice and keeps Internet Identity available if Telegram is down", async () => {
    state.service.prepare.mockRejectedValue(new Error("disabled"));
    const user = await openChooser();
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Telegram sign-in is unavailable.",
    );
    expect(state.ii.login).not.toHaveBeenCalled();
    expect(state.sdk.auth).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("button", { name: "Continue with Internet Identity" }),
    );
    expect(state.ii.login).toHaveBeenCalledOnce();
  });

  it("opens the same linked admin profile without a reload or a second bootstrap", async () => {
    const { user, result } = await chooseTelegram();
    expect(state.service.complete).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    await act(async () => {
      result({ id_token: "verified-by-canister" });
      result({ id_token: "duplicate-callback" });
    });
    expect(state.service.complete).toHaveBeenCalledOnce();
    expect(state.service.complete).toHaveBeenCalledWith(
      expect.anything(),
      "verified-by-canister",
    );
    expect(await screen.findByText("Admin access")).toBeInTheDocument();
    expect(await screen.findByText(memberId.toText())).toBeInTheDocument();
    expect(screen.queryByText(alias.toText())).toBeNull();
    expect(screen.getByDisplayValue("original_name")).toBeInTheDocument();
    expect(screen.getByText("Signed in with Telegram")).toBeInTheDocument();
    expect(screen.queryByText("Unlink Telegram")).toBeNull();
    expect(actor.bootstrapOwner).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(state.service.clear).toHaveBeenCalledOnce();
    expect(screen.queryByText("Admin access")).toBeNull();
    expect(state.ii.clear).not.toHaveBeenCalled();
  });

  it("ignores an approval arriving after the user closes the dialog", async () => {
    const { user, result } = await chooseTelegram();
    await user.click(screen.getByRole("button", { name: "Close" }));
    act(() => {
      result({ id_token: "late" });
    });
    expect(state.service.complete).not.toHaveBeenCalled();
    expect(state.sdk.close).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("clears the active session after a revoked link no longer resolves to a member", async () => {
    state.service.restore.mockResolvedValueOnce(activeSession());
    actor.getCallerProfile.mockResolvedValueOnce(null);
    render(
      <SignInProvider>
        <TestApp />
      </SignInProvider>,
    );
    await waitFor(() => expect(state.service.clear).toHaveBeenCalled());
    expect(
      await screen.findByRole("button", { name: "Sign in" }),
    ).toBeEnabled();
    expect(screen.queryByText("Admin access")).toBeNull();
  });

  it("requires a signed token and uses a fresh challenge on retry", async () => {
    const { user, result } = await chooseTelegram();
    act(() => {
      result({ user: { id: 1234 } });
    });
    expect(state.service.complete).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Telegram sign-in failed/,
    );
    expect(state.service.prepare).toHaveBeenCalledOnce();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    await waitFor(() => expect(state.sdk.auth).toHaveBeenCalledTimes(2));
    expect(state.service.prepare).toHaveBeenCalledTimes(2);
  });

  it("restores before opening a guarded page and expires the session", async () => {
    vi.useFakeTimers();
    state.service.restore.mockResolvedValueOnce(activeSession());
    await act(async () => {
      render(
        <SignInProvider>
          <RequireAuth>Private</RequireAuth>
        </SignInProvider>,
      );
    });
    expect(screen.getByText("Private")).toBeInTheDocument();
    expect(state.service.prepare).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(screen.queryByText("Private")).toBeNull();
    expect(state.service.clear).toHaveBeenCalledOnce();
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
