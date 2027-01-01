import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { motion } from "framer-motion";
import { Briefcase, HeartHandshake, Sparkles } from "lucide-react";
import { RobotCard, type RobotId } from "@/components/curo/RobotAvatar";

export const Route = createFileRoute("/_authenticated/home")({
  head: () => ({
    meta: [{ title: "CURO — Choose your mode" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: Home,
});

type Mode = "interview" | "companion";

function Home() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<Mode | null>(null);
  const [robot, setRobot] = useState<RobotId>("aria");

  const next = () => {
    if (!mode) return;
    navigate({ to: "/setup", search: { mode, robot } });
  };

  return (
    <main className="mx-auto max-w-6xl px-5 sm:px-6 py-8 sm:py-10">
      <div>
        <div className="flex items-center gap-2 text-sm text-white/70">
          <Sparkles className="size-4 text-pink-300" /> Welcome back
        </div>
        <h1 className="mt-2 font-display text-3xl sm:text-4xl md:text-5xl font-bold">
          What kind of conversation do you want today?
        </h1>
      </div>

      <section className="mt-7 sm:mt-8 grid md:grid-cols-2 gap-4" aria-label="Conversation mode">
        <ModeCard
          active={mode === "interview"}
          onClick={() => setMode("interview")}
          icon={<Briefcase className="size-6 text-pink-200" />}
          title="Career Interview"
          desc="Sharpen your answers with a smart AI interviewer. Picks follow-ups, gives feedback."
          accent="from-pink-400/30 to-fuchsia-400/20"
        />
        <ModeCard
          active={mode === "companion"}
          onClick={() => setMode("companion")}
          icon={<HeartHandshake className="size-6 text-cyan-200" />}
          title="Emotional Companion"
          desc="Vent, share joy, or think out loud. Warm, judgment-free, deeply listening."
          accent="from-cyan-400/30 to-violet-400/20"
        />
      </section>

      <section className="mt-9 sm:mt-10" aria-label="Choose your companion">
        <h2 className="font-display text-xl mb-3">Pick your robot</h2>
        <div className="grid md:grid-cols-2 gap-4">
          <RobotCard
            robot="aria"
            selected={robot === "aria"}
            onSelect={() => setRobot("aria")}
            tagline="Warm. Emotionally intelligent. Soft and supportive."
          />
          <RobotCard
            robot="leo"
            selected={robot === "leo"}
            onSelect={() => setRobot("leo")}
            tagline="Calm. Smart. Mentor energy. Keeps you sharp."
          />
        </div>
      </section>

      <div className="mt-9 sm:mt-10 flex justify-end">
        <button
          type="button"
          onClick={next}
          disabled={!mode}
          className="w-full sm:w-auto rounded-full gradient-curo px-8 py-3 font-semibold text-white shadow-glow disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
        >
          Continue →
        </button>
      </div>
    </main>
  );
}

function ModeCard({
  active,
  onClick,
  icon,
  title,
  desc,
  accent,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  desc: string;
  accent: string;
}) {
  return (
    <motion.button
      type="button"
      aria-pressed={active}
      whileHover={{ y: -3 }}
      whileTap={{ scale: 0.99 }}
      onClick={onClick}
      className={`relative text-left rounded-3xl p-5 sm:p-6 glass overflow-hidden transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80 ${
        active ? "ring-2 ring-pink-300/70 shadow-glow" : "hover:ring-1 hover:ring-white/20"
      }`}
    >
      <div
        aria-hidden="true"
        className={`absolute -top-12 -right-12 size-44 rounded-full blur-3xl bg-gradient-to-br ${accent}`}
      />
      <div className="flex items-center gap-3">
        <div className="size-11 rounded-2xl glass-strong flex items-center justify-center shrink-0">
          {icon}
        </div>
        <div className="font-display text-xl sm:text-2xl">{title}</div>
      </div>
      <p className="mt-3 text-sm text-white/75 max-w-md">{desc}</p>
    </motion.button>
  );
}
