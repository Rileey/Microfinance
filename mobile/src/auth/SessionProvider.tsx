/**
 * The session, as React sees it. Spec: M-2.25, M-4.14.
 *
 * One provider at the root. Screens ask whether there is a session and act;
 * they never hold a token, and signing out from anywhere updates everywhere
 * because the manager announces and this subscribes.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useState,
  type ReactNode,
} from "react";
import { sessionManager, type Session } from "./session";

export type SessionStatus = "loading" | "signedIn" | "signedOut";

interface SessionValue {
  readonly status: SessionStatus;
  readonly userId: string | null;
  readonly signIn: (session: Session) => Promise<void>;
  readonly signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsubscribe = sessionManager.subscribe(setSession);
    // The manager announces as part of loading, so `setSession` is reached
    // through the subscription rather than from inside this effect.
    void sessionManager.load().finally(() => { setLoading(false); });
    return unsubscribe;
  }, []);

  const signIn = useCallback(async (next: Session) => {
    await sessionManager.start(next);
  }, []);

  const signOut = useCallback(async () => {
    await sessionManager.end();
  }, []);

  const value = useMemo<SessionValue>(() => ({
    status: loading ? "loading" : session ? "signedIn" : "signedOut",
    userId: session?.userId ?? null,
    signIn,
    signOut,
  }), [loading, session, signIn, signOut]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside SessionProvider");
  return value;
}
