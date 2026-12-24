import { telegramLoginService } from "@/services/telegram-login.service";
import { telegramSessionService } from "@/services/telegram-session.service";
import { queryOptions } from "@tanstack/react-query";

// Leave enough time for approval and verification before the server expires
// a prepared challenge. A used challenge is removed immediately.
const approvalWindowMs = 120_000;

type Preparation = Awaited<ReturnType<typeof prepareTelegram>>;

export function usableTelegramPreparation(preparation?: Preparation) {
  return preparation && remainingTime(preparation) > Date.now()
    ? preparation
    : undefined;
}

function remainingTime([prepared]: Preparation) {
  return Number(prepared.request.expiresAt / 1_000_000n) - approvalWindowMs;
}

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
          25_000,
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

export const telegramSignInQuery = queryOptions({
  queryKey: ["telegramSignIn"],
  queryFn: prepareTelegram,
  networkMode: "always",
  retry: false,
  gcTime: 300_000,
  staleTime: ({ state }) =>
    state.data
      ? Math.max(0, remainingTime(state.data) - state.dataUpdatedAt)
      : 0,
});
