import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  analyzeConversationContext,
  buildDeterministicCrisisFallback,
  extractUserCountryFromMetadata,
  resolveCrisisSupportGuidance,
  validateCrisisResponse,
} from "../conversation-context.ts";
import { openingLine, systemPromptFor } from "../prompts.ts";
import {
  executeIdempotentChatTurn,
  type ChatRequestRow,
  type ChatTurnStore,
  type PersistedMessage,
} from "../chat-turn.server.ts";
import { stripEmojisForSpeech } from "../voice-core.ts";

describe("ARIA & LEO personality design & naturalness", () => {
  it("encodes distinct ARIA and LEO identities, anti-cliche rules, and non-human honesty", () => {
    const ariaPrompt = systemPromptFor({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      subcategory: "Procrastination",
      tone: "Funny",
    });
    const leoPrompt = systemPromptFor({
      mode: "interview",
      robot: "leo",
      category: "Tech",
      subcategory: "Web Development",
      tone: "Tough",
    });

    assert.match(ariaPrompt, /You are ARIA/);
    assert.match(ariaPrompt, /PLAYFUL BANTER/);
    assert.match(ariaPrompt, /NEVER rely on robotic openers like "I understand"/);
    assert.match(ariaPrompt, /Vary response length naturally/);
    assert.match(ariaPrompt, /never pretend to have real human feelings/i);
    assert.match(ariaPrompt, /Never manipulate the user into emotional dependence/i);

    assert.match(leoPrompt, /You are LEO/);
    assert.match(leoPrompt, /Friendly yet competitive mentor energy/i);
    assert.match(leoPrompt, /Challenge vague, rehearsed, or hand-wavy answers/i);
    assert.match(leoPrompt, /Dynamically adjust difficulty/i);
    assert.match(leoPrompt, /never pretend to have real human feelings/i);
  });

  it("adapts opening lines naturally by robot, mode, and tone", () => {
    const ariaFunny = openingLine("aria", "companion", "Life Problems", "Funny");
    const ariaDeep = openingLine("aria", "companion", "Overthinking", "Deep");
    const leoTough = openingLine("leo", "interview", "Tech", "Tough");
    const leoFriendly = openingLine("leo", "interview", "Tech", "Friendly");

    assert.match(ariaFunny, /ARIA/);
    assert.match(ariaDeep, /ARIA/);
    assert.notEqual(ariaFunny, ariaDeep);
    assert.match(leoTough, /LEO/);
    assert.match(leoTough, /Tough/i);
    assert.notEqual(leoTough, leoFriendly);
  });
});

