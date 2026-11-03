import React, { createContext, useContext, useEffect, useRef, useCallback } from 'react';
import { useConvexAuth, useMutation, useQuery } from 'convex/react';
import { useAuthActions, useAuthToken } from '@convex-dev/auth/react';
import { api } from '../../convex/_generated/api';

const AuthContext = createContext(null);
const MERGE_KEY = 'arg_gym_merge_token';

// Identity model:
//  - Every visitor is signed in anonymously via Convex Auth on first load.
//  - "Sign in with Google" asks the server for a one-time merge token, then
//    runs the OAuth flow. After the redirect the token is claimed, moving the
//    anonymous stats onto the Google user.
export function AuthProvider({ children }) {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const { signIn, signOut } = useAuthActions();
  const token = useAuthToken();

  const user = useQuery(api.users.me, isAuthenticated ? {} : 'skip');
  const setNameMutation = useMutation(api.users.setName);
  const createMergeToken = useMutation(api.users.createMergeToken);
  const claimMerge = useMutation(api.users.claimMerge);

  // ── Ensure an anonymous session exists ───────────────────────────────────
  const signingIn = useRef(false);
  useEffect(() => {
    if (isLoading || isAuthenticated || signingIn.current) return;
    signingIn.current = true;
    signIn('anonymous')
      .catch((e) => console.error('[auth] anonymous sign-in failed', e))
      .finally(() => { signingIn.current = false; });
  }, [isLoading, isAuthenticated, signIn]);

  // ── Finish an anonymous → Google merge after the OAuth redirect ──────────
  useEffect(() => {
    if (!user || user.isAnonymous) return;
    let mergeToken = null;
    try { mergeToken = localStorage.getItem(MERGE_KEY); } catch (_) {}
    if (!mergeToken) return;
    try { localStorage.removeItem(MERGE_KEY); } catch (_) {}
    claimMerge({ token: mergeToken }).catch((e) => console.warn('[auth] merge failed', e));
  }, [user?._id, user?.isAnonymous]); // eslint-disable-line react-hooks/exhaustive-deps

  const signInWithGoogle = useCallback(async () => {
    try {
      if (user?.isAnonymous) {
        const t = await createMergeToken();
        if (t) { try { localStorage.setItem(MERGE_KEY, t); } catch (_) {} }
      }
      await signIn('google');
    } catch (e) {
      console.error('[auth] Google sign-in failed:', e);
    }
  }, [user, createMergeToken, signIn]);

  const handleSignOut = useCallback(async () => {
    try { await signOut(); } catch (e) { console.error('[auth] sign-out failed:', e); }
    // The effect above creates a fresh anonymous session.
  }, [signOut]);

  const updateName = useCallback(async (name) => {
    const n = (name || '').trim();
    if (!n) return;
    try { await setNameMutation({ name: n }); } catch (_) {}
  }, [setNameMutation]);

  const isGuest = !user || user.isAnonymous !== false;

  const value = {
    user: user ?? null,
    token,
    isGuest,
    isLoggedIn: !!user && !isGuest,
    loading: isLoading || (isAuthenticated && user === undefined),
    signInWithGoogle,
    signOut: handleSignOut,
    updateName,
    getUserId: () => user?._id || null,
    getPlayerId: () => user?._id || null,
    getPlayerName: () => user?.name || 'Anonymous',
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
