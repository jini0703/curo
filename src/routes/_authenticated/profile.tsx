import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { KeyRound, LogOut, ShieldCheck } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { listLoginHistory } from "@/lib/curo/chat.functions";
import { formatAuthError, formatUserAgent } from "@/lib/curo/auth-utils";
import {
  extractUserCountryFromMetadata,
  SUPPORTED_CRISIS_COUNTRIES,
} from "@/lib/curo/conversation-context";

export const Route = createFileRoute("/_authenticated/profile")({
  head: () => ({
    meta: [{ title: "CURO — Profile" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: ProfilePage,
});

function ProfilePage() {
  const navigate = useNavigate();
  const loginsFn = useServerFn(listLoginHistory);

  const [email, setEmail] = useState("");
  const [provider, setProvider] = useState("");
  const [name, setName] = useState("");
  const [country, setCountry] = useState("");
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sendingReset, setSendingReset] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const logs = useQuery({
    queryKey: ["logins"],
    queryFn: () => loginsFn(),
  });

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const {
          data: { user },
          error: userErr,
        } = await supabase.auth.getUser();
        if (userErr) throw userErr;
        if (!user || !mounted) return;

        setEmail(user.email ?? "");
        const authProvider =
          typeof user.app_metadata?.provider === "string" ? user.app_metadata.provider : "email";
        setProvider(authProvider);

        const { data, error: profileErr } = await supabase
          .from("profiles")
          .select("display_name")
          .eq("id", user.id)
          .maybeSingle();

        if (profileErr) throw profileErr;
        if (!mounted) return;

        const metaName =
          typeof user.user_metadata?.full_name === "string"
            ? user.user_metadata.full_name
            : typeof user.user_metadata?.name === "string"
              ? user.user_metadata.name
              : "";
        setName(data?.display_name ?? metaName);
        setCountry(extractUserCountryFromMetadata(user.user_metadata) ?? "");
      } catch (err: unknown) {
        if (mounted) {
          setLoadError(err instanceof Error ? err.message : "Could not load your profile.");
        }
      } finally {
        if (mounted) setInitialLoading(false);
      }
    })();

    return () => {
      mounted = false;
    };
  }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmed = name.trim();
    if (trimmed.length > 80) {
      toast.error("Display name must be 80 characters or fewer.");
      return;
    }

    setSaving(true);
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not signed in");

      const { error } = await supabase
        .from("profiles")
        .upsert({ id: user.id, display_name: trimmed || null });
      if (error) throw error;

      // Persist explicit per-user country preference and display name to auth metadata
      const normalizedCountry = country.trim().toUpperCase() || null;
      const { error: metaError } = await supabase.auth.updateUser({
        data: { full_name: trimmed, country: normalizedCountry },
      });
      if (metaError) throw metaError;

      // Refresh session so JWT user_metadata stays in sync immediately
      await supabase.auth.refreshSession().catch(() => {});

      setName(trimmed);
      setCountry(normalizedCountry ?? "");
      toast.success("Profile updated");
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Could not save profile");
    } finally {
      setSaving(false);
    }
  };

  const sendPasswordReset = async () => {
    if (!email || sendingReset) return;
    setSendingReset(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (error) throw error;
      toast.success("Password reset link sent to your email.");
    } catch (err: unknown) {
      toast.error(formatAuthError(err));
    } finally {
      setSendingReset(false);
    }
  };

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
      toast.error("Could not sign out right now.");
      setSigningOut(false);
    }
  };

  const loginRows = logs.data?.logins ?? [];

  return (
    <main className="mx-auto max-w-2xl px-5 sm:px-6 py-8 sm:py-10 space-y-6">
      <h1 className="font-display text-3xl sm:text-4xl font-bold">Your profile</h1>

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl bg-rose-950/80 border border-rose-400/50 px-4 py-3 text-sm text-rose-100"
        >
          {loadError}
        </div>
      )}

      <form onSubmit={save} className="glass-strong rounded-3xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs uppercase tracking-widest text-white/60">Email</div>
            <div className="mt-1 text-white/95 break-all">
              {initialLoading ? "Loading…" : email || "—"}
            </div>
          </div>
          {provider && (
            <span className="inline-flex items-center gap-1.5 rounded-full glass px-3 py-1 text-xs text-white/80 capitalize">
              <ShieldCheck className="size-3.5 text-cyan-200" /> {provider} account
            </span>
          )}
        </div>

        <div>
          <label
            htmlFor="profile-display-name"
            className="block text-xs uppercase tracking-widest text-white/65"
          >
            Display name
          </label>
          <input
            id="profile-display-name"
            type="text"
            autoComplete="name"
            maxLength={80}
            disabled={initialLoading || saving}
            placeholder="How should ARIA & LEO address you?"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-2 w-full rounded-2xl glass px-4 py-3 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70 disabled:opacity-60"
          />
        </div>

        <div>
          <label
            htmlFor="profile-country"
            className="block text-xs uppercase tracking-widest text-white/65"
          >
            Country / region (optional)
          </label>
          <select
            id="profile-country"
            autoComplete="country"
            disabled={initialLoading || saving}
            value={country}
            onChange={(e) => setCountry(e.target.value)}
            aria-describedby="profile-country-help"
            className="mt-2 w-full rounded-2xl glass px-4 py-3 text-sm text-white outline-none focus:ring-2 focus:ring-pink-300/70 disabled:opacity-60 [&>option]:bg-slate-900 [&>option]:text-white"
          >
            <option value="">Not set (use global helpline directory)</option>
            {SUPPORTED_CRISIS_COUNTRIES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.label}
              </option>
            ))}
          </select>
          <p id="profile-country-help" className="mt-1.5 text-xs text-white/60">
            Optional. Used only to show verified local crisis helplines if you ever need urgent
            support. CURO never infers your location from your IP.
          </p>
        </div>

        <button
          type="submit"
          disabled={initialLoading || saving}
          className="rounded-full gradient-curo px-6 py-2.5 text-sm font-semibold text-white shadow-glow disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
        >
          {saving ? "Saving…" : "Save changes"}
        </button>
      </form>

      {/* Account settings */}
      <section className="glass rounded-3xl p-6 space-y-4" aria-label="Account settings">
        <h2 className="font-display text-lg font-semibold">Account settings</h2>
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <button
            type="button"
            onClick={sendPasswordReset}
            disabled={!email || sendingReset}
            className="inline-flex items-center gap-2 rounded-full glass px-4 py-2 text-sm text-white/90 hover:bg-white/10 disabled:opacity-50"
          >
            <KeyRound className="size-4 text-pink-200" />
            {sendingReset ? "Sending reset link…" : "Send password reset email"}
          </button>
          <button
            type="button"
            onClick={signOut}
            disabled={signingOut}
            className="inline-flex items-center gap-2 rounded-full bg-red-500/20 hover:bg-red-500/35 border border-red-400/35 px-4 py-2 text-sm text-rose-100 disabled:opacity-50"
          >
            <LogOut className="size-4" />
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </section>

      {/* Recent sign-ins */}
      <section aria-label="Recent sign-ins">
        <h2 className="font-display text-lg font-semibold mb-3">Recent sign-ins</h2>
        <div className="glass rounded-2xl divide-y divide-white/10">
          {logs.isLoading && <div className="p-4 text-white/65 text-sm">Loading…</div>}
          {logs.isError && (
            <div className="p-4 text-rose-200 text-sm">Could not load sign-in history.</div>
          )}
          {!logs.isLoading && !logs.isError && loginRows.length === 0 && (
            <div className="p-4 text-white/65 text-sm">No sign-ins recorded yet.</div>
          )}
          {loginRows.slice(0, 8).map((l) => (
            <div
              key={l.id}
              className="p-3.5 text-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1"
            >
              <span>{new Date(l.signed_in_at).toLocaleString()}</span>
              <span
                className="text-xs text-white/60 truncate max-w-full sm:max-w-[55%]"
                title={l.user_agent ?? undefined}
              >
                {formatUserAgent(l.user_agent)}
              </span>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}
