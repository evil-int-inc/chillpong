import { setLanguage, useI18n } from "@/i18n";
import { browserSignInService } from "@/services/browser-sign-in.service";
import { telegramLoginService } from "@/services/telegram-login.service";
import { telegramSessionService } from "@/services/telegram-session.service";
import type { DelegationIdentity } from "@icp-sdk/core/identity";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

export function BrowserSignInPage() {
  const [locationHash, setLocationHash] = useState(window.location.hash);
  useEffect(() => {
    const update = () => setLocationHash(window.location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return <BrowserApproval key={locationHash} />;
}

function BrowserApproval() {
  const { t, language } = useI18n();
  const [request] = useState(() => browserSignInService.readRequest());
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const attempt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const prepared = useQuery({
    queryKey: ["approveDevice", request?.method],
    enabled: !!request,
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () =>
      request?.method === "telegram"
        ? { telegram: await telegramSessionService.prepare() }
        : {
            internetIdentity:
              await browserSignInService.prepareInternetIdentity(),
          },
  });
  useEffect(() => {
    if (
      request?.language === "en" ||
      request?.language === "ru" ||
      request?.language === "ka"
    )
      setLanguage(request.language);
  }, [request]);

  const signer = prepared.data?.internetIdentity;
  useEffect(
    () => () => {
      attempt.current++;
      window.clearTimeout(timer.current);
      telegramLoginService.forBrowser().close();
      void signer?.closeChannel().catch(() => undefined);
    },
    [signer],
  );

  function approve() {
    if (!request || !prepared.data || busy) return;
    setBusy(true);
    setError(false);
    const current = ++attempt.current;
    const failed = () => {
      if (attempt.current !== current) return;
      attempt.current++;
      window.clearTimeout(timer.current);
      telegramLoginService.forBrowser().close();
      void signer?.closeChannel().catch(() => undefined);
      setBusy(false);
      setError(true);
    };
    timer.current = window.setTimeout(failed, 120000);
    const finish = async (identity: DelegationIdentity) => {
      if (attempt.current !== current) return;
      const approval = await browserSignInService.approve(
        identity,
        request.key,
        request.method,
      );
      if (attempt.current !== current) return;
      window.clearTimeout(timer.current);
      setCode(approval);
      setBusy(false);
    };

    try {
      if (signer) {
        void browserSignInService
          .signInWithInternetIdentity(signer)
          .then(finish)
          .catch(failed);
        return;
      }
      const challenge = prepared.data.telegram;
      if (!challenge) return failed();
      if (Number(challenge.request.expiresAt / 1_000_000n) <= Date.now()) {
        void prepared.refetch();
        return failed();
      }
      telegramLoginService.forBrowser().auth(
        {
          client_id: Number(challenge.request.clientId),
          nonce: challenge.request.nonce,
          scope: ["profile"],
          lang: language,
        },
        (result) => {
          if (result.error || !result.id_token) {
            failed();
            return;
          }
          void telegramSessionService
            .complete(challenge, result.id_token)
            .then((session) => finish(session.identity))
            .catch(() => {
              void prepared.refetch();
              failed();
            });
        },
      );
    } catch {
      failed();
    }
  }

  return (
    <main className="club-page mx-auto max-w-lg space-y-5 px-5 py-12">
      <img src="/logo.jpg" alt="ChillPong" className="size-16 rounded-full" />
      <h1 className="font-display text-3xl font-bold">
        {t("Approve Mini App sign-in")}
      </h1>
      {!request ? (
        <p role="alert">
          {t("Start sign-in from the ChillPong Mini App in Telegram.")}
        </p>
      ) : code ? (
        <>
          <p>
            {t(
              "Enter this code only in your own ChillPong Mini App. It expires in five minutes.",
            )}
          </p>
          <output className="block select-all font-mono text-2xl tracking-widest">
            {code}
          </output>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() =>
              void navigator.clipboard?.writeText(code).catch(() => undefined)
            }
          >
            {t("Copy sign-in code")}
          </button>
        </>
      ) : (
        <>
          <p>
            {t(
              "Continue only if you started sign-in in your own ChillPong Mini App.",
            )}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={approve}
            disabled={busy || !prepared.data || prepared.isFetching}
          >
            {t(
              busy
                ? "Signing in"
                : request.method === "telegram"
                  ? "Continue with Telegram"
                  : "Continue with Internet Identity",
            )}
          </button>
          {prepared.isError && (
            <button
              type="button"
              className="btn btn-link"
              onClick={() => void prepared.refetch()}
            >
              {t("Try again")}
            </button>
          )}
          {(error || prepared.isError) && (
            <p role="alert" className="text-error">
              {t("Could not approve sign-in. Please try again.")}
            </p>
          )}
        </>
      )}
    </main>
  );
}
