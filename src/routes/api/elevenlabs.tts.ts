import { createFileRoute } from "@tanstack/react-router";
import { handleTtsPost } from "@/lib/curo/tts.server";

export const Route = createFileRoute("/api/elevenlabs/tts")({
  server: {
    handlers: {
      POST: async ({ request }) => handleTtsPost(request),
    },
  },
});
