import {
  createFileRoute,
  Outlet,
  useLocation,
  useNavigate,
  Link,
  redirect,
} from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { History, Home, LogOut, UserRound } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Brand } from "@/components/curo/Brand";
import { Particles } from "@/components/curo/Particles";
import { recordLogin } from "@/lib/curo/chat.functions";
import {
  extractAuthUrlError,
  formatAuthError,
  hasAuthCallbackParams,
  sanitizeRedirectPath,
} from "@/lib/curo/auth-utils";

export const Route = createFileRoute("/_authenticated")({
  beforeLoad: async ({ location }) => {
    // Only check client-side Supabase localStorage session in browser;
    // surface OAuth errors cleanly and allow valid OAuth / PKCE callback URLs through.
    if (typeof window === "undefined") return;

    const urlError = extractAuthUrlError(window.location.search, window.location.hash);
    if (urlError) {
      const target = sanitizeRedirectPath(location.href);
      throw redirect({
        to: "/",
        search: {
          ...(target !== "/home" ? { redirect: target } : {}),
          authError: formatAuthError(urlError),
        },
        replace: true,
      });
    }

    if (hasAuthCallbackParams(window.location.search, window.location.hash)) return;

    const { data } = await supabase.auth.getSession();
    if (!data.session) {
      const target = sanitizeRedirectPath(location.href);
      throw redirect({
        to: "/",
        search: target !== "/home" ? { redirect: target } : {},
        replace: true,
      });
    }
  },
  component: AuthLayout,
});

function AuthLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const logLogin = useServerFn(recordLogin);
  const [ready, setReady] = useState(false);
  const [isExchangingCallback, setIsExchangingCallback] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const mountedRef = useRef(true);
  const redirectedRef = useRef(false);
  const intendedPathRef = useRef(sanitizeRedirectPath(location.href));

  useEffect(() => {
    mountedRef.current = true;
    const isCallback = hasAuthCallbackParams(window.location.search, window.location.hash);
    const urlError = extractAuthUrlError(window.location.search, window.location.hash);

    const redirectToLogin = (authErrorMessage?: string) => {
      if (!mountedRef.current || redirectedRef.current) return;
      redirectedRef.current = true;
      const intended = intendedPathRef.current;
      navigate({
        to: "/",
        search: {
          ...(intended !== "/home" ? { redirect: intended } : {}),
          ...(authErrorMessage ? { authError: authErrorMessage } : {}),
        },
        replace: true,
      });
    };

    if (urlError) {
      redirectToLogin(formatAuthError(urlError));
      return () => {
        mountedRef.current = false;
      };
    }
    if (isCallback) {
      setIsExchangingCallback(true);
    }

    const markReady = (sessionEmail: string | null, accessToken?: string) => {
      if (!mountedRef.current) return;
      setEmail(sessionEmail);
      setIsExchangingCallback(false);
      setReady(true);

      if (accessToken) {
        try {
          const marker = accessToken.slice(-16);
          if (sessionStorage.getItem("curo:login-recorded") !== marker) {
            sessionStorage.setItem("curo:login-recorded", marker);
            logLogin({ data: { userAgent: navigator.userAgent } }).catch(() => {});
          }
        } catch {
          // ignore storage restrictions
        }
      }
    };

    supabase.auth.getSession().then(({ data }) => {
      if (!mountedRef.current) return;
      if (data.session) {
        markReady(data.session.user.email ?? null, data.session.access_token);
        return;
      }
      if (!isCallback) {
        redirectToLogin();
        return;
      }
      // Wait briefly for OAuth/PKCE code exchange if callback params are present
      window.setTimeout(async () => {
        if (!mountedRef.current) return;
        const { data: afterExchange } = await supabase.auth.getSession();
        if (!mountedRef.current) return;
        if (afterExchange.session) {
          markReady(afterExchange.session.user.email ?? null, afterExchange.session.access_token);
        } else {
          redirectToLogin();
        }
      }, 2500);
    });

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mountedRef.current) return;
      if (event === "PASSWORD_RECOVERY") {
        navigate({ to: "/reset-password", replace: true });
        return;
      }
      if (event === "INITIAL_SESSION") {
        return;
      }
      if (!session) {
        if (event === "SIGNED_OUT") {
          try {
            sessionStorage.removeItem("curo:login-recorded");
          } catch {
            // ignore
          }
        }
        redirectToLogin();
      } else {
        markReady(session.user.email ?? null, session.access_token);
      }
    });

    return () => {
      mountedRef.current = false;
      sub.subscription.unsubscribe();
    };
  }, [navigate, logLogin]);

  if (!ready) {
    // Avoid jarring "Warming up the robots..." flash on unauthenticated redirect.
    // Only show subtle status when actively completing an OAuth callback.
    return (
      <div className="min-h-screen relative flex items-center justify-center">
        <Particles count={12} />
        {isExchangingCallback && (
          <div className="glass-strong rounded-3xl px-7 py-5 text-sm text-white/80">
            Completing sign-in…
          </div>
        )}
      </div>
    );
  }

  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await supabase.auth.signOut();
      try {
        sessionStorage.removeItem("curo:login-recorded");
      } catch {
        // ignore
      }
      navigate({ to: "/", replace: true });
    } catch {
      toast.error("Could not sign out right now. Please try again.");
      setSigningOut(false);
    }
  };

  return (
    <div className="min-h-screen relative">
      <Particles count={18} />
      <header className="sticky top-0 z-30 backdrop-blur-xl bg-background/50 border-b border-white/10">
        <div className="mx-auto max-w-7xl px-4 sm:px-5 h-16 flex items-center justify-between gap-2">
          <Link
            to="/home"
            aria-label="CURO home"
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/70 rounded-xl"
          >
            <Brand size="sm" />
          </Link>
          <nav aria-label="Main navigation" className="flex items-center gap-1">
            <NavLink to="/home" icon={<Home className="size-4" />} label="Home" />
            <NavLink to="/history" icon={<History className="size-4" />} label="History" />
            <NavLink to="/profile" icon={<UserRound className="size-4" />} label="Profile" />
            <button
              type="button"
              onClick={signOut}
              disabled={signingOut}
              aria-label="Sign out"
              className="ml-1 sm:ml-2 inline-flex items-center gap-2 rounded-full px-3 py-2 text-sm text-white/85 hover:bg-white/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
              title={email ? `Sign out (${email})` : "Sign out"}
            >
              <LogOut className="size-4" />{" "}
              <span className="hidden sm:inline">{signingOut ? "Signing out…" : "Sign out"}</span>
            </button>
          </nav>
        </div>
      </header>
      <Outlet />
    </div>
  );
}

function NavLink({ to, icon, label }: { to: string; icon: React.ReactNode; label: string }) {
  return (
    <Link
      to={to}
      aria-label={label}
      className="inline-flex items-center gap-2 rounded-full px-3 py-2 text-sm text-white/80 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
      activeProps={{ className: "bg-white/15 text-white font-medium" }}
    >
      {icon} <span className="hidden sm:inline">{label}</span>
    </Link>
  );
}