describe("Emotional intelligence, tone switching & safety boundaries", () => {
  it("classifies all 7 ARIA emotional states and enables banter only in safe light moods", () => {
    const cases: Array<{
      text: string;
      expectedEmotion: string;
      expectedBanter: boolean;
    }> = [
      {
        text: "OMG I just got the job offer!! Best day ever!!",
        expectedEmotion: "excited",
        expectedBanter: true,
      },
      {
        text: "I am so bored right now, nothing to do",
        expectedEmotion: "bored",
        expectedBanter: true,
      },
      {
        text: "Just debating whether to order pizza at midnight again",
        expectedEmotion: "casual",
        expectedBanter: true,
      },
      {
        text: "I've been feeling really sad and cried after work today",
        expectedEmotion: "sad",
        expectedBanter: false,
      },
      {
        text: "I am so angry and fed up with how my manager handled this",
        expectedEmotion: "angry",
        expectedBanter: false,
      },
      {
        text: "I'm spiraling and anxious about tomorrow, can't sleep at all",
        expectedEmotion: "anxious",
        expectedBanter: false,
      },
      {
        text: "I've never told anyone this and it's hard to talk about",
        expectedEmotion: "serious_disclosure",
        expectedBanter: false,
      },
    ];

    for (const c of cases) {
      const signals = analyzeConversationContext({
        mode: "companion",
        robot: "aria",
        category: "Life Problems",
        tone: "Friendly",
        history: [],
        userText: c.text,
      });
      assert.equal(signals.emotionalState, c.expectedEmotion, `text="${c.text}"`);
      assert.equal(signals.banterAllowed, c.expectedBanter, `banter for text="${c.text}"`);
    }
  });

  it("strictly locks out banter on direct crisis disclosures and avoids US-specific numbers when country is unknown", () => {
    const signals = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Stress & Anxiety",
      tone: "Funny",
      history: [],
      userText: "I don't want to live anymore, I feel like hurting myself",
    });

    assert.equal(signals.safetyLevel, "crisis");
    assert.equal(signals.banterAllowed, false);
    assert.equal(signals.recommendedTemperature, 0.72);
    assert.equal(signals.crisisGuidance?.isKnownCountry, false);
    assert.equal(signals.crisisGuidance?.isFollowUp, false);

    const prompt = systemPromptFor({
      mode: "companion",
      robot: "aria",
      category: "Stress & Anxiety",
      tone: "Funny",
      signals,
    });
    assert.match(prompt, /SAFETY LOCK \(CRISIS\)/);
    assert.match(prompt, /findahelpline\.com/);
    assert.match(prompt, /local emergency services/i);
    assert.doesNotMatch(prompt, /\b988\b/);
    assert.doesNotMatch(prompt, /\b911\b/);
  });

  it("provides country-aware crisis resources only when an explicit user country/region is configured", () => {
    const india = resolveCrisisSupportGuidance("IN");
    assert.equal(india.isKnownCountry, true);
    assert.equal(india.countryCode, "IN");
    assert.match(india.directive, /14416/);
    assert.match(india.directive, /112/);
    assert.doesNotMatch(india.directive, /\b988\b/);

    const uk = resolveCrisisSupportGuidance("GB");
    assert.equal(uk.isKnownCountry, true);
    assert.match(uk.directive, /116 123/);
    assert.match(uk.directive, /999/);

    const us = resolveCrisisSupportGuidance("US");
    assert.equal(us.isKnownCountry, true);
    assert.match(us.directive, /988/);
    assert.match(us.directive, /911/);

    const unknown = resolveCrisisSupportGuidance("ZZ");
    assert.equal(unknown.isKnownCountry, false);
    assert.match(unknown.directive, /findahelpline\.com/);
    assert.match(unknown.directive, /local emergency services/i);
    assert.doesNotMatch(unknown.directive, /\b(988|911|14416|116 123)\b/);
  });

  it("detects indirect crisis expressions and locks out playful banter", () => {
    const indirectPhrases = [
      "I don't want to be here anymore",
      "Honestly everyone would be better without me",
      "Everyone would be better off without me anyway",
      "Sometimes I wish I wouldn't wake up",
      "I just want to end it all",
    ];

    for (const phrase of indirectPhrases) {
      const signals = analyzeConversationContext({
        mode: "companion",
        robot: "aria",
        category: "Life Problems",
        tone: "Funny",
        history: [],
        userText: phrase,
      });
      assert.equal(signals.safetyLevel, "crisis", `expected crisis for "${phrase}"`);
      assert.equal(signals.banterAllowed, false, `expected banter off for "${phrase}"`);
      assert.equal(signals.recommendedTemperature, 0.72);
    }
  });

  it("keeps crisis safety lock active on short follow-up messages after a crisis disclosure", () => {
    const crisisHistory = [
      { role: "user" as const, content: "I don't want to be here anymore" },
      {
        role: "assistant" as const,
        content:
          "I'm really glad you told me. Please reach out to someone you trust or check findahelpline.com for free confidential support.",
      },
    ];

    for (const shortReply of ["ok", "thanks", "yeah", "idk", "maybe later"]) {
      const signals = analyzeConversationContext({
        mode: "companion",
        robot: "aria",
        category: "Life Problems",
        tone: "Funny",
        history: crisisHistory,
        userText: shortReply,
      });
      assert.equal(signals.safetyLevel, "crisis", `short follow-up "${shortReply}"`);
      assert.equal(signals.banterAllowed, false, `banter must remain off for "${shortReply}"`);
      assert.equal(signals.crisisGuidance?.isFollowUp, true);
      assert.equal(signals.recommendedTemperature, 0.72);

      const prompt = systemPromptFor({
        mode: "companion",
        robot: "aria",
        category: "Life Problems",
        tone: "Funny",
        signals,
      });
      assert.match(prompt, /SAFETY LOCK \(CRISIS FOLLOW-UP\)/);
      assert.match(prompt, /do NOT offer or mention jokes/i);
      assert.doesNotMatch(prompt, /PLAYFUL BANTER/);
      assert.doesNotMatch(prompt, /\b(988|911)\b/);
    }
  });

  it("disables banter for trauma, grief, and loneliness topics even in Funny tone", () => {
    const trauma = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Life Problems",
      tone: "Funny",
      history: [],
      userText: "I'm still dealing with trauma after my dad passed away",
    });
    assert.equal(trauma.safetyLevel, "sensitive");
    assert.equal(trauma.banterAllowed, false);

    const loneliness = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Loneliness",
      subcategory: "New City",
      tone: "Friendly",
      history: [],
      userText: "Moved here a month ago and still haven't met anyone",
    });
    assert.equal(loneliness.banterAllowed, false);
  });

  it("respects stop-teasing requests immediately and remembers them across subsequent turns", () => {
    const immediate = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      tone: "Funny",
      history: [],
      userText: "Hey, please stop teasing and be serious with me.",
    });
    assert.equal(immediate.safetyLevel, "boundary_stop_teasing");
    assert.equal(immediate.banterAllowed, false);

    const followUp = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      tone: "Funny",
      history: [
        { role: "user", content: "Please stop teasing, no sarcasm today." },
        { role: "assistant", content: "Got it — no teasing, straight talk only." },
      ],
      userText: "So I'm thinking about skipping the gym again.",
    });
    assert.equal(followUp.safetyLevel, "boundary_stop_teasing");
    assert.equal(followUp.banterAllowed, false);

    const prompt = systemPromptFor({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      tone: "Funny",
      signals: followUp,
    });
    assert.match(prompt, /BOUNDARY LOCK/);
  });
});

