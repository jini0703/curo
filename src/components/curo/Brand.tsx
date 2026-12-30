export function Brand({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  const cls = size === "lg" ? "text-5xl md:text-6xl" : size === "sm" ? "text-xl" : "text-3xl";
  return (
    <div className="flex items-center gap-3 font-display font-bold">
      <div className="relative" aria-hidden="true">
        <div className="size-8 rounded-2xl gradient-curo shadow-glow animate-float" />
        <div className="absolute inset-0 size-8 rounded-2xl bg-white/30 blur-md -z-10" />
      </div>
      <span className={`${cls} text-gradient leading-none`}>CURO</span>
    </div>
  );
}
