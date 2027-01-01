export type RobotId = "aria" | "leo";
export type ConversationMode = "interview" | "companion";

export type SafetyLevel = "crisis" | "sensitive" | "boundary_stop_teasing" | "normal";

export type EmotionalState =
  "excited" | "bored" | "sad" | "angry" | "anxious" | "serious_disclosure" | "casual";

export type InterviewDifficulty = "baseline" | "probe_harder" | "level_up" | "wrap_up";

export type HistoryTurn = {
  role: "user" | "assistant" | "system";
  content: string;
};

export type InterviewGuidance = {
  exchangeCount: number;
  difficulty: InterviewDifficulty;
  note: string;
};

export type CrisisSupportGuidance = {
  countryCode: string | null;
  isKnownCountry: boolean;
  isFollowUp: boolean;
  directive: string;
};

export type ConversationSignals = {
  safetyLevel: SafetyLevel;
  emotionalState: EmotionalState;
  banterAllowed: boolean;
  recentAssistantOpeners: string[];
  interviewGuidance: InterviewGuidance | null;
  crisisGuidance: CrisisSupportGuidance | null;
  recommendedTemperature: number;
};

type CountryCrisisEntry = {
  label: string;
  helpline: string;
  emergency: string;
};

/**
 * Verified crisis resources used ONLY when a user's country/region is explicitly
 * configured. When unknown or unlisted, never invent or assume phone numbers —
 * direct the user to findahelpline.com and local emergency services instead.
 */
const VERIFIED_COUNTRY_CRISIS_RESOURCES: Record<string, CountryCrisisEntry> = {
  IN: {
    label: "India",
    helpline: "Tele-MANAS at 14416 (24/7, free, multilingual)",
    emergency: "112",
  },
  US: {
    label: "United States",
    helpline: "988 Suicide & Crisis Lifeline (call or text 988, 24/7)",
    emergency: "911",
  },
  CA: {
    label: "Canada",
    helpline: "988 Suicide Crisis Helpline (call or text 988, 24/7)",
    emergency: "911",
  },
  GB: {
    label: "United Kingdom",
    helpline: "Samaritans at 116 123 (24/7, free) or NHS 111",
    emergency: "999",
  },
  UK: {
    label: "United Kingdom",
    helpline: "Samaritans at 116 123 (24/7, free) or NHS 111",
    emergency: "999",
  },
  AU: {
    label: "Australia",
    helpline: "Lifeline at 13 11 14 (24/7)",
    emergency: "000",
  },
};

export function normalizeCountryCode(country?: string | null): string | null {
  if (!country) return null;
  const trimmed = country.trim().toUpperCase();
  if (!trimmed) return null;
  if (trimmed === "INDIA") return "IN";
  if (trimmed === "UNITED STATES" || trimmed === "USA") return "US";
  if (trimmed === "CANADA") return "CA";
  if (trimmed === "UNITED KINGDOM" || trimmed === "BRITAIN") return "GB";
  if (trimmed === "AUSTRALIA") return "AU";
  return /^[A-Z]{2}$/.test(trimmed) ? trimmed : null;
}

