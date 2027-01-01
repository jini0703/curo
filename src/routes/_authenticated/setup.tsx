import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  COMPANION_CATEGORIES,
  COMPANION_TONES,
  INTERVIEW_CATEGORIES,
  INTERVIEW_TONES,
} from "@/lib/curo/topics";
import { createConversation } from "@/lib/curo/chat.functions";
import { invalidateConversationsCache } from "@/lib/curo/query-keys";
import type { RobotId } from "@/components/curo/RobotAvatar";

const SearchSchema = z.object({
  mode: z.enum(["interview", "companion"]).catch("interview"),
  robot: z.enum(["aria", "leo"]).catch("aria"),
});

export const Route = createFileRoute("/_authenticated/setup")({
  validateSearch: SearchSchema.parse,
  head: () => ({
    meta: [
      { title: "CURO — Setup your session" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: Setup,
});

function Setup() {
  const { mode, robot: initialRobot } = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const create = useServerFn(createConversation);

  const tree = mode === "interview" ? INTERVIEW_CATEGORIES : COMPANION_CATEGORIES;
  const tones = mode === "interview" ? INTERVIEW_TONES : COMPANION_TONES;

  const categories = useMemo(() => Object.keys(tree), [tree]);
  const [robot, setRobot] = useState<RobotId>(initialRobot);
  const [category, setCategory] = useState<string>(categories[0]);
  const [subcategory, setSubcategory] = useState<string>(tree[categories[0]][0]);
  const [tone, setTone] = useState<string>(tones[0]);
  const [loading, setLoading] = useState(false);

  // Sync defaults cleanly whenever mode or robot query param changes
  useEffect(() => {
    setRobot(initialRobot);
  }, [initialRobot]);

  useEffect(() => {
    const firstCat = categories[0];
    setCategory(firstCat);
    setSubcategory(tree[firstCat][0]);
    setTone(tones[0]);
  }, [mode, categories, tree, tones]);

  const activeSubcategories = tree[category] ?? tree[categories[0]] ?? [];

  const onChangeCategory = (c: string) => {
    setCategory(c);
    setSubcategory(tree[c]?.[0] ?? "");
  };

  const start = async () => {
    if (loading) return;
    setLoading(true);
    try {
      const res = await create({
        data: {
          mode,
          robot,
          category,
          subcategory: subcategory || activeSubcategories[0] || null,
          tone,
        },
      });
      void invalidateConversationsCache(qc).catch(() => {});
      navigate({ to: "/chat/$conversationId", params: { conversationId: res.conversationId } });
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Could not start session");
      setLoading(false);
    }
  };

  return (
    <main className="mx-auto max-w-5xl px-5 sm:px-6 py-8 sm:py-10">
      <h1 className="font-display text-3xl md:text-4xl font-bold">
        Set the stage for{" "}
        <span className="text-gradient">
          {mode === "interview" ? "your interview" : "your conversation"}
        </span>
      </h1>
      <p className="text-white/75 mt-2">
        {robot === "aria" ? "ARIA" : "LEO"} will adapt to the topic and tone you pick.
      </p>

      <div className="mt-6 glass rounded-3xl p-5 flex flex-wrap items-center justify-between gap-3">
        <Label>Companion</Label>
        <div className="flex items-center gap-2">
          <Chip active={robot === "aria"} onClick={() => setRobot("aria")}>
            ARIA
          </Chip>
          <Chip active={robot === "leo"} onClick={() => setRobot("leo")}>
            LEO
          </Chip>
        </div>
      </div>

      <div className="mt-6 grid md:grid-cols-2 gap-6">
        <div className="glass rounded-3xl p-5">
          <Label>Category</Label>
          <div className="mt-3 flex flex-wrap gap-2">
            {categories.map((c) => (
              <Chip key={c} active={c === category} onClick={() => onChangeCategory(c)}>
                {c}
              </Chip>
            ))}
          </div>
        </div>
        <div className="glass rounded-3xl p-5">
          <Label>Subcategory</Label>
          <div className="mt-3 flex flex-wrap gap-2">
            {activeSubcategories.map((s) => (
              <Chip key={s} active={s === subcategory} onClick={() => setSubcategory(s)}>
                {s}
              </Chip>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-6 glass rounded-3xl p-5">
        <Label>Tone</Label>
        <div className="mt-3 flex flex-wrap gap-2">
          {tones.map((t) => (
            <Chip key={t} active={t === tone} onClick={() => setTone(t)}>
              {t}
            </Chip>
          ))}
        </div>
      </div>

      <div className="mt-9 sm:mt-10 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => navigate({ to: "/home" })}
          className="rounded-full px-5 py-2.5 text-sm text-white/85 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
        >
          ← Back
        </button>
        <button
          type="button"
          onClick={start}
          disabled={loading}
          className="rounded-full gradient-curo px-8 py-3 font-semibold text-white shadow-glow disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
        >
          {loading ? `Waking up ${robot === "aria" ? "ARIA" : "LEO"}…` : "Start talking →"}
        </button>
      </div>
    </main>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="text-xs uppercase tracking-widest text-white/65">{children}</div>;
}

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`px-3.5 py-1.5 rounded-full text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80 ${
        active ? "gradient-curo text-white shadow-glow" : "glass hover:bg-white/10 text-white/90"
      }`}
    >
      {children}
    </button>
  );
}
