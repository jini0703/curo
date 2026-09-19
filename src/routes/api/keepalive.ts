import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export const Route = createFileRoute("/api/keepalive")({
  server: {
    handlers: {
      GET: async () => {
        try {
          // Make a lightweight query to Supabase to keep the project active
          // This prevents the free tier from auto-pausing due to inactivity.
          const { error } = await supabaseAdmin.from("profiles").select("id").limit(1);
          
          if (error) {
            console.error("Keepalive ping failed:", error);
            return new Response(
              JSON.stringify({ status: "error", error: error.message }),
              { 
                status: 500,
                headers: { "Content-Type": "application/json" }
              }
            );
          }

          return new Response(
            JSON.stringify({ 
              status: "ok", 
              message: "Supabase pinged successfully to prevent pausing." 
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" }
            }
          );
        } catch (e: any) {
          return new Response(
            JSON.stringify({ status: "error", error: e.message }),
            { 
              status: 500,
              headers: { "Content-Type": "application/json" }
            }
          );
        }
      },
    },
  },
});