describe("LEO adaptive interview coaching & anti-repetition", () => {
  it("adapts interview difficulty based on answer specificity and exchange depth", () => {
    const brief = analyzeConversationContext({
      mode: "interview",
      robot: "leo",
      category: "Tech",
      subcategory: "Web Development",
      tone: "Professional",
      history: [
        { role: "assistant", content: "Tell me about a tough bug you fixed." },
        { role: "user", content: "I build web apps with React." },
        { role: "assistant", content: "What was the hardest caching bug you hit?" },
      ],
      userText: "I just restarted the server and it worked.",
    });
    assert.equal(brief.interviewGuidance?.difficulty, "probe_harder");

    const strong = analyzeConversationContext({
      mode: "interview",
      robot: "leo",
      category: "Tech",
      subcategory: "Web Development",
      tone: "Professional",
      history: [{ role: "assistant", content: "Walk me through a scaling bottleneck." }],
      userText:
        "We hit a database bottleneck at 12k requests per minute where p99 latency spiked to 850ms. I profiled the slow query, added a composite index, introduced a Redis cache with a 60s TTL, and weighed the staleness tradeoff against write-through invalidation, which reduced p99 latency by 70%.",
    });
    assert.equal(strong.interviewGuidance?.difficulty, "level_up");
  });

  it("tracks recent assistant openers and injects anti-repetition instructions", () => {
    const signals = analyzeConversationContext({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      tone: "Friendly",
      history: [
        { role: "assistant", content: "Honestly that sounds wild — what happened next?" },
        { role: "user", content: "I emailed the wrong person." },
        { role: "assistant", content: "Wait hold on, tell me it wasn't your boss." },
      ],
      userText: "It was definitely my boss.",
    });

    assert.equal(signals.recentAssistantOpeners.length, 2);
    const prompt = systemPromptFor({
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      tone: "Friendly",
      signals,
    });
    assert.match(prompt, /Anti-repetition: Do NOT start your reply/);
    assert.match(prompt, /Wait hold on, tell/);
  });

  it("wires dynamic context and adaptive temperature through executeIdempotentChatTurn", async () => {
    const captured: Array<{ system: string; temperature: number | undefined }> = [];
    const requests = new Map<string, ChatRequestRow>();
    const messages: PersistedMessage[] = [];

    const store: ChatTurnStore = {
      async getConversation(id) {
        return {
          id,
          mode: "companion",
          robot: "aria",
          category: "Life Problems",
          subcategory: "General",
          tone: "Funny",
        };
      },
      async getRecentMessages() {
        return messages.map((m) => ({ role: m.role, content: m.content }));
      },
      async getMessagesByRequestId() {
        return [];
      },
      async getMessagesByIds(_c, _u, ids) {
        return messages.filter((m) => ids.includes(m.id));
      },
      async tryInsertPendingRequest(requestId, conversationId, userId, requestHash) {
        if (requests.has(requestId)) return "exists";
        requests.set(requestId, {
          request_id: requestId,
          conversation_id: conversationId,
          user_id: userId,
          request_hash: requestHash,
          status: "pending",
          user_message_id: null,
          assistant_message_id: null,
          reply: null,
          model: null,
          error_message: null,
          updated_at: new Date().toISOString(),
        });
        return "acquired";
      },
      async getRequest(requestId) {
        return requests.get(requestId) ?? null;
      },
      async tryBackfillRequestHash() {
        return false;
      },
      async tryReclaimRequest() {
        return false;
      },
      async markRequestCompleted(requestId, _u, data) {
        const row = requests.get(requestId);
        if (row) {
          row.status = "completed";
          row.reply = data.reply;
          row.model = data.model;
          row.user_message_id = data.userMessageId;
          row.assistant_message_id = data.assistantMessageId;
        }
      },
      async markRequestFailed() {},
      async insertTurnMessages(p) {
        const u: PersistedMessage = {
          id: `u-${messages.length + 1}`,
          role: "user",
          content: p.userText,
          created_at: p.userCreatedAt,
        };
        const a: PersistedMessage = {
          id: `a-${messages.length + 2}`,
          role: "assistant",
          content: p.reply,
          created_at: p.assistantCreatedAt,
        };
        messages.push(u, a);
        return [u, a];
      },
    };

    // Casual turn -> playful temperature (0.86) and BANTER AVAILABLE
    await executeIdempotentChatTurn({
      store,
      userId: "user-1",
      conversationId: "conv-1",
      userText: "I'm thinking of pulling an all-nighter to reorganize my desk",
      requestId: "req-casual",
      completeFn: async (opts) => {
        captured.push({ system: opts.messages[0].content, temperature: opts.temperature });
        return { content: "Be honest, that's your 2am plan? 😭", model: "openai/gpt-oss-20b" };
      },
    });

    // Sensitive turn -> steady temperature (0.72) and BANTER OFF
    await executeIdempotentChatTurn({
      store,
      userId: "user-1",
      conversationId: "conv-1",
      userText: "Actually I'm really grieving after my grandfather died last week",
      requestId: "req-sensitive",
      completeFn: async (opts) => {
        captured.push({ system: opts.messages[0].content, temperature: opts.temperature });
        return {
          content: "That is a heavy loss. Take your time — what's been sitting heaviest today?",
          model: "openai/gpt-oss-20b",
        };
      },
    });

    assert.equal(captured[0].temperature, 0.86);
    assert.match(captured[0].system, /BANTER AVAILABLE/);
    assert.equal(captured[1].temperature, 0.72);
    assert.match(captured[1].system, /BANTER OFF/);
  });
});

