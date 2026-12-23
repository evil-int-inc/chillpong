import { SessionContext } from "@/hooks/useSession";
import {
  type TelegramSession,
  telegramSessionService,
} from "@/services/telegram-session.service";
import { useInternetIdentity } from "@caffeineai/core-infrastructure";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { SignInDialog } from "./SignInDialog";

function SessionQueries({
  session,
  children,
}: {
  session: TelegramSession | null;
  children: ReactNode;
}) {
  const [client] = useState(() => {
    const cache = new QueryClient();
    if (session) {
      cache.setQueryData(
        ["profile", session.profile.id.toText()],
        session.profile,
      );
    }
    return cache;
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function SignInProvider({ children }: { children: ReactNode }) {
  const ii = useInternetIdentity();
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState<TelegramSession | null>(null);
  const [restoring, setRestoring] = useState(true);
  const login = useCallback(() => setOpen(true), []);
  const logout = useCallback(() => {
    if (session) {
      setSession(null);
      void telegramSessionService.clear();
    } else {
      ii.clear();
    }
  }, [session, ii.clear]);

  useEffect(() => {
    if (ii.isInitializing) return;
    if (ii.isAuthenticated) {
      setOpen(false);
      setSession(null);
      setRestoring(false);
      void telegramSessionService.clear();
      return;
    }
    if (!restoring) return;
    let active = true;
    const finish = (saved: TelegramSession | null) => {
      if (!active) return;
      active = false;
      window.clearTimeout(timer);
      setSession(saved);
      setRestoring(false);
    };
    const timer = window.setTimeout(() => finish(null), 12000);
    void telegramSessionService.restore().then(finish, () => finish(null));
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [ii.isInitializing, ii.isAuthenticated, restoring]);

  useEffect(() => {
    if (!session) return;
    const timer = window.setTimeout(logout, session.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [session, logout]);

  // Never reuse an authenticated query or mutation when the signer changes.
  const signer = (session?.identity ?? ii.identity)?.getPrincipal().toText();

  return (
    <SessionContext.Provider value={{ login, logout, session, restoring }}>
      <SessionQueries key={signer ?? "anonymous"} session={session}>
        {children}
        {open && !ii.isAuthenticated && !session && !restoring && (
          <SignInDialog
            onClose={() => setOpen(false)}
            onSignedIn={(active) => {
              void active.persist?.();
              setSession(active);
              setOpen(false);
            }}
          />
        )}
      </SessionQueries>
    </SessionContext.Provider>
  );
}
