import { createActor } from "@/backend";
import { useI18n } from "@/i18n";
import { createActorWithConfig } from "@caffeineai/core-infrastructure";
import { useState } from "react";

export function TelegramPairingPage({
  fields,
}: { fields: [string, string][] }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<"ready" | "sending" | "sent" | "failed">(
    "ready",
  );

  async function share() {
    setStatus("sending");
    try {
      const actor = await createActorWithConfig(createActor);
      setStatus(
        (await actor.submitTelegramMiniAppLink(fields)) ? "sent" : "failed",
      );
    } catch {
      setStatus("failed");
    }
  }

  return (
    <main className="club-page mx-auto max-w-lg space-y-5 px-5 py-12">
      <img src="/logo.jpg" alt="ChillPong" className="size-16 rounded-full" />
      <h1 className="font-display text-3xl font-bold">
        {t("Link Telegram to ChillPong")}
      </h1>
      {status === "sent" ? (
        <>
          <output className="block">
            {t(
              "Return to your ChillPong profile in the browser and confirm the link.",
            )}
          </output>
          <a href="/tournaments" className="btn btn-outline">
            {t("Back to tournaments")}
          </a>
        </>
      ) : (
        <>
          <p>
            {t(
              "Share this Telegram account with the ChillPong profile that opened this link.",
            )}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={status === "sending"}
            onClick={() => void share()}
          >
            {t(status === "sending" ? "Linking" : "Share Telegram account")}
          </button>
          {status === "failed" && (
            <p role="alert" className="text-error">
              {t(
                "This Telegram link expired or could not be verified. Open Telegram again from your profile.",
              )}
            </p>
          )}
          <a href="/tournaments" className="btn btn-ghost">
            {t("Cancel")}
          </a>
        </>
      )}
    </main>
  );
}
