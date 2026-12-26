import { useI18n } from "@/i18n";
import { telegramMiniAppService } from "@/services/telegram-mini-app.service";
import {
  type AppSession,
  telegramSessionService,
} from "@/services/telegram-session.service";
import { useInternetIdentity } from "@caffeineai/core-infrastructure";
import { KeyRound, Loader2, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function SignInDialog({
  onClose,
  onSignedIn,
}: {
  onClose: () => void;
  onSignedIn: (session: AppSession) => void;
}) {
  const ii = useInternetIdentity();
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<"idle" | "verifying">("idle");
  const [error, setError] = useState("");
  const [refreshLaunch, setRefreshLaunch] = useState(false);
  const [usedII, setUsedII] = useState(false);
  const miniApp = telegramMiniAppService.isInTelegramMiniApp();
  const busy = ii.isLoggingIn || phase !== "idle";
  const attempt = useRef(0);
  const timeout = useRef<number | undefined>(undefined);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      attempt.current++;
      window.clearTimeout(timeout.current);
      element?.close();
    };
  }, []);

  function close() {
    attempt.current++;
    window.clearTimeout(timeout.current);
    onClose();
  }

  async function startTelegram() {
    if (busy || !miniApp) return;
    setUsedII(false);
    setError("");
    setRefreshLaunch(false);
    const fields = telegramMiniAppService.signInFields();
    if (!fields) {
      setRefreshLaunch(true);
      return;
    }
    const current = ++attempt.current;
    function fail(message: string) {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      setPhase("idle");
      setError(message);
    }
    setPhase("verifying");
    timeout.current = window.setTimeout(
      () => fail("Telegram sign-in timed out. Please try again."),
      45000,
    );
    try {
      const result = await telegramSessionService.signInMiniApp(fields);
      if (attempt.current !== current) return;
      if (result.status === "signedIn") {
        attempt.current++;
        window.clearTimeout(timeout.current);
        onSignedIn(result.session);
      } else if (result.status === "reopen") {
        fail("");
        setRefreshLaunch(true);
      } else {
        fail("Telegram sign-in is unavailable.");
      }
    } catch {
      fail("Telegram sign-in failed or was cancelled. Please try again.");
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
          {miniApp && (
            <button
              type="button"
              className="btn btn-outline h-auto min-h-12 py-3"
              disabled={busy}
              onClick={() => {
                if (!refreshLaunch) {
                  void startTelegram();
                } else if (!telegramMiniAppService.reopenFromTelegram()) {
                  setError(
                    "Close and reopen ChillPong from the Telegram bot, then try signing in.",
                  );
                }
              }}
            >
              {phase !== "idle" ? (
                <Loader2
                  className="size-5 shrink-0 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Send className="size-5 shrink-0" aria-hidden="true" />
              )}
              {t(
                refreshLaunch
                  ? "Open a fresh Telegram session"
                  : "Continue with Telegram",
              )}
            </button>
          )}
          {!miniApp && (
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
          )}
        </div>
        {error ? (
          <p role="alert" className="mt-4 text-sm text-error">
            {t(error)}
          </p>
        ) : null}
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
