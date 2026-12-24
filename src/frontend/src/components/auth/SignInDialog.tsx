import { useI18n } from "@/i18n";
import {
  type SignInMethod,
  browserSignInService,
} from "@/services/browser-sign-in.service";
import {
  type TelegramLoginOptions,
  type TelegramLoginResult,
  type TelegramLoginSdk,
  telegramLoginService,
} from "@/services/telegram-login.service";
import { telegramMiniAppService } from "@/services/telegram-mini-app.service";
import {
  type AppSession,
  telegramSessionService,
} from "@/services/telegram-session.service";
import { useInternetIdentity } from "@caffeineai/core-infrastructure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Loader2, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  telegramSignInQuery,
  usableTelegramPreparation,
} from "./telegram-sign-in-query";

export function SignInDialog({
  onClose,
  onSignedIn,
}: {
  onClose: () => void;
  onSignedIn: (session: AppSession) => void;
}) {
  const ii = useInternetIdentity();
  const { t, language } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<"idle" | "waiting" | "verifying">("idle");
  const [error, setError] = useState("");
  const [usedII, setUsedII] = useState(false);
  const client = useQueryClient();
  const miniApp = telegramMiniAppService.isInTelegramMiniApp();
  const [browserMethod, setBrowserMethod] = useState<SignInMethod | null>(null);
  const [code, setCode] = useState("");
  const busy = ii.isLoggingIn || phase !== "idle";
  const attempt = useRef(0);
  const timeout = useRef<number | undefined>(undefined);
  const cleanupTelegram = useRef<() => void>(undefined);
  const browserDevice = useQuery({
    queryKey: ["browserSignInDevice"],
    queryFn: () => browserSignInService.prepare(),
    enabled: miniApp,
    networkMode: "always",
    retry: false,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const approvalUrl =
    browserDevice.data && browserMethod
      ? browserSignInService.approvalUrl(
          browserDevice.data,
          browserMethod,
          language,
        )
      : null;

  useEffect(() => {
    if (!miniApp) void client.prefetchQuery(telegramSignInQuery);
    const element = dialog.current;
    element?.showModal();
    return () => {
      attempt.current++;
      window.clearTimeout(timeout.current);
      cleanupTelegram.current?.();
      element?.close();
    };
  }, [client, miniApp]);

  function close() {
    attempt.current++;
    window.clearTimeout(timeout.current);
    cleanupTelegram.current?.();
    onClose();
  }

  function showBrowser(method: SignInMethod) {
    setCode("");
    setError("");
    setBrowserMethod(method);
  }

  async function redeemCode() {
    if (
      !browserMethod ||
      !browserDevice.data ||
      !/^[a-f0-9]{12}$/.test(code) ||
      busy
    )
      return;
    const current = ++attempt.current;
    const fail = () => {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      setPhase("idle");
      setError(
        "Could not use this sign-in code. Check it or request a new one.",
      );
    };
    setError("");
    setPhase("verifying");
    timeout.current = window.setTimeout(fail, 45000);
    try {
      const session = await browserSignInService.redeem(
        browserDevice.data,
        code,
        browserMethod,
      );
      if (attempt.current !== current) return;
      if (!session) return fail();
      attempt.current++;
      window.clearTimeout(timeout.current);
      onSignedIn(session);
    } catch {
      fail();
    }
  }

  async function startTelegram() {
    if (busy) return;
    setUsedII(false);
    setError("");
    setBrowserMethod(null);
    const current = ++attempt.current;
    let popup: Window | undefined;
    let login: TelegramLoginSdk | undefined;
    let submitted = false;
    let preparation = usableTelegramPreparation(
      client.getQueryData(telegramSignInQuery.queryKey),
    );
    cleanupTelegram.current = () => {
      login?.close();
      popup?.close();
      cleanupTelegram.current = undefined;
    };
    function fail(
      message = "Telegram sign-in failed or was cancelled. Please try again.",
    ) {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      cleanupTelegram.current?.();
      setPhase("idle");
      setError(message);
    }
    function begin(stage: "waiting" | "verifying") {
      setPhase(stage);
      window.clearTimeout(timeout.current);
      timeout.current = window.setTimeout(
        () => fail("Telegram sign-in timed out. Please try again."),
        stage === "waiting" ? 60000 : 45000,
      );
    }
    function finish(session: AppSession) {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      onSignedIn(session);
    }
    try {
      if (miniApp) {
        const fields = telegramMiniAppService.signInFields();
        const reopen =
          "Close and reopen ChillPong from the Telegram bot, then try signing in.";
        if (!fields) return fail(reopen);
        begin("verifying");
        const result = await telegramSessionService.signInMiniApp(fields);
        if (attempt.current !== current) return;
        switch (result.status) {
          case "signedIn":
            return finish(result.session);
          case "reopen":
            return fail(reopen);
          case "needsConfirmation":
            fail();
            showBrowser("telegram");
            return;
          case "unavailable":
            return fail("Telegram sign-in is unavailable.");
        }
      }
      if (!preparation) {
        // Reserve the browser window on the click. Some browsers block
        // window.open if it runs after the canister round trip.
        try {
          popup = telegramLoginService.reserveBrowserPopup();
        } catch {
          return fail();
        }
        begin("verifying");
        preparation = usableTelegramPreparation(
          await client.fetchQuery(telegramSignInQuery),
        );
        if (attempt.current !== current) return;
        if (!preparation) return fail("Telegram sign-in is unavailable.");
      }
      const [prepared, sdk] = preparation;
      login = sdk;
      const { request } = prepared;
      client.removeQueries({
        queryKey: telegramSignInQuery.queryKey,
        exact: true,
      });
      begin("waiting");
      const options: TelegramLoginOptions = {
        client_id: Number(request.clientId),
        nonce: request.nonce,
        scope: ["profile"],
        lang: language,
      };
      const onResult = (result: TelegramLoginResult) => {
        if (attempt.current !== current || submitted) return;
        if (result.error || !result.id_token) return fail();
        submitted = true;
        begin("verifying");
        void telegramSessionService
          .complete(prepared, result.id_token)
          .then(finish, () => fail());
      };
      if (popup) login.auth(options, onResult, popup);
      else login.auth(options, onResult);
    } catch {
      fail(
        !preparation && !login ? "Telegram sign-in is unavailable." : undefined,
      );
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal club-modal"
      aria-labelledby="sign-in-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="modal-box max-w-md rounded-none border border-base-300 bg-base-200 p-6 sm:p-8">
        <header className="flex items-center justify-between gap-4 border-b border-base-300 pb-5">
          <div>
            <p className="section-kicker mb-2">CHILL PONG</p>
            <h2
              id="sign-in-title"
              className="font-display text-3xl font-bold uppercase"
            >
              {t("Sign in")}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("Close")}
            className="btn btn-ghost btn-square self-start"
            onClick={close}
          >
            <X aria-hidden="true" />
          </button>
        </header>
        <div className="mt-6 grid gap-3">
          <button
            type="button"
            className="btn btn-outline h-auto min-h-12 py-3"
            disabled={busy}
            onClick={startTelegram}
          >
            {phase !== "idle" && !browserMethod ? (
              <Loader2
                className="size-5 shrink-0 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <Send className="size-5 shrink-0" aria-hidden="true" />
            )}
            {t("Continue with Telegram")}
          </button>
          <button
            type="button"
            className="btn btn-primary h-auto min-h-12 py-3"
            disabled={busy}
            onClick={() => {
              if (miniApp) {
                showBrowser("internetIdentity");
                return;
              }
              setUsedII(true);
              setError("");
              ii.login();
            }}
          >
            <KeyRound className="size-5 shrink-0" aria-hidden="true" />
            {t("Continue with Internet Identity")}
          </button>
        </div>
        <p className="mt-5 text-sm leading-relaxed text-muted-foreground">
          {t(
            "Already linked Telegram? Both methods open the same account. Otherwise, Telegram creates a new account on first sign-in.",
          )}
        </p>
        {error ? (
          <p role="alert" className="mt-4 text-sm text-error">
            {t(error)}
          </p>
        ) : null}
        {browserMethod && (
          <section className="mt-4 grid gap-3 border-t border-base-300 pt-4">
            {browserMethod === "telegram" && (
              <p className="text-sm">
                {t(
                  "Confirm Telegram once to continue without a browser next time.",
                )}
              </p>
            )}
            <p className="text-sm">
              {t(
                "Approve sign-in in your browser, then return here and enter the code.",
              )}
            </p>
            {approvalUrl && (
              <a
                href={approvalUrl.href}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-outline"
                onClick={(event) => {
                  if (telegramMiniAppService.openInBrowser(approvalUrl))
                    event.preventDefault();
                }}
              >
                {t("Open ChillPong in browser")}
              </a>
            )}
            {browserDevice.isError && (
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => void browserDevice.refetch()}
              >
                {t("Try again")}
              </button>
            )}
            <form
              className="grid gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void redeemCode();
              }}
            >
              <label htmlFor="browser-sign-in-code">{t("Sign-in code")}</label>
              <input
                id="browser-sign-in-code"
                className="input w-full font-mono"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={code}
                onChange={(event) =>
                  setCode(
                    event.target.value
                      .toLowerCase()
                      .replace(/[^a-f0-9]/g, "")
                      .slice(0, 12),
                  )
                }
                disabled={busy}
              />
              <button
                className="btn btn-primary"
                type="submit"
                disabled={busy || code.length !== 12 || !browserDevice.data}
              >
                {t("Finish sign-in")}
              </button>
            </form>
          </section>
        )}
        {usedII && ii.isLoginError && (
          <p role="alert" className="mt-4 text-sm text-error">
            {t(
              "Internet Identity sign-in failed or was cancelled. Please try again.",
            )}
          </p>
        )}
        {busy && (
          <output className="mt-4 block text-sm">{t("Signing in")}</output>
        )}
      </div>
    </dialog>
  );
}
