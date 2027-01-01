import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Eye, EyeOff, CheckCircle2, ArrowLeft } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Brand } from "@/components/curo/Brand";
import { Particles } from "@/components/curo/Particles";
import { extractAuthUrlError, formatAuthError } from "@/lib/curo/auth-utils";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [
      { title: "CURO — Reset your password" },
      { name: "description", content: "Choose a new password for your CURO account." },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [checking, setChecking] = useState(true);
  const [hasRecoverySession, setHasRecoverySession] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [updated, setUpdated] = useState(false);

  useEffect(() => {
    let mounted = true;
    const urlError = extractAuthUrlError(window.location.search, window.location.hash);
    if (urlError) {
      setLinkError(formatAuthError(urlError));
      setChecking(false);
      return;
    }

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      if (event === "PASSWORD_RECOVERY" || session) {
        setHasRecoverySession(true);
        setChecking(false);
      }
    });

    supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      if (data.session) {
        setHasRecoverySession(true);
        setChecking(false);
      } else {
        // Give PKCE / hash exchange a brief moment before showing expired state
        window.setTimeout(async () => {
          if (!mounted) return;
          const { data: retry } = await supabase.auth.getSession();
          if (!mounted) return;
          if (retry.session) {
            setHasRecoverySession(true);
          } else {
            setLinkError(
              "This password reset link is invalid or has expired. Please request a new one.",
            );
          }
          setChecking(false);
        }, 800);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (password.length < 6) {
      setFieldError("New password must be at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      setFieldError("Passwords do not match.");
      return;
    }

    setFieldError(null);
    setSubmitting(true);
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      setUpdated(true);
      toast.success("Password updated! Taking you to CURO…");
      window.setTimeout(() => {
        navigate({ to: "/home", replace: true });
      }, 1200);
    } catch (err: unknown) {
      const msg = formatAuthError(err);
      setFieldError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="min-h-screen relative overflow-x-clip flex flex-col">
      <Particles count={22} />
      <header className="mx-auto w-full max-w-7xl px-5 sm:px-6 py-5 flex items-center justify-between">
        <Link to="/" aria-label="CURO home">
          <Brand size="sm" />
        </Link>
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs text-white/75 hover:text-white"
        >
          <ArrowLeft className="size-3.5" /> Back to sign in
        </Link>
      </header>

      <section className="flex-1 flex items-center justify-center px-5 pb-16">
        <div className="w-full max-w-md glass-strong rounded-3xl p-7 sm:p-8 shadow-glow">
          <h1 className="font-display text-2xl sm:text-3xl font-bold">Set a new password</h1>

          {checking && <p className="mt-4 text-sm text-white/75">Verifying your reset link…</p>}

          {!checking && linkError && !hasRecoverySession && (
            <div className="mt-5 space-y-4">
              <div
                role="alert"
                className="rounded-2xl bg-rose-950/80 border border-rose-400/50 px-4 py-3 text-sm text-rose-100"
              >
                {linkError}
              </div>
              <Link
                to="/"
                className="inline-flex w-full items-center justify-center rounded-2xl gradient-curo py-3 text-sm font-semibold text-white shadow-glow"
              >
                Return to sign in
              </Link>
            </div>
          )}

          {!checking && updated && (
            <div
              role="status"
              className="mt-5 rounded-2xl bg-emerald-950/75 border border-emerald-400/40 px-4 py-4 text-sm text-emerald-100 flex items-center gap-3"
            >
              <CheckCircle2 className="size-5 shrink-0 text-emerald-300" />
              <span>Your password has been updated. Redirecting you to CURO…</span>
            </div>
          )}

          {!checking && hasRecoverySession && !updated && (
            <form onSubmit={handleReset} noValidate className="mt-5 space-y-4">
              <p className="text-sm text-white/70">
                Choose a strong password of at least 6 characters for your account.
              </p>

              {fieldError && (
                <div
                  role="alert"
                  className="rounded-2xl bg-rose-950/80 border border-rose-400/50 px-4 py-3 text-xs text-rose-100"
                >
                  {fieldError}
                </div>
              )}

              <div>
                <label
                  htmlFor="reset-password"
                  className="block text-xs font-medium text-white/80 mb-1.5"
                >
                  New password
                </label>
                <div className="relative">
                  <input
                    id="reset-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    minLength={6}
                    placeholder="At least 6 characters"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full rounded-2xl glass pl-4 pr-11 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "Hide new password" : "Show new password"}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-xl text-white/70 hover:text-white hover:bg-white/10"
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label
                  htmlFor="reset-confirm"
                  className="block text-xs font-medium text-white/80 mb-1.5"
                >
                  Confirm new password
                </label>
                <div className="relative">
                  <input
                    id="reset-confirm"
                    type={showConfirm ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    minLength={6}
                    placeholder="Repeat new password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    className="w-full rounded-2xl glass pl-4 pr-11 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirm((prev) => !prev)}
                    aria-label={
                      showConfirm ? "Hide confirmation password" : "Show confirmation password"
                    }
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-xl text-white/70 hover:text-white hover:bg-white/10"
                  >
                    {showConfirm ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-2xl gradient-curo text-white font-semibold py-3 shadow-glow disabled:opacity-60"
              >
                {submitting ? "Updating…" : "Update password"}
              </button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}
