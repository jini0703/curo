import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { toast } from "sonner";
import { Eye, EyeOff, ArrowLeft, MailCheck } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { Brand } from "@/components/curo/Brand";
import { Particles } from "@/components/curo/Particles";
import { RobotAvatar } from "@/components/curo/RobotAvatar";
import { recordLogin } from "@/lib/curo/chat.functions";
import { extractAuthUrlError, formatAuthError, sanitizeRedirectPath } from "@/lib/curo/auth-utils";

const LandingSearchSchema = z.object({
  redirect: z.string().optional().catch(undefined),
  authError: z.string().max(300).optional().catch(undefined),
});

export const Route = createFileRoute("/")({
  validateSearch: LandingSearchSchema.parse,
  head: () => ({
    meta: [
      { title: "CURO — Sign in to your AI robot companions" },
      {
        name: "description",
        content:
          "Sign in to CURO to talk with ARIA & LEO, your cute AI robot companions for interviews and emotional support.",
      },
    ],
  }),
  component: Landing,
});

type AuthMode = "signin" | "signup" | "forgot";

type FieldErrors = {
  name?: string;
  email?: string;
  password?: string;
  form?: string;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function Landing() {
  const { redirect: rawRedirect, authError: searchAuthError } = Route.useSearch();
  const redirectTarget = sanitizeRedirectPath(rawRedirect);
  const navigate = useNavigate();
  const logLogin = useServerFn(recordLogin);

  const [mode, setMode] = useState<AuthMode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>(() =>
    searchAuthError ? { form: searchAuthError } : {},
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [showResendVerification, setShowResendVerification] = useState(false);

  const submittingRef = useRef(false);
  const loggedLoginRef = useRef(false);
  const surfacedAuthErrorRef = useRef<string | null>(null);

  useEffect(() => {
    let mounted = true;

    const urlError = extractAuthUrlError(window.location.search, window.location.hash);
    const incomingError = urlError ? formatAuthError(urlError) : searchAuthError || null;
    if (incomingError && surfacedAuthErrorRef.current !== incomingError) {
      surfacedAuthErrorRef.current = incomingError;
      setErrors((prev) => ({ ...prev, form: incomingError }));
      toast.error(incomingError);
      // Clean transient error params from URL so refreshing doesn't replay the banner
      if (searchAuthError || urlError) {
        navigate({
          to: "/",
          search: rawRedirect ? { redirect: sanitizeRedirectPath(rawRedirect) } : {},
          replace: true,
        });
      }
    }

    supabase.auth.getSession().then(({ data }) => {
      if (mounted && data.session) {
        navigate({ to: redirectTarget as "/home", replace: true });
      }
    });

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      if (event === "PASSWORD_RECOVERY") {
        navigate({ to: "/reset-password", replace: true });
        return;
      }
      if (session && event === "SIGNED_IN") {
        if (!loggedLoginRef.current) {
          loggedLoginRef.current = true;
          try {
            sessionStorage.setItem("curo:login-recorded", session.access_token.slice(-16));
          } catch {
            // sessionStorage unavailable
          }
          logLogin({ data: { userAgent: navigator.userAgent } }).catch(() => {});
        }
        navigate({ to: redirectTarget as "/home", replace: true });
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, [navigate, logLogin, redirectTarget, rawRedirect, searchAuthError]);

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrors({});
    setNotice(null);
    setShowResendVerification(false);
  };

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    const trimmedEmail = email.trim();
    if (mode === "signup" && name.trim().length < 2) {
      next.name = "Please enter your name (at least 2 characters).";
    }
    if (!trimmedEmail) {
      next.email = "Please enter your email address.";
    } else if (!EMAIL_RE.test(trimmedEmail)) {
      next.email = "Please enter a valid email address.";
    }
    if (mode !== "forgot") {
      if (!password) {
        next.password = "Please enter your password.";
      } else if (password.length < 6) {
        next.password = "Password must be at least 6 characters.";
      }
    }
    return next;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || loading) return;

    const fieldErrors = validate();
    if (Object.keys(fieldErrors).length > 0) {
      setErrors(fieldErrors);
      return;
    }

    setErrors({});
    setNotice(null);
    setShowResendVerification(false);
    submittingRef.current = true;
    setLoading(true);

    const trimmedEmail = email.trim();
    const trimmedName = name.trim();

    try {
      if (mode === "forgot") {
        const { error } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (error) throw error;
        const msg =
          "Password reset instructions have been sent. Check your inbox (and spam folder) for the link.";
        setNotice(msg);
        toast.success("Password reset link sent!");
      } else if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
          options: {
            emailRedirectTo: `${window.location.origin}${redirectTarget}`,
            data: { full_name: trimmedName },
          },
        });
        if (error) throw error;
        if (data.session) {
          toast.success("Welcome to CURO!");
        } else {
          const msg =
            "Welcome to CURO! Please check your inbox and click the confirmation link to activate your account.";
          setNotice(msg);
          setShowResendVerification(true);
          toast.success("Check your inbox to confirm your email.");
        }
      } else {
        const { error } = await supabase.auth.signInWithPassword({
          email: trimmedEmail,
          password,
        });
        if (error) throw error;
      }
    } catch (err: unknown) {
      const friendly = formatAuthError(err);
      setErrors({ form: friendly });
      if (friendly.toLowerCase().includes("confirm your email")) {
        setShowResendVerification(true);
      }
      toast.error(friendly);
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  const handleResendConfirmation = async () => {
    const trimmedEmail = email.trim();
    if (!EMAIL_RE.test(trimmedEmail) || resending) return;
    setResending(true);
    try {
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: trimmedEmail,
        options: { emailRedirectTo: `${window.location.origin}${redirectTarget}` },
      });
      if (error) throw error;
      toast.success("Confirmation email resent! Check your inbox.");
    } catch (err: unknown) {
      toast.error(formatAuthError(err));
    } finally {
      setResending(false);
    }
  };

  const handleGoogle = async () => {
    if (submittingRef.current || loading) return;
    submittingRef.current = true;
    setLoading(true);
    setErrors({});
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: `${window.location.origin}${redirectTarget}`,
        },
      });
      if (error) throw error;
    } catch (err: unknown) {
      const friendly = formatAuthError(err);
      setErrors({ form: friendly });
      toast.error(friendly);
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <main className="min-h-screen relative overflow-x-clip flex flex-col">
      <Particles count={28} />
      <header className="mx-auto w-full max-w-7xl px-5 sm:px-6 py-4 sm:py-6 flex items-center justify-between">
        <Brand />
        <div className="text-xs text-white/70">Cute Robots · Real Conversations</div>
      </header>

      <section className="mx-auto w-full max-w-7xl px-5 sm:px-6 flex-1 grid lg:grid-cols-2 gap-6 sm:gap-8 lg:gap-10 items-center pt-2 sm:pt-4 lg:pt-8 pb-12 sm:pb-20">
        <div>
          <h1 className="font-display text-4xl sm:text-5xl md:text-6xl lg:text-7xl font-bold leading-[1.06]">
            Talk to <span className="text-gradient">cute robots</span> <br />
            that actually listen.
          </h1>
          <p className="mt-4 sm:mt-6 text-base sm:text-lg text-white/80 max-w-xl">
            CURO pairs you with ARIA and LEO — warm, expressive AI companions for{" "}
            <span className="text-pink-200">career interview practice</span> and{" "}
            <span className="text-cyan-200">emotional support</span>. Just speak. They reply, with
            feeling.
          </p>
          <div className="mt-5 sm:mt-8 flex items-center gap-4 sm:gap-6">
            <div className="flex -space-x-4 shrink-0">
              <RobotAvatar robot="aria" size={76} />
              <RobotAvatar robot="leo" size={76} />
            </div>
            <div className="text-sm text-white/75">
              <div className="text-white font-semibold">ARIA &amp; LEO</div>
              <div>Hands-free voice. Real reactions.</div>
            </div>
          </div>
        </div>

        <div className="glass-strong rounded-3xl p-6 sm:p-8 shadow-glow">
          {mode === "forgot" ? (
            <div className="mb-5">
              <button
                type="button"
                onClick={() => switchMode("signin")}
                className="inline-flex items-center gap-1.5 text-xs text-white/75 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/70 rounded-full px-2 py-1 -ml-2"
              >
                <ArrowLeft className="size-3.5" /> Back to sign in
              </button>
              <h2 className="mt-2 font-display text-2xl font-bold">Reset your password</h2>
              <p className="mt-1 text-sm text-white/70">
                Enter your email and we&apos;ll send you a password reset link.
              </p>
            </div>
          ) : (
            <>
              <div
                role="tablist"
                aria-label="Authentication mode"
                className="flex items-center gap-2 mb-5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "signin"}
                  onClick={() => switchMode("signin")}
                  className={`px-4 py-1.5 rounded-full text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80 ${
                    mode === "signin"
                      ? "gradient-curo text-white shadow-glow"
                      : "text-white/75 hover:text-white hover:bg-white/5"
                  }`}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "signup"}
                  onClick={() => switchMode("signup")}
                  className={`px-4 py-1.5 rounded-full text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80 ${
                    mode === "signup"
                      ? "gradient-curo text-white shadow-glow"
                      : "text-white/75 hover:text-white hover:bg-white/5"
                  }`}
                >
                  Create account
                </button>
              </div>

              <button
                type="button"
                onClick={handleGoogle}
                disabled={loading}
                className="w-full rounded-2xl glass hover:bg-white/10 transition px-4 py-3 font-medium flex items-center justify-center gap-3 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
              >
                <GoogleIcon /> Continue with Google
              </button>

              <div className="my-4 sm:my-5 flex items-center gap-3 text-xs text-white/60">
                <div className="h-px flex-1 bg-white/15" /> or email{" "}
                <div className="h-px flex-1 bg-white/15" />
              </div>
            </>
          )}

          {notice && (
            <div
              role="status"
              className="mb-4 rounded-2xl bg-emerald-950/70 border border-emerald-400/40 px-4 py-3 text-xs text-emerald-100 flex items-start gap-2.5"
            >
              <MailCheck className="size-4 shrink-0 mt-0.5 text-emerald-300" />
              <span>{notice}</span>
            </div>
          )}

          {errors.form && (
            <div
              role="alert"
              className="mb-4 rounded-2xl bg-rose-950/80 border border-rose-400/50 px-4 py-3 text-xs text-rose-100"
            >
              {errors.form}
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
            {mode === "signup" && (
              <div>
                <label
                  htmlFor="auth-name"
                  className="block text-xs font-medium text-white/80 mb-1.5"
                >
                  Your name
                </label>
                <input
                  id="auth-name"
                  type="text"
                  autoComplete="name"
                  required
                  placeholder="Your name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
                  }}
                  aria-invalid={Boolean(errors.name)}
                  aria-describedby={errors.name ? "auth-name-error" : undefined}
                  className="w-full rounded-2xl glass px-4 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70"
                />
                {errors.name && (
                  <p
                    id="auth-name-error"
                    role="alert"
                    className="mt-1.5 text-xs text-rose-200 bg-rose-950/70 border border-rose-400/40 rounded-xl px-3 py-1.5"
                  >
                    {errors.name}
                  </p>
                )}
              </div>
            )}

            <div>
              <label
                htmlFor="auth-email"
                className="block text-xs font-medium text-white/80 mb-1.5"
              >
                Email address
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                required
                placeholder="you@email.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errors.email) setErrors((prev) => ({ ...prev, email: undefined }));
                }}
                aria-invalid={Boolean(errors.email)}
                aria-describedby={errors.email ? "auth-email-error" : undefined}
                className="w-full rounded-2xl glass px-4 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70"
              />
              {errors.email && (
                <p
                  id="auth-email-error"
                  role="alert"
                  className="mt-1.5 text-xs text-rose-200 bg-rose-950/70 border border-rose-400/40 rounded-xl px-3 py-1.5"
                >
                  {errors.email}
                </p>
              )}
            </div>

            {mode !== "forgot" && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="auth-password"
                    className="block text-xs font-medium text-white/80"
                  >
                    Password
                  </label>
                  {mode === "signin" && (
                    <button
                      type="button"
                      onClick={() => switchMode("forgot")}
                      className="text-xs text-pink-200 hover:text-white underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/70 rounded"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="auth-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    required
                    minLength={6}
                    placeholder={mode === "signup" ? "At least 6 characters" : "Password"}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
                    }}
                    aria-invalid={Boolean(errors.password)}
                    aria-describedby={errors.password ? "auth-password-error" : undefined}
                    className="w-full rounded-2xl glass pl-4 pr-11 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-xl text-white/70 hover:text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
                {errors.password && (
                  <p
                    id="auth-password-error"
                    role="alert"
                    className="mt-1.5 text-xs text-rose-200 bg-rose-950/70 border border-rose-400/40 rounded-xl px-3 py-1.5"
                  >
                    {errors.password}
                  </p>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-2xl gradient-curo text-white font-semibold py-3 shadow-glow disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
            >
              {loading
                ? "Please wait…"
                : mode === "forgot"
                  ? "Send reset link"
                  : mode === "signin"
                    ? "Sign in"
                    : "Create account"}
            </button>
          </form>

          {showResendVerification && (
            <div className="mt-3 text-center">
              <button
                type="button"
                onClick={handleResendConfirmation}
                disabled={resending}
                className="text-xs text-cyan-200 hover:text-white underline underline-offset-2 disabled:opacity-50"
              >
                {resending ? "Resending…" : "Resend confirmation email"}
              </button>
            </div>
          )}

          <p className="mt-4 text-xs text-white/65 text-center leading-relaxed">
            By continuing you agree to our{" "}
            <Link
              to="/terms"
              className="text-white/90 hover:text-pink-200 underline underline-offset-2"
            >
              Terms
            </Link>{" "}
            and{" "}
            <Link
              to="/privacy"
              className="text-white/90 hover:text-cyan-200 underline underline-offset-2"
            >
              Privacy Policy
            </Link>
            . Friendly, judgment-free vibe. 💜
          </p>
        </div>
      </section>
    </main>
  );
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.4 29.3 35.5 24 35.5c-6.4 0-11.5-5.1-11.5-11.5S17.6 12.5 24 12.5c2.9 0 5.6 1.1 7.6 2.9l5.7-5.7C33.6 6.5 29.1 4.5 24 4.5 13.2 4.5 4.5 13.2 4.5 24S13.2 43.5 24 43.5 43.5 34.8 43.5 24c0-1.2-.1-2.3-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 16 19 12.5 24 12.5c2.9 0 5.6 1.1 7.6 2.9l5.7-5.7C33.6 6.5 29.1 4.5 24 4.5 16.3 4.5 9.7 8.8 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 43.5c5.1 0 9.5-1.9 12.9-5l-6-4.9c-2 1.5-4.5 2.4-6.9 2.4-5.3 0-9.7-3.1-11.3-7.5l-6.5 5C9.5 39.1 16.2 43.5 24 43.5z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4 5.5l6 4.9C40.9 35.4 43.5 30.1 43.5 24c0-1.2-.1-2.3-.4-3.5z"
      />
    </svg>
  );
}
