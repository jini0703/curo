import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { Toaster } from "@/components/ui/sonner";
import { Brand } from "@/components/curo/Brand";
import { Particles } from "@/components/curo/Particles";

function NotFoundComponent() {
  return (
    <div className="min-h-screen relative overflow-x-clip flex flex-col">
      <Particles count={24} />
      <header className="mx-auto w-full max-w-7xl px-5 sm:px-6 py-5 flex items-center justify-between">
        <Link to="/" aria-label="CURO home">
          <Brand size="sm" />
        </Link>
        <div className="text-xs text-white/70">Cute Robots · Real Conversations</div>
      </header>
      <main className="flex-1 flex items-center justify-center px-4 pb-16">
        <div className="max-w-md w-full text-center glass-strong rounded-3xl p-8 sm:p-10 shadow-glow">
          <h1 className="text-7xl font-display font-bold text-gradient">404</h1>
          <h2 className="mt-4 text-xl font-semibold">Page not found</h2>
          <p className="mt-2 text-sm text-white/75">
            The page you&apos;re looking for doesn&apos;t exist or has been moved.
          </p>
          <div className="mt-6">
            <Link
              to="/"
              className="inline-flex items-center justify-center rounded-full gradient-curo px-6 py-2.5 text-sm font-semibold text-white shadow-glow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
            >
              Go home
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: unknown; reset: () => void }) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="min-h-screen relative overflow-x-clip flex flex-col">
      <Particles count={20} />
      <header className="mx-auto w-full max-w-7xl px-5 sm:px-6 py-5 flex items-center justify-between">
        <Link to="/" aria-label="CURO home">
          <Brand size="sm" />
        </Link>
      </header>
      <main className="flex-1 flex items-center justify-center px-4 pb-16">
        <div className="max-w-md w-full text-center glass-strong rounded-3xl p-8 shadow-glow">
          <h1 className="text-xl font-display font-semibold">This page didn&apos;t load</h1>
          <p className="mt-2 text-sm text-white/75">
            Something went sideways. Try again or head home.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                router.invalidate();
                reset();
              }}
              className="rounded-full gradient-curo px-5 py-2 text-sm font-medium text-white shadow-glow"
            >
              Try again
            </button>
            <a
              href="/"
              className="rounded-full border border-white/20 px-5 py-2 text-sm font-medium text-white/90 hover:bg-white/10"
            >
              Go home
            </a>
          </div>
        </div>
      </main>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "theme-color", content: "#1c1330" },
      { title: "CURO — Cute Robots, Real Conversations" },
      {
        name: "description",
        content:
          "Talk to ARIA & LEO — emotionally intelligent AI robot companions for interview practice and warm support.",
      },
      { property: "og:title", content: "CURO — Cute Robots, Real Conversations" },
      {
        property: "og:description",
        content:
          "Talk to ARIA & LEO — emotionally intelligent AI robot companions for interview practice and warm support.",
      },
      { property: "og:type", content: "website" },
      { property: "og:url", content: "https://curo-five.vercel.app/" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: "CURO — Cute Robots, Real Conversations" },
      {
        name: "twitter:description",
        content:
          "Talk to ARIA & LEO — emotionally intelligent AI robot companions for interview practice and warm support.",
      },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "icon", href: "/favicon.ico", sizes: "any" },
      { rel: "stylesheet", href: appCss },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600&display=swap",
      },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <Outlet />
      <Toaster position="bottom-right" theme="dark" richColors closeButton />
    </QueryClientProvider>
  );
}