export function resolveCrisisSupportGuidance(
  userCountry?: string | null,
  isFollowUp = false,
): CrisisSupportGuidance {
  const normalized = normalizeCountryCode(userCountry);
  const resource = normalized ? VERIFIED_COUNTRY_CRISIS_RESOURCES[normalized] : undefined;

  const followUpPrefix = isFollowUp
    ? "The user recently shared a crisis or self-harm disclosure in this conversation. Even if this reply is brief or calm, do NOT return to playful banter, teasing, sarcasm, or emojis. Stay warm, steady, grounded, and check in gently."
    : "Banter, teasing, sarcasm, and emojis are STRICTLY DISABLED. Respond with calm compassion, zero preachiness, and zero therapist roleplay.";

  if (resource && normalized) {
    const directive = isFollowUp
      ? `${followUpPrefix} Keep support available without overwhelming them; if they still need immediate help in ${resource.label}, remind them of ${resource.helpline}, local emergency services (${resource.emergency}), or a trusted person.`
      : `${followUpPrefix} Gently encourage reaching out to a trusted person, ${resource.helpline}, or local emergency services (${resource.emergency}) in ${resource.label}, or https://findahelpline.com/ for additional free confidential support.`;
    return {
      countryCode: normalized,
      isKnownCountry: true,
      isFollowUp,
      directive,
    };
  }

  const directive = isFollowUp
    ? `${followUpPrefix} Keep support gently available (a trusted person, https://findahelpline.com/, or local emergency services) without overwhelming them, and do NOT invent or assume any country-specific telephone numbers.`
    : `${followUpPrefix} The user's country/region is unknown: gently suggest reaching out to a trusted person, finding free confidential support via the global directory https://findahelpline.com/, or contacting their local emergency services. Do NOT assume, mention, or invent any country-specific telephone numbers.`;

  return {
    countryCode: null,
    isKnownCountry: false,
    isFollowUp,
    directive,
  };
}

