import { createActor } from "@/backend";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { SignInProvider } from "@/components/auth/SignInProvider";
import { useAuth } from "@/hooks/useAuth";
import { useActor } from "@/hooks/useSession";
import { ProfilePage } from "@/pages/ProfilePage";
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
  sdk: { auth: vi.fn(), close: vi.fn() },
  service: {
    prepare: vi.fn(),
    complete: vi.fn(),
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
  telegramLoginService: { load: async () => state.sdk },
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
  bootstrapOwner: vi.fn(),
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

async function chooseTelegram() {
  const user = await openChooser();
  const telegram = screen.getByRole("button", {
    name: "Continue with Telegram",
  });
  await waitFor(() => expect(telegram).toBeEnabled());
  await user.click(telegram);
  expect(state.sdk.auth).toHaveBeenCalledWith(
    {
      client_id: 8851986381,
      nonce: "from-backend",
      scope: ["profile"],
      lang: "en",
    },
    expect.any(Function),
  );
  return { user, result: state.sdk.auth.mock.calls[0]![1] };
}

beforeEach(() => {
  vi.clearAllMocks();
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
afterEach(() => vi.useRealTimers());

describe("sign-in chooser", () => {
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
    state.service.prepare.mockRejectedValueOnce(new Error("disabled"));
    const user = await openChooser();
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

  it("requires a signed token and prepares a fresh challenge on failure", async () => {
    const { result } = await chooseTelegram();
    act(() => {
      result({ user: { id: 1234 } });
    });
    expect(state.service.complete).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Telegram sign-in failed/,
    );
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
