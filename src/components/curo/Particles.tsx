import { useMemo } from "react";
import { motion } from "framer-motion";

/**
 * Deterministic pseudo-random generator so SSR HTML and client hydration match identically.
 */
function seeded(index: number, salt: number): number {
  const x = Math.sin((index + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function Particles({ count = 24 }: { count?: number }) {
  const dots = useMemo(
    () =>
      Array.from({ length: count }).map((_, i) => ({
        id: i,
        left: Number((seeded(i, 1) * 100).toFixed(2)),
        top: Number((seeded(i, 2) * 100).toFixed(2)),
        size: Number((4 + seeded(i, 3) * 10).toFixed(2)),
        duration: Number((6 + seeded(i, 4) * 10).toFixed(2)),
        delay: Number((seeded(i, 5) * 4).toFixed(2)),
        hue: ["#ff7ac6", "#a78bfa", "#7dd3fc"][i % 3],
      })),
    [count],
  );

  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden -z-10">
      {dots.map((d) => (
        <motion.div
          key={d.id}
          className="absolute rounded-full blur-xl opacity-50"
          style={{
            left: `${d.left}%`,
            top: `${d.top}%`,
            width: d.size,
            height: d.size,
            background: d.hue,
          }}
          animate={{ y: [0, -30, 0], x: [0, 12, 0], opacity: [0.3, 0.7, 0.3] }}
          transition={{
            duration: d.duration,
            delay: d.delay,
            repeat: Infinity,
            ease: "easeInOut",
          }}
        />
      ))}
    </div>
  );
}
