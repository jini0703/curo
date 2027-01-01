import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { handleKeepaliveGet } from "@/lib/curo/keepalive.server";

export const Route = createFileRoute("/api/keepalive")({
  server: {
    handlers: {
      GET: async ({ request }) =>
        handleKeepaliveGet(request, {
          pingDb: async () => {
            const { error } = await supabaseAdmin.from("profiles").select("id").limit(1);
            return { error: error ? { message: error.message } : null };
          },
        }),
    },
  },
});
