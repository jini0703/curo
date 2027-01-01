import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import {
  AlertCircle,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  Send,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { endConversation, getConversation, sendMessage } from "@/lib/curo/chat.functions";
import { invalidateConversationsCache } from "@/lib/curo/query-keys";
import { RobotAvatar, type RobotId, type RobotState } from "@/components/curo/RobotAvatar";
import { useVoiceLoop } from "@/hooks/use-voice-loop";

export const Route = createFileRoute("/_authenticated/chat/$conversationId")({
  head: () => ({ meta: [{ title: "CURO — Live conversation" }] }),
  component: ChatPage,
});

type Msg = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: string;
  requestId?: string;
  status?: "sending" | "failed";
  error?: string;
};

function ChatPage() {
  const { conversationId } = Route.useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const get = useServerFn(getConversation);
  const send = useServerFn(sendMessage);
  const end = useServerFn(endConversation);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["conv", conversationId],
    queryFn: () => get({ data: { id: conversationId } }),
    retry: 1,
  });

  const robot = (data?.conversation?.robot as RobotId) ?? "aria";

  const [messages, setMessages] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [pendingUser, setPendingUser] = useState("");
  const [pendingAssistant, setPendingAssistant] = useState("");
  const [thinking, setThinking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [ending, setEnding] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const mutedRef = useRef(muted);
  const sendingRef = useRef(false);
  const startedAtRef = useRef(Date.now());
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const seededForConvRef = useRef<string | null>(null);
  const greetedConvRef = useRef<string | null>(null);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  // Reset local state when switching conversations
  useEffect(() => {
    seededForConvRef.current = null;
    greetedConvRef.current = null;
    startedAtRef.current = Date.now();
    setMessages([]);
    setDraft("");
    setPendingUser("");
    setPendingAssistant("");
    setLastError(null);
    setThinking(false);
    setEnding(false);
  }, [conversationId]);

  // Seed messages once loaded for this conversation
  useEffect(() => {
    if (data?.messages && seededForConvRef.current !== conversationId) {
      seededForConvRef.current = conversationId;
      setMessages(data.messages as Msg[]);
    }
  }, [data?.messages, conversationId]);

  // Bridge ref so voice hook and send handler don't depend on declaration order
  const speakAndResumeRef = useRef<(reply: string, resumeVoice: boolean) => Promise<void>>(
    async () => {},
  );

  const transmitMessage = useCallback(
    async (
      rawText: string,
      opts?: { retryMessageId?: string; requestId?: string; resumeVoiceAfter?: boolean },
    ) => {
      const text = rawText.trim();
      if (!text || sendingRef.current || ending) return;

      sendingRef.current = true;
      setPendingUser("");
      setLastError(null);
      setThinking(true);

      const tempId = opts?.retryMessageId ?? crypto.randomUUID();
      const requestId = opts?.requestId ?? crypto.randomUUID();

      if (opts?.retryMessageId) {
        // Retry in place — reuse the exact same requestId so the server deduplicates
        // even if the previous HTTP response was lost after committing to Supabase.
        setMessages((prev) =>
          prev.map((m) =>
            m.id === tempId ? { ...m, requestId, status: "sending", error: undefined } : m,
          ),
        );
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: tempId,
            role: "user",
            content: text,
            created_at: new Date().toISOString(),
            requestId,
            status: "sending",
          },
        ]);
      }

      try {
        const res = await send({ data: { conversationId, userText: text, requestId } });
        setThinking(false);
        setPendingAssistant(res.reply);
        setMessages((prev) => {
          const resolvedUserId = res.userMessage?.id ?? tempId;
          const resolvedAssistantId = res.assistantMessage?.id ?? crypto.randomUUID();
          const updated = prev.map((m) =>
            m.id === tempId
              ? {
                  id: resolvedUserId,
                  role: "user" as const,
                  content: res.userMessage?.content ?? m.content,
                  created_at: res.userMessage?.created_at ?? m.created_at,
                  requestId,
                }
              : m,
          );
          if (updated.some((m) => m.id === resolvedAssistantId)) {
            return updated;
          }
          return [
            ...updated,
            {
              id: resolvedAssistantId,
              role: "assistant" as const,
              content: res.reply,
              created_at: res.assistantMessage?.created_at ?? new Date().toISOString(),
            },
          ];
        });

        await speakAndResumeRef.current(res.reply, Boolean(opts?.resumeVoiceAfter));
        setPendingAssistant("");
      } catch (e: unknown) {
        const message =
          e instanceof Error && e.message
            ? e.message
            : "The AI companion couldn't reply right now. Please retry.";
        setThinking(false);
        setPendingAssistant("");
        setLastError(message);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === tempId ? { ...m, requestId, status: "failed", error: message } : m,
          ),
        );
        toast.error(message);
      } finally {
        sendingRef.current = false;
      }
    },
    [conversationId, ending, send],
  );

  const handleVoiceUtterance = useCallback(
    (text: string) => {
      void transmitMessage(text, { resumeVoiceAfter: true });
    },
    [transmitMessage],
  );

  const voice = useVoiceLoop({
    robot,
    onUserUtterance: handleVoiceUtterance,
    onPartial: (t) => setPendingUser(t),
  });

  useEffect(() => {
    speakAndResumeRef.current = async (reply: string, resumeVoice: boolean) => {
      if (!mutedRef.current) {
        await voice.speak(reply);
      }
      if (resumeVoice && voice.supported && !voice.micError) {
        voice.startListening();
      }
    };
  }, [voice]);

  // Speak opening greeting once per conversation when loaded
  useEffect(() => {
    if (!data || messages.length === 0 || greetedConvRef.current === conversationId) return;
    greetedConvRef.current = conversationId;

    const last = messages[messages.length - 1];
    if (last?.role === "assistant" && messages.length === 1 && !mutedRef.current) {
      voice.speak(last.content).then(() => {
        if (voice.supported && !voice.micError) {
          voice.startListening();
        }
      });
    } else if (voice.supported && !voice.micError) {
      voice.startListening();
    }
  }, [data, messages, conversationId, voice]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, pendingUser, pendingAssistant, thinking]);

  const handleTextSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || thinking || ending) return;
    voice.stopListening();
    voice.cancelSpeech();
    setDraft("");
    await transmitMessage(text, { resumeVoiceAfter: false });
  };

  const handleDismissFailed = (id: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== id));
    setLastError(null);
  };

  const toggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      if (next) voice.cancelSpeech();
      return next;
    });
  };

  const hangUp = async () => {
    if (ending) return;
    setEnding(true);
    voice.stopListening();
    voice.cancelSpeech();
    const duration = Math.round((Date.now() - startedAtRef.current) / 1000);
    try {
      const res = await end({ data: { id: conversationId, durationS: duration } });
      if (res?.score != null) {
        toast.success(`Session score: ${res.score}/100`, {
          description: `Words ${res.stats?.wordCount} · ${res.stats?.wpm} wpm · ${res.stats?.fillerCount} filler words`,
        });
      } else if (res?.summaryWarning) {
        toast.info("Session saved to history", {
          description: res.summaryWarning,
        });
      } else {
        toast.success("Session saved to history.");
      }
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Could not save session summary.");
    } finally {
      void invalidateConversationsCache(qc).catch(() => {});
      navigate({ to: "/history" });
    }
  };

  const state: RobotState = lastError
    ? "error"
    : thinking
      ? "thinking"
      : voice.speaking
        ? "speaking"
        : voice.listening
          ? "listening"
          : "idle";

  const liveTitle = useMemo(() => data?.conversation?.title ?? "Conversation", [data]);

  if (isLoading) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center text-white/75">
        Loading your conversation…
      </main>
    );
  }

  if (isError || !data?.conversation) {
    return (
      <main className="mx-auto max-w-xl px-5 py-16">
        <div className="glass-strong rounded-3xl p-8 text-center space-y-4">
          <AlertCircle className="size-10 mx-auto text-rose-300" />
          <h1 className="font-display text-2xl font-bold">Conversation unavailable</h1>
          <p className="text-sm text-white/75">
            {error instanceof Error
              ? error.message
              : "This conversation could not be found or you don't have access to it."}
          </p>
          <div className="flex flex-wrap justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => refetch()}
              className="rounded-full glass px-5 py-2 text-sm hover:bg-white/10"
            >
              Try again
            </button>
            <Link
              to="/history"
              className="rounded-full gradient-curo px-5 py-2 text-sm font-medium text-white shadow-glow"
            >
              Back to history
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl px-4 md:px-6 py-5 md:py-6 grid lg:grid-cols-[1.05fr_1fr] gap-5 md:gap-6">
      {/* Robot stage */}
      <section className="glass-strong rounded-3xl p-5 md:p-7 flex flex-col items-center justify-between min-h-[54vh] lg:min-h-[72vh]">
        <div className="w-full flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs uppercase tracking-widest text-white/65">
              {data.conversation.mode}
            </div>
            <h1 className="font-display text-lg sm:text-xl font-semibold truncate">{liveTitle}</h1>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={toggleMute}
              aria-label={muted ? "Unmute robot voice" : "Mute robot voice"}
              aria-pressed={muted}
              className="rounded-full glass px-3 py-2 text-xs sm:text-sm flex items-center gap-1.5 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
              title={muted ? "Unmute robot" : "Mute robot"}
            >
              {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
              <span>{muted ? "Muted" : "Voice on"}</span>
            </button>
            <button
              type="button"
              onClick={hangUp}
              disabled={ending}
              className="rounded-full bg-red-500/85 hover:bg-red-500 text-white px-3.5 sm:px-4 py-2 text-xs sm:text-sm font-medium flex items-center gap-1.5 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
            >
              <PhoneOff className="size-4" /> {ending ? "Ending…" : "End"}
            </button>
          </div>
        </div>

        <div className="my-5 sm:my-7">
          <div className="hidden sm:block">
            <RobotAvatar robot={robot} state={state} size={250} />
          </div>
          <div className="sm:hidden">
            <RobotAvatar robot={robot} state={state} size={196} />
          </div>
        </div>

        <div className="w-full text-center min-h-[56px] px-2" aria-live="polite">
          <AnimatePresence mode="wait">
            {lastError && (
              <motion.div
                key="chat-error"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                role="alert"
                className="mx-auto max-w-md rounded-2xl bg-rose-950/80 border border-rose-400/45 px-4 py-2.5 text-xs sm:text-sm text-rose-100"
              >
                {lastError}
              </motion.div>
            )}
            {!lastError && pendingAssistant && (
              <motion.div
                key="assistant-live"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="text-white/95 text-sm sm:text-base md:text-lg"
              >
                {pendingAssistant}
              </motion.div>
            )}
            {!lastError && !pendingAssistant && pendingUser && (
              <motion.div
                key="user-live"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="text-cyan-200/95 italic text-sm sm:text-base"
              >
                “{pendingUser}”
              </motion.div>
            )}
            {!lastError && !pendingAssistant && !pendingUser && (
              <motion.div
                key="hint"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="text-white/70 text-sm"
              >
                {voice.micError
                  ? voice.micError.message
                  : !voice.supported
                    ? "Voice input isn't supported here — type your message in the chat panel."
                    : state === "speaking"
                      ? `${robot === "aria" ? "ARIA" : "LEO"} is speaking…`
                      : state === "thinking"
                        ? `${robot === "aria" ? "ARIA" : "LEO"} is thinking…`
                        : state === "listening"
                          ? "Go ahead, I'm listening."
                          : "Tap the mic to speak, or type a message."}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="mt-5 flex flex-col items-center gap-2">
          {voice.supported ? (
            voice.listening ? (
              <button
                type="button"
                onClick={voice.stopListening}
                disabled={thinking || ending}
                aria-label="Pause microphone"
                className="size-15 sm:size-16 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center transition disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-200"
                title="Pause mic"
              >
                <MicOff className="size-6" />
              </button>
            ) : (
              <button
                type="button"
                onClick={voice.startListening}
                disabled={thinking || ending}
                aria-label="Start microphone"
                className="size-15 sm:size-16 rounded-full gradient-curo flex items-center justify-center shadow-glow animate-pulse-glow disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
                title="Start mic"
              >
                <Mic className="size-7 text-white" />
              </button>
            )
          ) : (
            <div className="text-xs text-white/60 rounded-full glass px-3.5 py-1.5">
              Text chat mode active
            </div>
          )}
          {voice.supported && (
            <span className="text-[11px] text-white/55">
              {voice.listening ? "Tap to pause mic" : "Tap to speak"}
            </span>
          )}
        </div>
      </section>

      {/* Transcript + Text Fallback Input */}
      <section className="glass rounded-3xl p-4 sm:p-5 flex flex-col h-[60vh] lg:h-[72vh]">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-xs uppercase tracking-widest text-white/65">Live transcript</h2>
          <span className="text-[11px] text-white/55">
            {messages.filter((m) => m.role !== "system").length} messages
          </span>
        </div>

        <div className="flex-1 overflow-y-auto pr-1.5 space-y-3">
          {messages.map((m) => (
            <div key={m.id}>
              <Bubble
                role={m.role}
                robot={robot}
                ghost={m.status === "sending"}
                failed={m.status === "failed"}
              >
                {m.content}
              </Bubble>
              {m.status === "failed" && (
                <div className="mt-1.5 flex items-center justify-end gap-2 pr-10">
                  <span className="text-[11px] text-rose-200">Failed to send</span>
                  <button
                    type="button"
                    disabled={thinking || ending}
                    onClick={() =>
                      void transmitMessage(m.content, {
                        retryMessageId: m.id,
                        requestId: m.requestId,
                        resumeVoiceAfter: false,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-full bg-rose-500/25 hover:bg-rose-500/40 border border-rose-300/40 px-2.5 py-1 text-[11px] text-rose-100 font-medium disabled:opacity-50"
                  >
                    <RefreshCw className="size-3" /> Retry
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDismissFailed(m.id)}
                    aria-label="Dismiss failed message"
                    className="inline-flex items-center rounded-full glass p-1 text-white/65 hover:text-white"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}
            </div>
          ))}
          {pendingUser && (
            <Bubble role="user" robot={robot} ghost>
              {pendingUser}
            </Bubble>
          )}
          {thinking && (
            <Bubble role="assistant" robot={robot} ghost>
              Thinking…
            </Bubble>
          )}
          <div ref={transcriptEndRef} />
        </div>

        {/* Always-available text input fallback */}
        <form onSubmit={handleTextSubmit} className="mt-3 pt-3 border-t border-white/10 flex gap-2">
          <label htmlFor="chat-text-input" className="sr-only">
            Type a message to {robot === "aria" ? "ARIA" : "LEO"}
          </label>
          <input
            id="chat-text-input"
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={thinking || ending}
            maxLength={4000}
            placeholder={`Type a message to ${robot === "aria" ? "ARIA" : "LEO"}…`}
            className="flex-1 min-w-0 rounded-2xl glass px-4 py-2.5 text-sm text-white placeholder:text-white/45 outline-none focus:ring-2 focus:ring-pink-300/70 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!draft.trim() || thinking || ending}
            aria-label="Send message"
            className="rounded-2xl gradient-curo px-4 py-2.5 text-sm font-medium text-white shadow-glow flex items-center gap-1.5 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-200"
          >
            <Send className="size-4" />
            <span className="hidden sm:inline">Send</span>
          </button>
        </form>
      </section>
    </main>
  );
}

function Bubble({
  role,
  robot,
  ghost,
  failed,
  children,
}: {
  role: "user" | "assistant" | "system";
  robot: RobotId;
  ghost?: boolean;
  failed?: boolean;
  children: React.ReactNode;
}) {
  if (role === "system") return null;
  const isUser = role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"} gap-2`}>
      {!isUser && (
        <div className="text-[10px] text-white/60 mt-2 w-10 sm:w-12 text-right shrink-0">
          {robot === "aria" ? "ARIA" : "LEO"}
        </div>
      )}
      <div
        className={`max-w-[82%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed break-words ${
          failed
            ? "bg-rose-950/80 border border-rose-400/50 text-rose-100"
            : isUser
              ? "gradient-curo text-white shadow-glow"
              : "glass text-white/95"
        } ${ghost ? "opacity-70 italic" : ""}`}
      >
        {children}
      </div>
      {isUser && <div className="text-[10px] text-white/60 mt-2 w-7 sm:w-8 shrink-0">You</div>}
    </div>
  );
}
