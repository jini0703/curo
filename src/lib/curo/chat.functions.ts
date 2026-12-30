import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { systemPromptFor, openingLine } from "./prompts";
import {
  createGroqChatCompletion,
  GroqServiceError,
  parseJsonFromModelOutput,
} from "./groq.server";
import { analyzeUserSpeech } from "./speech-stats";

const ModeEnum = z.enum(["interview", "companion"]);
const RobotEnum = z.enum(["aria", "leo"]);

export const createConversation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      mode: ModeEnum,
      robot: RobotEnum,
      category: z.string().trim().min(1).max(120).nullable().optional(),
      subcategory: z.string().trim().min(1).max(120).nullable().optional(),
      tone: z.string().trim().min(1).max(60).nullable().optional(),
    }).parse,
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const title =
      data.mode === "interview"
        ? `${data.category ?? "Interview"}${data.subcategory ? " · " + data.subcategory : ""}`
        : `${data.category ?? "Companion chat"}${data.subcategory ? " · " + data.subcategory : ""}`;

    const { data: conv, error } = await supabase
      .from("conversations")
      .insert({
        user_id: userId,
        mode: data.mode,
        robot: data.robot,
        category: data.category ?? null,
        subcategory: data.subcategory ?? null,
        tone: data.tone ?? null,
        title,
      })
      .select("id")
      .single();

    if (error || !conv) {
      console.error("[createConversation] insert conversation failed:", error?.message);
      throw new Error("Could not start a new conversation. Please try again.");
    }

    const opening = openingLine(data.robot, data.mode, data.category ?? null);
    const { error: msgError } = await supabase.from("messages").insert({
      conversation_id: conv.id,
      user_id: userId,
      role: "assistant",
      content: opening,
    });

    if (msgError) {
      console.error("[createConversation] insert opening message failed:", msgError.message);
      // Clean up orphaned conversation without opening greeting
      await supabase.from("conversations").delete().eq("id", conv.id).eq("user_id", userId);
      throw new Error("Could not initialize conversation greeting. Please try again.");
    }

    return { conversationId: conv.id, opening };
  });

export const listConversations = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data, error } = await supabase
      .from("conversations")
      .select(
        "id, mode, robot, category, subcategory, tone, title, summary, score, started_at, ended_at, duration_s",
      )
      .eq("user_id", userId)
      .order("started_at", { ascending: false })
      .limit(100);

    if (error) {
      console.error("[listConversations] failed:", error.message);
      throw new Error("Could not load your conversations. Please try again.");
    }
    return { conversations: data ?? [] };
  });

export const getConversation = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ id: z.string().uuid() }).parse)
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: conv, error: ce } = await supabase
      .from("conversations")
      .select("*")
      .eq("id", data.id)
      .eq("user_id", userId)
      .maybeSingle();

    if (ce) {
      console.error("[getConversation] fetch conversation failed:", ce.message);
      throw new Error("Could not load this conversation.");
    }
    if (!conv) throw new Error("Conversation not found");

    const { data: msgs, error: me } = await supabase
      .from("messages")
      .select("id, role, content, created_at")
      .eq("conversation_id", data.id)
      .eq("user_id", userId)
      .order("created_at", { ascending: true });

    if (me) {
      console.error("[getConversation] fetch messages failed:", me.message);
      throw new Error("Could not load conversation messages.");
    }
    return { conversation: conv, messages: msgs ?? [] };
  });

export const deleteConversation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ id: z.string().uuid() }).parse)
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { data: deleted, error } = await supabase
      .from("conversations")
      .delete()
      .eq("id", data.id)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();

    if (error) {
      console.error("[deleteConversation] failed:", error.message);
      throw new Error("Could not delete conversation. Please try again.");
    }
    if (!deleted) {
      throw new Error("Conversation not found");
    }
    return { ok: true };
  });

export const sendMessage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      conversationId: z.string().uuid(),
      userText: z.string().trim().min(1, "Message cannot be empty").max(4000),
    }).parse,
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    const { data: conv, error: ce } = await supabase
      .from("conversations")
      .select("id, mode, robot, category, subcategory, tone")
      .eq("id", data.conversationId)
      .eq("user_id", userId)
      .maybeSingle();

    if (ce) {
      console.error("[sendMessage] fetch conversation failed:", ce.message);
      throw new Error("Could not verify conversation.");
    }
    if (!conv) throw new Error("Conversation not found");

    // Fetch the most recent 40 messages (descending then reversed) so long conversations retain recent context.
    const { data: recentHistory, error: he } = await supabase
      .from("messages")
      .select("role, content")
      .eq("conversation_id", conv.id)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(40);

    if (he) {
      console.error("[sendMessage] fetch history failed:", he.message);
      throw new Error("Could not load conversation history.");
    }

    const chronologicalHistory = [...(recentHistory ?? [])].reverse();
    const system = systemPromptFor({
      mode: conv.mode as "interview" | "companion",
      robot: conv.robot as "aria" | "leo",
      category: conv.category,
      subcategory: conv.subcategory,
      tone: conv.tone,
    });

    // Call Groq BEFORE inserting into DB so a failed AI call never corrupts the
    // conversation or creates duplicate user messages on retry.
    let reply: string;
    let usedModel: string;
    try {
      const completion = await createGroqChatCompletion({
        messages: [
          { role: "system", content: system },
          ...chronologicalHistory
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => ({
              role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
              content: m.content,
            })),
          { role: "user", content: data.userText },
        ],
        temperature: 0.8,
        maxCompletionTokens: 1024,
        reasoningEffort: "low",
      });
      reply = completion.content;
      usedModel = completion.model;
    } catch (err) {
      if (err instanceof GroqServiceError) {
        throw new Error(err.message);
      }
      throw new Error("The AI companion hit a snag. Please retry your message.");
    }

    // Atomically insert both user and assistant messages with deterministic timestamps.
    const now = Date.now();
    const userCreatedAt = new Date(now).toISOString();
    const assistantCreatedAt = new Date(now + 1).toISOString();

    const { data: inserted, error: insertError } = await supabase
      .from("messages")
      .insert([
        {
          conversation_id: conv.id,
          user_id: userId,
          role: "user" as const,
          content: data.userText,
          created_at: userCreatedAt,
        },
        {
          conversation_id: conv.id,
          user_id: userId,
          role: "assistant" as const,
          content: reply,
          created_at: assistantCreatedAt,
        },
      ])
      .select("id, role, content, created_at");

    if (insertError) {
      console.error("[sendMessage] persist turn failed:", insertError.message);
      throw new Error("Got a response, but could not save the message. Please try again.");
    }

    const userMessage = inserted?.find((m) => m.role === "user") ?? null;
    const assistantMessage = inserted?.find((m) => m.role === "assistant") ?? null;

    return { reply, model: usedModel, userMessage, assistantMessage };
  });