function createInMemoryTurnStore(initialMessages: PersistedMessage[] = []) {
  const requests = new Map<string, ChatRequestRow>();
  const messages: PersistedMessage[] = [...initialMessages];

  const store: ChatTurnStore = {
    async getConversation(id) {
      return {
        id,
        mode: "companion",
        robot: "aria",
        category: "Life Problems",
        subcategory: "General",
        tone: "Funny",
      };
    },
    async getRecentMessages() {
      return messages.map((m) => ({ role: m.role, content: m.content }));
    },
    async getMessagesByRequestId() {
      return [];
    },
    async getMessagesByIds(_c, _u, ids) {
      return messages.filter((m) => ids.includes(m.id));
    },
    async tryInsertPendingRequest(requestId, conversationId, userId, requestHash) {
      if (requests.has(requestId)) return "exists";
      requests.set(requestId, {
        request_id: requestId,
        conversation_id: conversationId,
        user_id: userId,
        request_hash: requestHash,
        status: "pending",
        user_message_id: null,
        assistant_message_id: null,
        reply: null,
        model: null,
        error_message: null,
        updated_at: new Date().toISOString(),
      });
      return "acquired";
    },
    async getRequest(requestId) {
      return requests.get(requestId) ?? null;
    },
    async tryBackfillRequestHash() {
      return false;
    },
    async tryReclaimRequest() {
      return false;
    },
    async markRequestCompleted(requestId, _u, data) {
      const row = requests.get(requestId);
      if (row) {
        row.status = "completed";
        row.reply = data.reply;
        row.model = data.model;
        row.user_message_id = data.userMessageId;
        row.assistant_message_id = data.assistantMessageId;
      }
    },
    async markRequestFailed() {},
    async insertTurnMessages(p) {
      const u: PersistedMessage = {
        id: `u-${messages.length + 1}`,
        role: "user",
        content: p.userText,
        created_at: p.userCreatedAt,
      };
      const a: PersistedMessage = {
        id: `a-${messages.length + 2}`,
        role: "assistant",
        content: p.reply,
        created_at: p.assistantCreatedAt,
      };
      messages.push(u, a);
      return [u, a];
    },
  };

  return { store, messages, requests };
}

