import { createActor } from "@/backend";
import { telegramSignInQuery } from "@/components/auth/telegram-sign-in-query";
import { SessionContext, useActor } from "@/hooks/useSession";
import { authService } from "@/services/auth";
import { telegramMiniAppService } from "@/services/telegram-mini-app.service";
import { useInternetIdentity } from "@caffeineai/core-infrastructure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef } from "react";

/**
 * Authentication + caller profile/role hook.
 *
 * Exposes the canonical member ID, profile and role for both methods.
 * Only Internet Identity runs the idempotent owner bootstrap.
 */
export function useAuth() {
  const ii = useInternetIdentity();
  const state = useContext(SessionContext);
  const session = state?.session;
  const isTelegram = !!session && session.method !== "internetIdentity";
  const identity = session?.identity ?? ii.identity;
  const isAuthenticated = !!session || ii.isAuthenticated;

  const { actor, isFetching } = useActor(createActor);
  const queryClient = useQueryClient();

  const principal =
    session?.memberId ??
    session?.profile?.id.toString() ??
    identity?.getPrincipal().toString() ??
    null;

  const profileQuery = useQuery({
    queryKey: ["profile", principal],
    queryFn: async () => {
      if (!actor) return null;
      return authService.getCallerProfile(actor);
    },
    enabled: !!actor && !isFetching && isAuthenticated,
  });

  const roleQuery = useQuery({
    queryKey: ["myRole", principal],
    queryFn: async () => {
      if (!actor) return null;
      return authService.getMyRole(actor);
    },
    enabled: !!actor && !isFetching && isAuthenticated,
  });

  const bootstrappedRef = useRef(false);

  // Telegram sign-in always creates a profile. If a subsequent successful
  // read loses that profile, the link was revoked on another device.
  const logout = state?.logout ?? ii.clear;
  useEffect(() => {
    if (isTelegram && profileQuery.data === null) logout();
  }, [isTelegram, profileQuery.data, logout]);

  useEffect(() => {
    if (isTelegram || !actor || isFetching || !isAuthenticated) {
      bootstrappedRef.current = false;
      return;
    }
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;

    let cancelled = false;
    void authService
      .bootstrapOwner(actor)
      .then(() => {
        if (cancelled) return;
        void queryClient.invalidateQueries({ queryKey: ["myRole"] });
      })
      .catch(() => {
        // Non-owners and transient failures are expected; role stays null.
      });

    return () => {
      cancelled = true;
    };
  }, [actor, isFetching, isAuthenticated, queryClient, isTelegram]);

  return {
    identity,
    principal,
    login: state?.login ?? ii.login,
    prepareSignIn:
      !isAuthenticated && !ii.isInitializing && !state?.restoring
        ? () => {
            if (!telegramMiniAppService.isInTelegramMiniApp()) {
              void queryClient.prefetchQuery(telegramSignInQuery);
            }
          }
        : undefined,
    logout,
    isTelegram,
    isAuthenticated,
    isInitializing: ii.isInitializing || !!state?.restoring,
    isLoggingIn: ii.isLoggingIn,
    profile: isAuthenticated ? (profileQuery.data ?? null) : null,
    profileLoading: profileQuery.isLoading,
    role: isAuthenticated ? (roleQuery.data ?? null) : null,
    isAdmin: isAuthenticated && !isFetching && roleQuery.data === "admin",
    roleLoading: roleQuery.isLoading,
  };
}