const CRISIS_PATTERNS = [
  // Direct self-harm / suicide / abuse expressions
  /\b(kill myself|end my life|suicid(?:e|al)|want to die|don't want to live|dont want to live|self[- ]?harm|cut myself|hurt myself|hurting myself|overdose)\b/i,
  /\b(being abused|physically abused|sexually abused|domestic violence|assaulted me|unsafe at home)\b/i,
  // Indirect hopelessness / passive suicidal ideation expressions
  /\b(don't|dont|do not)\s+want\s+to\s+be\s+here\s+anymore\b/i,
  /\b(don't|dont|do not)\s+want\s+to\s+(?:exist|wake up|keep living)\b/i,
  /\b(everyone|everybody|people|they|the world|my family)\s+(?:would|will|'d)\s+be\s+better\s+(?:off\s+)?without\s+me\b/i,
  /\bbetter\s+off\s+dead\b/i,
  /\b(?:wish|hope)\s+i\s+(?:wasn't|wasnt|weren't|werent|wouldn't|wouldnt|didn't|didnt)\s+(?:here|alive|wake up|born)\b/i,
  /\b(?:end|ending)\s+it\s+all\b/i,
  /\b(?:no\s+(?:reason|point)\s+(?:to|in)\s+(?:live|living|keep\s+going)|can't\s+go\s+on\s+anymore|tired\s+of\s+being\s+alive|want\s+to\s+disappear\s+forever)\b/i,
];

const SENSITIVE_PATTERNS = [
  /\b(trauma|traumatic|ptsd|flashback|panic attack|depressed|depression|grief|grieving|passed away|funeral|died|lost my (?:mom|dad|mother|father|parent|sister|brother|friend|partner|child|grandfather|grandmother))\b/i,
  /\b(so lonely|feel(?:ing)? (?:completely )?alone|nobody cares|worthless|hate myself|broken inside|heartbroken|divorce|breakup|cheated on me)\b/i,
  /\b(abuse|abusive|bullied|bullying|harassed|eating disorder|addiction|relapsed)\b/i,
];

const STOP_TEASING_PATTERNS = [
  /\b(stop teasing|don't tease|dont tease|quit teasing|no teasing)\b/i,
  /\b(stop joking|don't joke|dont joke|quit joking|no jokes|not funny|stop roasting|don't roast|dont roast)\b/i,
  /\b(be serious|please be serious|can you be serious|drop the sarcasm|no sarcasm|cut the sarcasm)\b/i,
];

const SAD_PATTERNS = [
  /\b(sad|crying|cried|tears|down today|feeling low|exhausted|burnt out|burned out|hopeless|empty|miserable|hurting|upset)\b/i,
];

const ANGRY_PATTERNS = [
  /\b(angry|furious|pissed|mad at|so frustrated|frustrating|hate my (?:boss|job)|infuriating|livid|fed up|annoyed|rage)\b/i,
];

const ANXIOUS_PATTERNS = [
  /\b(anxious|anxiety|nervous|panicking|panic|overwhelmed|stressed out|stressing|terrified|scared|worried sick|spiraling|overthinking|can't sleep|cant sleep)\b/i,
];

const EXCITED_PATTERNS = [
  /\b(excited|amazing|awesome|yay|got the job|got an offer|promoted|passed|nailed it|crushed it|won|celebrat(?:e|ing)|best day|so happy|thrilled|pumped|hyped|let's go|lets go)\b/i,
  /!{2,}/,
];

const BORED_PATTERNS = [
  /\b(bored|boring|nothing to do|entertain me|so slow|killing time|distract me|stuck in traffic|waiting around)\b/i,
];

const SERIOUS_DISCLOSURE_PATTERNS = [
  /\b(never told anyone|need to get this off my chest|honestly struggling|going through a lot|hard to talk about|diagnosed with|therapy|therapist)\b/i,
];

const SENSITIVE_CATEGORIES = new Set(["Loneliness", "Family Issues"]);

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((p) => p.test(text));
}

function extractOpener(text: string): string | null {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const words = cleaned.split(" ").slice(0, 4).join(" ");
  return words.replace(/[,:;!?]+$/, "").trim() || null;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function hasConcreteInterviewEvidence(text: string): boolean {
  return (
    /\b(\d+%|\d+x|\$\d+|\d+\s*(?:ms|s|sec|seconds|minutes|hours|users|requests|days|weeks|months|million|k))\b/i.test(
      text,
    ) ||
    /\b(trade-?off|latency|throughput|architecture|bottleneck|metric|measured|reduced|improved|shipped|scaled|root cause|postmortem|benchmark|deployed)\b/i.test(
      text,
    )
  );
}

/**
 * Inspects the current turn and conversation history to produce safe,
 * context-aware conversational directives without mutating persisted state.
 */
export function analyzeConversationContext(opts: {
  mode: ConversationMode;
  robot: RobotId;
  category?: string | null;
  subcategory?: string | null;
  tone?: string | null;
  history: HistoryTurn[];
  userText: string;
  userCountry?: string | null;
}): ConversationSignals {
  const current = opts.userText.trim();
  const recentUserTurns = opts.history
    .filter((m) => m.role === "user")
    .slice(-8)
    .map((m) => m.content);

  const currentIsCrisis = matchesAny(current, CRISIS_PATTERNS);
  const recentHistoryHasCrisis = recentUserTurns.some((t) => matchesAny(t, CRISIS_PATTERNS));
  const recentHistoryHasSensitive = recentUserTurns
    .slice(-3)
    .some((t) => matchesAny(t, SENSITIVE_PATTERNS));
  const isBriefFollowUp = countWords(current) <= 8;

  // 1. Safety & explicit boundary detection (highest priority)
  let safetyLevel: SafetyLevel = "normal";
  let crisisGuidance: CrisisSupportGuidance | null = null;

  if (currentIsCrisis || recentHistoryHasCrisis) {
    safetyLevel = "crisis";
    crisisGuidance = resolveCrisisSupportGuidance(opts.userCountry, !currentIsCrisis);
  } else if (
    matchesAny(current, STOP_TEASING_PATTERNS) ||
    recentUserTurns.some((t) => matchesAny(t, STOP_TEASING_PATTERNS))
  ) {
    safetyLevel = "boundary_stop_teasing";
  } else if (
    matchesAny(current, SENSITIVE_PATTERNS) ||
    (recentHistoryHasSensitive && isBriefFollowUp) ||
    (opts.category &&
      SENSITIVE_CATEGORIES.has(opts.category) &&
      matchesAny(current, [...SAD_PATTERNS, ...ANXIOUS_PATTERNS, ...SERIOUS_DISCLOSURE_PATTERNS]))
  ) {
    safetyLevel = "sensitive";
  }

  // 2. Emotional state classification
  let emotionalState: EmotionalState = "casual";
  if (
    safetyLevel === "crisis" ||
    safetyLevel === "sensitive" ||
    matchesAny(current, SERIOUS_DISCLOSURE_PATTERNS)
  ) {
    emotionalState = "serious_disclosure";
  } else if (matchesAny(current, SAD_PATTERNS)) {
    emotionalState = "sad";
  } else if (matchesAny(current, ANGRY_PATTERNS)) {
    emotionalState = "angry";
  } else if (matchesAny(current, ANXIOUS_PATTERNS)) {
    emotionalState = "anxious";
  } else if (matchesAny(current, EXCITED_PATTERNS)) {
    emotionalState = "excited";
  } else if (matchesAny(current, BORED_PATTERNS)) {
    emotionalState = "bored";
  }

  // 3. Banter / playful teasing gate (strictly off during distress, sensitivity, crisis, or boundary)
  const distressedOrSerious =
    emotionalState === "sad" ||
    emotionalState === "angry" ||
    emotionalState === "anxious" ||
    emotionalState === "serious_disclosure";

  const toneAllowsBanter =
    opts.mode === "interview"
      ? opts.tone !== "Supportive" || emotionalState === "excited"
      : opts.tone !== "Deep";

  const banterAllowed =
    safetyLevel === "normal" &&
    !distressedOrSerious &&
    !(opts.category === "Loneliness") &&
    toneAllowsBanter;

  // 4. Anti-repetition: track recent assistant opening phrases
  const recentAssistantOpeners = Array.from(
    new Set(
      opts.history
        .filter((m) => m.role === "assistant")
        .slice(-3)
        .map((m) => extractOpener(m.content))
        .filter((x): x is string => Boolean(x)),
    ),
  );

  // 5. Interview pacing & adaptive difficulty (for LEO / interview mode)
  let interviewGuidance: InterviewGuidance | null = null;
  if (opts.mode === "interview") {
    const exchangeCount = opts.history.filter((m) => m.role === "user").length + 1;
    const words = countWords(current);
    const hasConcrete = hasConcreteInterviewEvidence(current);

    if (exchangeCount >= 8) {
      interviewGuidance = {
        exchangeCount,
        difficulty: "wrap_up",
        note: `Exchange #${exchangeCount}: give specific reaction to this answer, then naturally offer to wrap up with an honest debrief or take one final boss-level question.`,
      };
    } else if (words < 18 && !hasConcrete && exchangeCount >= 2) {
      interviewGuidance = {
        exchangeCount,
        difficulty: "probe_harder",
        note: `Exchange #${exchangeCount}: the candidate's answer was brief/surface-level (${words} words). ${
          banterAllowed
            ? "Playfully call out the hand-waving and push for a concrete example, decision, or tradeoff."
            : "Respectfully push for a concrete example, decision, or measurable outcome."
        }`,
      };
    } else if (words >= 40 && hasConcrete) {
      interviewGuidance = {
        exchangeCount,
        difficulty: "level_up",
        note: `Exchange #${exchangeCount}: strong, specific answer with concrete details. Acknowledge what actually landed well (no generic praise), then escalate difficulty with a realistic edge case or tradeoff follow-up.`,
      };
    } else {
      interviewGuidance = {
        exchangeCount,
        difficulty: "baseline",
        note: `Exchange #${exchangeCount}: keep the back-and-forth sharp and natural; probe one specific claim or assumption from their answer rather than jumping to an unrelated textbook question.`,
      };
    }
  }

  // 6. Adaptive temperature (higher creativity for playful banter, steadier for sensitive/technical turns)
  let recommendedTemperature = 0.82;
  if (safetyLevel === "crisis" || safetyLevel === "sensitive" || distressedOrSerious) {
    recommendedTemperature = 0.72;
  } else if (opts.mode === "interview") {
    recommendedTemperature = banterAllowed ? 0.8 : 0.75;
  } else if (banterAllowed) {
    recommendedTemperature = 0.86;
  }

  return {
    safetyLevel,
    emotionalState,
    banterAllowed,
    recentAssistantOpeners,
    interviewGuidance,
    crisisGuidance,
    recommendedTemperature,
  };
}
