/**
 * Pure authentication & navigation helper utilities.
 */

export function sanitizeRedirectPath(target?: string | null): string {
  if (!target || typeof target !== "string") return "/home";
  const trimmed = target.trim();
  if (!trimmed.startsWith("/")) return "/home";
  if (trimmed.startsWith("//") || trimmed.includes("\\")) return "/home";
  if (/^\/(?:reset-password)?(?:\?|#|$)/.test(trimmed)) return "/home";
  try {
    const parsed = new URL(trimmed, "https://curo.local");
    if (parsed.origin !== "https://curo.local") return "/home";
    // Strip transient OAuth callback error params so redirect targets stay clean
    parsed.searchParams.delete("error");
    parsed.searchParams.delete("error_description");
    parsed.searchParams.delete("error_code");
    parsed.searchParams.delete("code");
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (normalized === "/" || normalized.startsWith("/reset-password")) return "/home";
    return normalized;
  } catch {
    return "/home";
  }
}

export function hasAuthCallbackParams(search: string, hash: string): boolean {
  const rawSearch = (search || "").replace(/^\?/, "");
  const rawHash = (hash || "").replace(/^#/, "");
  for (const raw of [rawSearch, rawHash]) {
    if (!raw) continue;
    const params = new URLSearchParams(raw);
    if (
      params.has("code") ||
      params.has("access_token") ||
      params.has("refresh_token") ||
      params.has("error") ||
      params.has("error_description")
    ) {
      return true;
    }
    const type = params.get("type");
    if (type === "recovery" || type === "signup" || type === "magiclink" || type === "invite") {
      return true;
    }
  }
  return false;
}

export function extractAuthUrlError(search: string, hash: string): string | null {
  for (const raw of [(search || "").replace(/^\?/, ""), (hash || "").replace(/^#/, "")]) {
    if (!raw) continue;
    const params = new URLSearchParams(raw);
    const desc = params.get("error_description");
    const err = params.get("error");
    if (desc) return desc.replace(/\+/g, " ");
    if (err) return err.replace(/_/g, " ");
  }
  return null;
}

export function formatAuthError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof err === "object" && err !== null && "message" in err
          ? String((err as { message: unknown }).message)
          : "";

  const lower = raw.toLowerCase();

  if (
    lower.includes("access_denied") ||
    lower.includes("access denied") ||
    lower.includes("user cancelled") ||
    lower.includes("user canceled") ||
    lower.includes("cancelled") ||
    lower.includes("canceled")
  ) {
    return "Sign-in was cancelled. You can try again whenever you're ready.";
  }
  if (lower.includes("invalid login credentials")) {
    return "Incorrect email or password. Please double-check and try again.";
  }
  if (lower.includes("email not confirmed")) {
    return "Please confirm your email address before signing in. You can resend the link below.";
  }
  if (lower.includes("user already registered") || lower.includes("already been registered")) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (lower.includes("password should be at least") || lower.includes("weak password")) {
    return "Password must be at least 6 characters long.";
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("security purposes")
  ) {
    return "Too many attempts right now. Please wait a minute and try again.";
  }
  if (lower.includes("expired") || (lower.includes("invalid") && lower.includes("link"))) {
    return "This link is invalid or has expired. Please request a fresh one.";
  }
  if (lower.includes("provider is not enabled")) {
    return "Google sign-in is not enabled in Supabase Auth yet.";
  }
  if (lower.includes("server_error") || lower.includes("temporarily_unavailable")) {
    return "The authentication provider had a temporary hiccup. Please try signing in again.";
  }

  return raw || "Something went wrong. Please try again.";
}

export function formatUserAgent(ua: string | null | undefined): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";

  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "Device";

  return `${browser} on ${os}`;
}
