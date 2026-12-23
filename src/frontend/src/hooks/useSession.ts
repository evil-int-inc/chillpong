import type { createActor } from "@/backend";
import type { TelegramSession } from "@/services/telegram-session.service";
import { useActor as useInternetIdentityActor } from "@caffeineai/core-infrastructure";
import { createContext, useContext } from "react";

export const SessionContext = createContext<{
  session: TelegramSession | null;
  restoring: boolean;
  login: () => void;
  logout: () => void;
} | null>(null);

/** All reads and writes must use the same signer as the active profile. */
export function useActor(factory: typeof createActor) {
  const fallback = useInternetIdentityActor(factory);
  const state = useContext(SessionContext);
  return state?.session
    ? { actor: state.session.actor, isFetching: false }
    : fallback;
}