export const endConversation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      id: z.string().uuid(),
      durationS: z
        .number()
        .int()
        .min(0)
        .max(60 * 60 * 6),
    }).parse,
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;

    const { data: conv, error: ce } = await supabase
      .from("conversations")
      .select("id, mode, robot, category, subcategory, tone")
      .eq("id", data.id)
      .eq("user_id", userId)
      .maybeSingle();

    if (ce) {
      console.error("[endConversation] fetch conversation failed:", ce.message);
      throw new Error("Could not load conversation to wrap up.");
    }
    if (!conv) throw new Error("Conversation not found");

    const { data: msgs, error: me } = await supabase
      .from("messages")
      .select("role, content")
      .eq("conversation_id", data.id)
      .eq("user_id", userId)
      .order("created_at", { ascending: true });

    if (me) {
      console.error("[endConversation] fetch messages failed:", me.message);
      throw new Error("Could not read conversation messages.");
    }

    const userMsgs = (msgs ?? []).filter((m) => m.role === "user").map((m) => m.content);
    const stats = analyzeUserSpeech(userMsgs, data.durationS);

    let summary = "";
    let score: number | null = null;
    let summaryWarning: string | null = null;

    if (msgs && msgs.length > 1 && userMsgs.length > 0) {
      const transcript = msgs
        .slice(-30)
        .map((m) => `${m.role === "assistant" ? "ROBOT" : "USER"}: ${m.content}`)
        .join("\n");
      const isInterview = conv.mode === "interview";
      const analystSystem = isInterview
        ? `You are a senior interview coach. Analyze the candidate's performance. Be warm but honest.
Return STRICT JSON: {"score": 0-100, "summary": "<3-5 sentences: strengths, gaps, one piece of actionable advice>"}`
        : `You are a warm wellbeing companion reviewing a chat.
Return STRICT JSON: {"score": 0-100 (mood/openness score), "summary": "<3-5 sentences: emotional themes, what showed up, one gentle next step>"}`;

      try {
        const completion = await createGroqChatCompletion({
          messages: [
            { role: "system", content: analystSystem },
            {
              role: "user",
              content: `Stats: ${JSON.stringify(stats)}\n\nTranscript:\n${transcript}\n\nReturn only valid JSON with keys "score" and "summary".`,
            },
          ],
          temperature: 0.35,
          maxCompletionTokens: 800,
          reasoningEffort: "low",
          responseFormatJson: true,
        });

        const parsed = parseJsonFromModelOutput<{ score?: unknown; summary?: unknown }>(
          completion.content,
        );

        if (parsed) {
          if (typeof parsed.score === "number" && Number.isFinite(parsed.score)) {
            score = Math.max(0, Math.min(100, Math.round(parsed.score)));
          }
          if (typeof parsed.summary === "string" && parsed.summary.trim()) {
            summary = parsed.summary.trim().slice(0, 1200);
          }
        }
      } catch (err) {
        summaryWarning =
          err instanceof GroqServiceError
            ? err.message
            : "Session saved, but AI summary could not be generated right now.";
        console.warn("[endConversation] summary generation skipped:", summaryWarning);
      }
    }

    const statsLine = `— Stats — words: ${stats.wordCount} · turns: ${stats.turns} · pace: ${stats.wpm} wpm · filler words: ${stats.fillerCount}`;
    const summaryWithStats = summary ? `${summary}\n\n${statsLine}` : statsLine;

    const { error } = await supabase
      .from("conversations")
      .update({
        ended_at: new Date().toISOString(),
        duration_s: data.durationS,
        summary: summaryWithStats,
        score,
      })
      .eq("id", data.id)
      .eq("user_id", userId);

    if (error) {
      console.error("[endConversation] update conversation failed:", error.message);
      throw new Error("Could not save session summary.");
    }

    return { ok: true, stats, score, summary, summaryWarning };
  });

export const recordLogin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ userAgent: z.string().max(500).optional() }).parse)
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { error } = await supabase.from("login_history").insert({
      user_id: userId,
      user_agent: data.userAgent ?? null,
    });
    if (error) {
      console.error("[recordLogin] failed:", error.message);
      return { ok: false };
    }
    return { ok: true };
  });

export const listLoginHistory = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data, error } = await supabase
      .from("login_history")
      .select("id, signed_in_at, user_agent")
      .eq("user_id", userId)
      .order("signed_in_at", { ascending: false })
      .limit(30);

    if (error) {
      console.error("[listLoginHistory] failed:", error.message);
      throw new Error("Could not load sign-in history.");
    }
    return { logins: data ?? [] };
  });
