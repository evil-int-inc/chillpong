import { createActor } from "@/backend";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { SignInProvider } from "@/components/auth/SignInProvider";
import { useAuth } from "@/hooks/useAuth";
import { useActor } from "@/hooks/useSession";
import { ProfilePage } from "@/pages/ProfilePage";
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
  service: {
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
    <button type="button" onClick={() => auth.login()}>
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

beforeEach(() => {
  vi.clearAllMocks();
  state.service.restore.mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sign-in chooser", () => {
  it("offers only Internet Identity in a browser", async () => {
    const user = await openChooser();
    expect(
      screen.queryByRole("button", { name: "Continue with Telegram" }),
    ).toBeNull();
    expect(screen.queryByLabelText("Sign-in code")).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Continue with Internet Identity" }),
    );
    expect(state.ii.login).toHaveBeenCalledOnce();
    expect(state.service.signInMiniApp).not.toHaveBeenCalled();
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
    expect(
      screen.queryByRole("button", { name: "Continue with Internet Identity" }),
    ).toBeNull();
    expect(state.service.signInMiniApp).not.toHaveBeenCalled();
    await user.click(button);
    expect(await screen.findByText("Admin access")).toBeInTheDocument();
    expect(state.service.signInMiniApp).toHaveBeenCalledExactlyOnceWith(fields);
    expect(persist).toHaveBeenCalledOnce();
    expect(actor.bootstrapOwner).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Sign-in code")).toBeNull();
    expect(screen.getByText("Signed in with Telegram")).toBeInTheDocument();
  });

  it("offers a fresh Telegram launch for expired data without starting a browser flow", async () => {
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    vi.spyOn(telegramMiniAppService, "signInFields").mockReturnValue([
      ["signature", "signed"],
    ]);
    state.service.signInMiniApp.mockResolvedValueOnce({ status: "reopen" });
    const reopen = vi
      .spyOn(telegramMiniAppService, "reopenFromTelegram")
      .mockReturnValue(true);
    const user = await openChooser();
    await user.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(
      await screen.findByRole("button", {
        name: "Open a fresh Telegram session",
      }),
    );
    expect(reopen).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("link", { name: "Open ChillPong in browser" }),
    ).toBeNull();
  });

  it("ignores a Telegram session arriving after the chooser closes or times out", async () => {
    vi.spyOn(telegramMiniAppService, "isInTelegramMiniApp").mockReturnValue(
      true,
    );
    vi.spyOn(telegramMiniAppService, "signInFields").mockReturnValue([
      ["signature", "signed"],
    ]);
    let resolve!: (session: unknown) => void;
    const persist = vi.fn();
    state.service.signInMiniApp.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await openChooser();
    vi.useFakeTimers();
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(screen.getByRole("alert")).toHaveTextContent(/timed out/);
    expect(
      screen.getByRole("button", { name: "Continue with Telegram" }),
    ).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(async () =>
      resolve({ status: "signedIn", session: { ...activeSession(), persist } }),
    );
    expect(persist).not.toHaveBeenCalled();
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