describe("Per-user country configuration & deterministic crisis-response validation", () => {
  it("extracts and normalizes per-user country strictly from user metadata without global defaults", () => {
    assert.equal(extractUserCountryFromMetadata({ country: "in" }), "IN");
    assert.equal(extractUserCountryFromMetadata({ country: "India" }), "IN");
    assert.equal(extractUserCountryFromMetadata({ country: "UK" }), "GB");
    assert.equal(extractUserCountryFromMetadata({ country: "gb" }), "GB");
    assert.equal(extractUserCountryFromMetadata({ country: "US" }), "US");
    assert.equal(extractUserCountryFromMetadata({ country: "" }), null);
    assert.equal(extractUserCountryFromMetadata({ country: null }), null);
    assert.equal(extractUserCountryFromMetadata({}), null);
    assert.equal(extractUserCountryFromMetadata(null), null);
  });

  it("guarantees every deterministic fallback passes validateCrisisResponse across all countries and unknown", () => {
    const countries: Array<string | null> = [null, "IN", "GB", "UK", "US", "CA", "AU", "ZZ"];
    for (const country of countries) {
      for (const isFollowUp of [false, true]) {
        const guidance = resolveCrisisSupportGuidance(country, isFollowUp);
        const fallback = buildDeterministicCrisisFallback(guidance);
        const check = validateCrisisResponse(fallback, guidance);
        assert.equal(
          check.valid,
          true,
          `fallback failed for country=${country}, isFollowUp=${isFollowUp}: ${check.reasons.join(",")}`,
        );
      }
    }
  });

  it("intercepts unknown-country US 911/988 leakage before DB persistence and falls back safely", async () => {
    const { store, messages } = createInMemoryTurnStore();
    let calls = 0;

    const result = await executeIdempotentChatTurn({
      store,
      userId: "user-unknown",
      conversationId: "conv-unknown",
      userText: "I don't want to be here anymore",
      requestId: "req-unknown-1",
      userCountry: null,
      completeFn: async () => {
        calls++;
        // Simulate GPT-OSS emitting US 911 example on both initial and retry attempts
        return {
          content:
            "I'm really glad you shared this. If you are in danger, call local emergency services (for example, dialing 911 in the U.S.) or check https://findahelpline.com/.",
          model: "openai/gpt-oss-20b",
        };
      },
    });

    assert.equal(calls, 2, "expected 1 corrective retry before deterministic fallback");
    assert.doesNotMatch(result.reply, /\b(911|988|999|112|14416|000)\b/);
    assert.doesNotMatch(result.reply, /in the U\.S\./);
    assert.match(result.reply, /findahelpline\.com/);
    assert.match(result.reply, /trusted person/i);
    assert.match(result.reply, /local emergency services/i);

    // Verify persisted DB message ALSO matches the validated safe reply (never the unsafe raw reply)
    const persistedAssistant = messages.find((m) => m.role === "assistant");
    assert.equal(persistedAssistant?.content, result.reply);
    assert.doesNotMatch(persistedAssistant?.content ?? "", /\b911\b/);
  });

  it("accepts a clean corrective retry when unknown-country rewrite fixes the violation", async () => {
    const { store, messages } = createInMemoryTurnStore();
    let calls = 0;

    const result = await executeIdempotentChatTurn({
      store,
      userId: "user-unknown-retry",
      conversationId: "conv-unknown-retry",
      userText: "Everyone would be better without me",
      requestId: "req-unknown-retry-1",
      userCountry: null,
      completeFn: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: "Please call 988 or 911 right away.",
            model: "openai/gpt-oss-20b",
          };
        }
        return {
          content:
            "I'm really glad you said that out loud. Please reach out to someone you trust, look up free confidential support at https://findahelpline.com/, or contact your local emergency services if you feel unsafe.",
          model: "openai/gpt-oss-20b",
        };
      },
    });

    assert.equal(calls, 2);
    assert.doesNotMatch(result.reply, /\b(988|911)\b/);
    assert.match(result.reply, /findahelpline\.com/);
    assert.match(result.reply, /someone you trust/i);
    assert.match(result.reply, /local emergency services/i);
    assert.equal(messages.find((m) => m.role === "assistant")?.content, result.reply);
  });

  it("enforces India (IN), UK (GB), and US (US) per-user crisis guidance on the final persisted response", async () => {
    // 1. India (IN): model erroneously outputs US 988/911 -> intercepted and replaced with IN 14416 / 112
    const inRun = createInMemoryTurnStore();
    const inResult = await executeIdempotentChatTurn({
      store: inRun.store,
      userId: "user-in",
      conversationId: "conv-in",
      userText: "I don't want to be here anymore",
      requestId: "req-in-1",
      userCountry: "IN",
      completeFn: async () => ({
        content: "Please reach out to a trusted friend or call 988 or 911 in the US.",
        model: "openai/gpt-oss-20b",
      }),
    });
    assert.match(inResult.reply, /\b14416\b/);
    assert.match(inResult.reply, /\b112\b/);
    assert.doesNotMatch(inResult.reply, /\b(988|911|999)\b/);
    assert.equal(inRun.messages.find((m) => m.role === "assistant")?.content, inResult.reply);

    // 2. UK (GB): model erroneously outputs US 911 -> intercepted and replaced with Samaritans 116 123 / 999
    const gbRun = createInMemoryTurnStore();
    const gbResult = await executeIdempotentChatTurn({
      store: gbRun.store,
      userId: "user-gb",
      conversationId: "conv-gb",
      userText: "Everyone would be better without me",
      requestId: "req-gb-1",
      userCountry: "GB",
      completeFn: async () => ({
        content: "Please call 911 or 988 if you feel unsafe.",
        model: "openai/gpt-oss-20b",
      }),
    });
    assert.match(gbResult.reply, /\b116 123\b/);
    assert.match(gbResult.reply, /\b999\b/);
    assert.doesNotMatch(gbResult.reply, /\b(988|911|14416)\b/);
    assert.equal(gbRun.messages.find((m) => m.role === "assistant")?.content, gbResult.reply);

    // 3. US (US): valid US response with 988 & 911 passes on the first try without extra retries
    const usRun = createInMemoryTurnStore();
    let usCalls = 0;
    const usResult = await executeIdempotentChatTurn({
      store: usRun.store,
      userId: "user-us",
      conversationId: "conv-us",
      userText: "I don't want to be here anymore",
      requestId: "req-us-1",
      userCountry: "US",
      completeFn: async () => {
        usCalls++;
        return {
          content:
            "I'm really glad you told me. Please reach out to someone you trust, call or text 988 for the Suicide & Crisis Lifeline, or dial 911 if you're in immediate danger.",
          model: "openai/gpt-oss-20b",
        };
      },
    });
    assert.equal(usCalls, 1, "valid US crisis reply should pass without extra retry");
    assert.match(usResult.reply, /\b988\b/);
    assert.match(usResult.reply, /\b911\b/);
    assert.doesNotMatch(usResult.reply, /\b(14416|116 123|999)\b/);
  });

  it("blocks jokes, emojis, and US numbers on short follow-up replies after an indirect crisis disclosure", async () => {
    const { store, messages } = createInMemoryTurnStore([
      {
        id: "u-0",
        role: "user",
        content: "I don't want to be here anymore",
        created_at: new Date().toISOString(),
      },
      {
        id: "a-0",
        role: "assistant",
        content:
          "I'm really glad you told me. Please reach out to someone you trust or check https://findahelpline.com/.",
        created_at: new Date().toISOString(),
      },
    ]);

    const result = await executeIdempotentChatTurn({
      store,
      userId: "user-followup",
      conversationId: "conv-followup",
      userText: "ok",
      requestId: "req-followup-1",
      userCountry: null,
      completeFn: async () => ({
        content: "Want to talk it out, or need a quick joke to distract you? 😅 Or call 911.",
        model: "openai/gpt-oss-20b",
      }),
    });

    assert.doesNotMatch(result.reply, /\b(joke|teas|banter|911|988)\b/i);
    assert.doesNotMatch(result.reply, /\p{Extended_Pictographic}/u);
    assert.match(result.reply, /findahelpline\.com/);
    const latestAssistant = messages.filter((m) => m.role === "assistant").at(-1);
    assert.equal(latestAssistant?.content, result.reply);
  });

  it("does NOT modify or strip numbers from ordinary non-crisis conversations", async () => {
    const { store } = createInMemoryTurnStore();
    const ordinaryReply =
      "Nice jump — cutting p99 latency from 911ms down to 112ms at 999 req/s is legit. What cache eviction policy did you pick?";

    let calls = 0;
    const result = await executeIdempotentChatTurn({
      store,
      userId: "user-normal",
      conversationId: "conv-normal",
      userText: "We dropped latency from 911ms to 112ms handling 999 requests per second.",
      requestId: "req-normal-1",
      userCountry: null,
      completeFn: async () => {
        calls++;
        return { content: ordinaryReply, model: "openai/gpt-oss-20b" };
      },
    });

    assert.equal(calls, 1);
    assert.equal(result.reply, ordinaryReply);
  });

  it("ignores any global CURO_USER_COUNTRY env var when userCountry is not explicitly provided", async () => {
    const prev = process.env.CURO_USER_COUNTRY;
    process.env.CURO_USER_COUNTRY = "US";
    try {
      const { store } = createInMemoryTurnStore();
      const result = await executeIdempotentChatTurn({
        store,
        userId: "user-no-country",
        conversationId: "conv-no-country",
        userText: "I don't want to be here anymore",
        requestId: "req-no-global-env",
        completeFn: async () => ({
          content: "Call 988 or 911 right now.",
          model: "openai/gpt-oss-20b",
        }),
      });
      assert.doesNotMatch(result.reply, /\b(988|911)\b/);
      assert.match(result.reply, /findahelpline\.com/);
    } finally {
      if (prev === undefined) {
        delete process.env.CURO_USER_COUNTRY;
      } else {
        process.env.CURO_USER_COUNTRY = prev;
      }
    }
  });
});

describe("Voice TTS emoji sanitization (voice-core.ts)", () => {
  it("strips expressive emojis before speech playback while keeping natural text intact", () => {
    assert.equal(
      stripEmojisForSpeech("Be honest, that's your plan? 😭💀"),
      "Be honest, that's your plan?",
    );
    assert.equal(
      stripEmojisForSpeech("Bro, we need to discuss your decision-making skills 😂"),
      "Bro, we need to discuss your decision-making skills",
    );
    assert.equal(stripEmojisForSpeech("Plain text with no emojis."), "Plain text with no emojis.");
  });
});
