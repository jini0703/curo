import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { Brand } from "@/components/curo/Brand";
import { Particles } from "@/components/curo/Particles";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "CURO — Privacy Policy" },
      {
        name: "description",
        content:
          "Privacy Policy explaining how CURO stores and protects your account and conversation data.",
      },
    ],
  }),
  component: PrivacyPage,
});

function PrivacyPage() {
  return (
    <main className="min-h-screen relative overflow-x-clip">
      <Particles count={20} />
      <header className="mx-auto max-w-4xl px-5 sm:px-6 py-6 flex items-center justify-between">
        <Link to="/" aria-label="CURO home">
          <Brand size="sm" />
        </Link>
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 rounded-full glass px-3.5 py-1.5 text-xs text-white/85 hover:bg-white/10"
        >
          <ArrowLeft className="size-3.5" /> Back to CURO
        </Link>
      </header>

      <article className="mx-auto max-w-4xl px-5 sm:px-6 pb-20">
        <div className="glass-strong rounded-3xl p-6 sm:p-10 space-y-6">
          <div>
            <h1 className="font-display text-3xl sm:text-4xl font-bold">Privacy Policy</h1>
            <p className="mt-2 text-xs text-white/60">Last updated: December 2026</p>
          </div>

          <section className="space-y-2 text-sm text-white/80 leading-relaxed">
            <h2 className="font-display text-lg font-semibold text-white">1. Data We Collect</h2>
            <p>
              When you sign up for CURO via email or Google, we store your account email, display
              name, recent sign-in timestamps/browser info, and the conversations and messages you
              create with ARIA and LEO so you can review, resume, or export them.
            </p>
          </section>

          <section className="space-y-2 text-sm text-white/80 leading-relaxed">
            <h2 className="font-display text-lg font-semibold text-white">
              2. How Your Data Is Processed
            </h2>
            <p>
              Authentication and private conversation storage are powered by Supabase with Row Level
              Security so only your account can read or modify your data. To generate replies and
              session summaries, conversation text is sent server-side to Groq. When voice playback
              is enabled, companion replies may be synthesized via ElevenLabs or your browser&apos;s
              built-in Speech Synthesis. Microphone speech recognition runs through your
              browser&apos;s Web Speech API.
            </p>
          </section>

          <section className="space-y-2 text-sm text-white/80 leading-relaxed">
            <h2 className="font-display text-lg font-semibold text-white">3. Your Controls</h2>
            <p>
              You can export any conversation transcript as a text file or permanently delete
              conversations at any time from your History page, and update your display name or
              password from your Profile page.
            </p>
          </section>

          <div className="pt-4 border-t border-white/10 flex flex-wrap items-center justify-between gap-3 text-xs text-white/65">
            <span>Please also review our Terms of Service.</span>
            <Link to="/terms" className="text-pink-200 hover:text-white underline">
              Read Terms of Service →
            </Link>
          </div>
        </div>
      </article>
    </main>
  );
}
