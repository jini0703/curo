import { supabase } from "@/integrations/supabase/client";
import { createVoicePlayerCore, type RobotId, type VoicePlayerDeps } from "./voice-core";

export type { RobotId, VoicePlayerDeps } from "./voice-core";

async function defaultGetAuthToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

export function createVoicePlayer(robot: RobotId, deps: Partial<VoicePlayerDeps> = {}) {
  return createVoicePlayerCore(robot, {
    getAuthToken: deps.getAuthToken ?? defaultGetAuthToken,
    ...deps,
  });
}
