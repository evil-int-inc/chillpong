import { useI18n } from "@/i18n";
import { telegramLoginService } from "@/services/telegram-login.service";
import { telegramSessionService } from "@/services/telegram-session.service";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

export function LegacyTelegramRecoveryPage() {
  const { t, language } = useI18n();
  const [status, setStatus] = useState<"ready" | "busy" | "done" | "failed">(
    "ready",
  );
  const attempt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const challenge = useQuery({
    queryKey: ["legacyTelegramRecovery"],
    queryFn: () => telegramSessionService.prepare(),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  useEffect(
    () => () => {
      attempt.current++;
      window.clearTimeout(timer.current);
      telegramLoginService.forBrowser().close();
    },
    [],
  );

  function verify() {
    const prepared = challenge.data;
    if (!prepared || status === "busy" || challenge.isFetching) return;
    if (Number(prepared.request.expiresAt / 1_000_000n) <= Date.now()) {
      void challenge.refetch();
      return;
    }
    const current = ++attempt.current;
    const fail = () => {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timer.current);
      telegramLoginService.forBrowser().close();
      void challenge.refetch();
      setStatus("failed");
    };
    timer.current = window.setTimeout(fail, 120_000);
    setStatus("busy");
    try {
      telegramLoginService.forBrowser().auth(
        {
          client_id: Number(prepared.request.clientId),
          nonce: prepared.request.nonce,
          scope: ["profile"],
          lang: language,
        },
        (result) => {
          if (attempt.current !== current) return;
          if (result.error || !result.id_token) return fail();
          // Verify the legacy identity and update the numeric ID association.
          // The recovery page does not persist a browser login.
          void telegramSessionService
            .recoverLegacyAccount(prepared, result.id_token)
            .then(() => {
              if (attempt.current !== current) return;
              window.clearTimeout(timer.current);
              setStatus("done");
            }, fail);
        },
      );
    } catch {
      fail();
    }
  }

  return (
    <main className="club-page mx-auto max-w-lg space-y-5 px-5 py-12">
      <img src="/logo.jpg" alt="ChillPong" className="size-16 rounded-full" />
      <h1 className="font-display text-3xl font-bold">
        {t("Recover an older Telegram account")}
      </h1>
      {status === "done" ? (
        <>
          <output className="block">
            {t(
              "Reopen ChillPong in Telegram and sign in to use your recovered account.",
            )}
          </output>
          <a
            className="btn btn-primary"
            href="https://t.me/chill_pong_bot?startapp"
          >
            {t("Open in Telegram")}
          </a>
        </>
      ) : (
        <>
          <p>
            {t(
              "Verify with the same Telegram account you used for your older ChillPong profile.",
            )}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={verify}
            disabled={
              !challenge.data || challenge.isFetching || status === "busy"
            }
          >
            {t(
              status === "busy"
                ? "Verifying Telegram account"
                : "Verify Telegram account",
            )}
          </button>
          {challenge.isError && (
            <button
              type="button"
              className="btn btn-link"
              onClick={() => void challenge.refetch()}
            >
              {t("Try again")}
            </button>
          )}
          {(status === "failed" || challenge.isError) && (
            <p role="alert" className="text-error">
              {t("Could not recover your Telegram account. Try again.")}
            </p>
          )}
        </>
      )}
    </main>
  );
}
