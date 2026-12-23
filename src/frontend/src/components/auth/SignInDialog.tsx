import { useI18n } from "@/i18n";
import { telegramLoginService } from "@/services/telegram-login.service";
import { telegramMiniAppService } from "@/services/telegram-mini-app.service";
import {
  type TelegramSession,
  telegramSessionService,
} from "@/services/telegram-session.service";
import { useInternetIdentity } from "@caffeineai/core-infrastructure";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, Loader2, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

async function prepareTelegram() {
  let timer: number | undefined;
  try {
    return await Promise.race([
      Promise.all([
        telegramSessionService.prepare(),
        telegramLoginService.load(),
      ]),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new Error("Telegram sign-in timed out")),
          25000,
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

export function SignInDialog({
  onClose,
  onSignedIn,
}: {
  onClose: () => void;
  onSignedIn: (session: TelegramSession) => void;
}) {
  const ii = useInternetIdentity();
  const { t, language } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<"idle" | "waiting" | "verifying">("idle");
  const [error, setError] = useState("");
  const [usedII, setUsedII] = useState(false);
  const busy = ii.isLoggingIn || phase !== "idle";
  const attempt = useRef(0);
  const timeout = useRef<number | undefined>(undefined);

  // Prepare before the click to preserve user activation on mobile Safari.
  const challenge = useQuery({
    queryKey: ["telegramSignIn"],
    queryFn: prepareTelegram,
    networkMode: "always",
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: busy ? false : 240_000,
  });

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      attempt.current++;
      window.clearTimeout(timeout.current);
      element?.close();
    };
  }, []);

  const sdk = challenge.data?.[1];
  useEffect(() => () => sdk?.close(), [sdk]);

  function close() {
    attempt.current++;
    window.clearTimeout(timeout.current);
    onClose();
  }

  async function startTelegram() {
    if (busy || !challenge.data || challenge.isFetching) return;
    setUsedII(false);
    setError("");
    const [prepared, login] = challenge.data;
    const { request } = prepared;
    const current = ++attempt.current;
    let submitted = false;
    function fail(
      message = "Telegram sign-in failed or was cancelled. Please try again.",
    ) {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      login.close();
      setPhase("idle");
      setError(message);
      void challenge.refetch();
    }
    function begin(stage: "waiting" | "verifying") {
      setPhase(stage);
      window.clearTimeout(timeout.current);
      timeout.current = window.setTimeout(
        () => fail("Telegram sign-in timed out. Please try again."),
        stage === "waiting" ? 60000 : 45000,
      );
    }
    function finish(session: TelegramSession) {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      onSignedIn(session);
    }
    if (Number(request.expiresAt / 1_000_000n) <= Date.now()) return fail();
    try {
      const fields = telegramMiniAppService.signInFields();
      if (fields) {
        begin("verifying");
        const session = await telegramSessionService.completeMiniApp(
          prepared,
          fields,
        );
        if (attempt.current !== current) return;
        if (session) return finish(session);
        // A legacy link needs one OpenID approval to bind the two IDs.
        // The backend keeps the challenge usable when launch data is declined.
      }
      begin("waiting");
      login.auth(
        {
          client_id: Number(request.clientId),
          nonce: request.nonce,
          scope: ["profile"],
          lang: language,
        },
        (result) => {
          if (attempt.current !== current || submitted) return;
          if (result.error === "oauth_unsupported")
            return fail(
              "This version of Telegram cannot approve sign-in here.",
            );
          if (result.error || !result.id_token) return fail();
          submitted = true;
          begin("verifying");
          void telegramSessionService
            .complete(prepared, result.id_token)
            .then(finish, () => fail());
        },
      );
    } catch {
      fail();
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
            disabled={
              busy ||
              !challenge.data ||
              challenge.isFetching ||
              challenge.isError
            }
            onClick={startTelegram}
          >
            {challenge.isFetching || phase !== "idle" ? (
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
        {challenge.isError && !busy ? (
          <div className="mt-4 text-sm">
            <p role="alert" className="text-error">
              {t("Telegram sign-in is unavailable.")}
            </p>
            <button
              type="button"
              className="btn btn-link px-0"
              onClick={() => void challenge.refetch()}
            >
              {t("Try again")}
            </button>
          </div>
        ) : error ? (
          <p role="alert" className="mt-4 text-sm text-error">
            {t(error)}
          </p>
        ) : null}
        {error && !busy && telegramMiniAppService.isInTelegramMiniApp() && (
          <div className="mt-3 text-sm">
            <p>
              {t(
                "Sign in with Telegram on the website once, then reopen the Mini App.",
              )}
            </p>
            <a
              href="/profile"
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (telegramMiniAppService.openProfileInBrowser())
                  event.preventDefault();
              }}
              className="btn btn-link px-0"
            >
              {t("Open ChillPong in browser")}
            </a>
          </div>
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
