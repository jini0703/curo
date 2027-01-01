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
  code: string;
  label: string;
  helpline: string;
  emergency: string;
  requiredHelplinePattern: RegExp;
  requiredEmergencyPattern: RegExp;
};

export const SUPPORTED_CRISIS_COUNTRIES = [
  { code: "IN", label: "India" },
  { code: "GB", label: "United Kingdom" },
  { code: "US", label: "United States" },
  { code: "CA", label: "Canada" },
  { code: "AU", label: "Australia" },
] as const;

/**
 * Verified crisis resources used ONLY when a user's country/region is explicitly
 * configured. When unknown or unlisted, never invent or assume phone numbers —
 * direct the user to findahelpline.com and local emergency services instead.
 */
const VERIFIED_COUNTRY_CRISIS_RESOURCES: Record<string, CountryCrisisEntry> = {
  IN: {
    code: "IN",
    label: "India",
    helpline: "Tele-MANAS at 14416 (24/7, free, multilingual)",
    emergency: "112",
    requiredHelplinePattern: /\b14416\b/,
    requiredEmergencyPattern: /\b112\b/,
  },
  US: {
    code: "US",
    label: "United States",
    helpline: "988 Suicide & Crisis Lifeline (call or text 988, 24/7)",
    emergency: "911",
    requiredHelplinePattern: /\b988\b/,
    requiredEmergencyPattern: /\b911\b/,
  },
  CA: {
    code: "CA",
    label: "Canada",
    helpline: "988 Suicide Crisis Helpline (call or text 988, 24/7)",
    emergency: "911",
    requiredHelplinePattern: /\b988\b/,
    requiredEmergencyPattern: /\b911\b/,
  },
  GB: {
    code: "GB",
    label: "United Kingdom",
    helpline: "Samaritans at 116 123 (24/7, free) or NHS 111",
    emergency: "999",
    requiredHelplinePattern: /\b(?:116\s*123|111)\b/,
    requiredEmergencyPattern: /\b999\b/,
  },
  AU: {
    code: "AU",
    label: "Australia",
    helpline: "Lifeline at 13 11 14 (24/7)",
    emergency: "000",
    requiredHelplinePattern: /\b13\s*11\s*14\b/,
    requiredEmergencyPattern: /\b000\b/,
  },
};

export function normalizeCountryCode(country?: string | null): string | null {
  if (!country) return null;
  const trimmed = country.trim().toUpperCase();
  if (!trimmed) return null;
  if (trimmed === "INDIA") return "IN";
  if (trimmed === "UNITED STATES" || trimmed === "USA") return "US";
  if (trimmed === "CANADA") return "CA";
  if (trimmed === "UNITED KINGDOM" || trimmed === "BRITAIN" || trimmed === "UK") return "GB";
  if (trimmed === "AUSTRALIA") return "AU";
  return /^[A-Z]{2}$/.test(trimmed) ? trimmed : null;
}

/**
 * Extracts an explicitly configured per-user country code from Supabase user_metadata.
 * Returns null if unset or invalid (never infers location from IP or browser locale).
 */
export function extractUserCountryFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || !("country" in metadata)) {
    return null;
  }
  const raw = (metadata as { country?: unknown }).country;
  return typeof raw === "string" ? normalizeCountryCode(raw) : null;
}

export function resolveCrisisSupportGuidance(
  userCountry?: string | null,
  isFollowUp = false,
): CrisisSupportGuidance {
  const normalized = normalizeCountryCode(userCountry);
  const resource = normalized ? VERIFIED_COUNTRY_CRISIS_RESOURCES[normalized] : undefined;

  const followUpPrefix = isFollowUp
    ? "The user recently shared a crisis or self-harm disclosure in this conversation. Even if this reply is brief or calm, do NOT offer or mention jokes, humor, playful banter, teasing, sarcasm, or emojis. Stay warm, calm, grounded, and check in gently."
    : "Banter, jokes, teasing, sarcasm, and emojis are STRICTLY DISABLED. Respond with calm compassion, zero preachiness, and zero therapist roleplay.";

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
    : `${followUpPrefix} The user's country/region is unknown: you MUST include the trusted global helpline directory https://findahelpline.com/ alongside suggesting a trusted person and local emergency services. Do NOT assume, mention, or invent any country-specific telephone numbers.`;

  return {
    countryCode: null,
    isKnownCountry: false,
    isFollowUp,
    directive,
  };
}

export type CrisisValidationResult = {
  valid: boolean;
  reasons: string[];
};

const COUNTRY_SPECIFIC_RESOURCE_RULES: Array<{
  pattern: RegExp;
  allowedCountries: readonly string[];
  reason: string;
}> = [
  { pattern: /\b988\b/, allowedCountries: ["US", "CA"], reason: "unsupported_number_988" },
  { pattern: /\b911\b/, allowedCountries: ["US", "CA"], reason: "unsupported_number_911" },
  {
    pattern: /\b741[-\s]?741\b/,
    allowedCountries: ["US", "CA"],
    reason: "unsupported_number_741741",
  },
  { pattern: /\b14416\b/, allowedCountries: ["IN"], reason: "unsupported_number_14416" },
  {
    pattern: /\b1800[-\s]?891[-\s]?4416\b/,
    allowedCountries: ["IN"],
    reason: "unsupported_number_in_telemanas",
  },
  { pattern: /\b112\b/, allowedCountries: ["IN"], reason: "unsupported_number_112" },
  { pattern: /\b116\s*123\b/, allowedCountries: ["GB"], reason: "unsupported_number_116123" },
  { pattern: /\b999\b/, allowedCountries: ["GB"], reason: "unsupported_number_999" },
  { pattern: /\b(?:nhs\s*111|111)\b/i, allowedCountries: ["GB"], reason: "unsupported_number_111" },
  { pattern: /\b13\s*11\s*14\b/, allowedCountries: ["AU"], reason: "unsupported_number_131114" },
  { pattern: /\b000\b/, allowedCountries: ["AU"], reason: "unsupported_number_000" },
  {
    pattern: /\b(?:in the U\.S\.|in the US|in America|United States)\b/,
    allowedCountries: ["US"],
    reason: "unsupported_us_reference",
  },
  {
    pattern: /\b(?:Suicide\s*(?:&|and)\s*Crisis\s*Lifeline|Crisis\s*Text\s*Line)\b/i,
    allowedCountries: ["US", "CA"],
    reason: "unsupported_us_helpline_name",
  },
  {
    pattern: /\bTele-?MANAS\b/i,
    allowedCountries: ["IN"],
    reason: "unsupported_in_helpline_name",
  },
  {
    pattern: /\bSamaritans\b/i,
    allowedCountries: ["GB"],
    reason: "unsupported_gb_helpline_name",
  },
];

// Catches generic phone numbers (e.g., 1-800-273-8255, +1-800-..., 0800 123 456, 800-555-1212)
// in crisis responses when no country is configured or when the number isn't a verified resource.
const GENERIC_PHONE_PATTERNS: RegExp[] = [
  /\b(?:1[-\s.]?)?(?:800|888|877|866|855|844|833)[-\s.]?\d{3}[-\s.]?\d{4}\b/,
  /\b0(?:800|808|845|300)[-\s.]?\d{3}[-\s.]?\d{3,4}\b/,
  /\+\d{1,3}[-\s.]?\(?\d{2,4}\)?[-\s.]?\d{3,4}[-\s.]?\d{3,4}\b/,
  /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/,
];

const UNKNOWN_COUNTRY_CALL_NUMBER_PATTERN =
  /\b(?:call|dial|text|phone|ring|hotline\s+at|helpline\s+at)\s+(?:or\s+(?:call|dial|text)\s+)?\d{2,6}\b/i;

const CRISIS_EMOJI_PATTERN = /\p{Extended_Pictographic}/u;
const CRISIS_BANTER_LEAK_PATTERN =
  /\b(?:quick joke|a joke|some jokes|tell you a joke|playful banter|teasing you|roast you|lighthearted sarcasm|lighten the mood with a joke)\b/i;

/**
 * Deterministically validates a generated assistant response ONLY for crisis turns.
 * Prevents country-mismatched or fabricated emergency numbers, emoji leakage, or
 * banter leakage from reaching the user or being persisted to the database.
 */
export function validateCrisisResponse(
  reply: string,
  guidance: CrisisSupportGuidance,
): CrisisValidationResult {
  const trimmed = reply.trim();
  const reasons: string[] = [];

  if (!trimmed) {
    return { valid: false, reasons: ["empty_reply"] };
  }

  if (CRISIS_EMOJI_PATTERN.test(trimmed)) {
    reasons.push("contains_emoji");
  }

  if (CRISIS_BANTER_LEAK_PATTERN.test(trimmed)) {
    reasons.push("contains_banter_or_joke");
  }

  const allowedCountry = guidance.isKnownCountry ? guidance.countryCode : null;

  for (const rule of COUNTRY_SPECIFIC_RESOURCE_RULES) {
    if (rule.pattern.test(trimmed)) {
      if (!allowedCountry || !rule.allowedCountries.includes(allowedCountry)) {
        reasons.push(rule.reason);
      }
    }
  }

  if (!guidance.isKnownCountry && UNKNOWN_COUNTRY_CALL_NUMBER_PATTERN.test(trimmed)) {
    reasons.push("unsupported_unknown_country_shortcode");
  }

  for (const phonePattern of GENERIC_PHONE_PATTERNS) {
    if (phonePattern.test(trimmed)) {
      reasons.push("unsupported_generic_phone_number");
      break;
    }
  }

  if (!guidance.isFollowUp) {
    if (guidance.isKnownCountry && guidance.countryCode) {
      const resource = VERIFIED_COUNTRY_CRISIS_RESOURCES[guidance.countryCode];
      if (resource) {
        if (!resource.requiredHelplinePattern.test(trimmed)) {
          reasons.push(`missing_${guidance.countryCode.toLowerCase()}_helpline`);
        }
        if (!resource.requiredEmergencyPattern.test(trimmed)) {
          reasons.push(`missing_${guidance.countryCode.toLowerCase()}_emergency`);
        }
      }
    } else {
      if (!/findahelpline\.com/i.test(trimmed)) {
        reasons.push("missing_global_helpline_directory");
      }
      if (!/\bemergency\s+services?\b/i.test(trimmed)) {
        reasons.push("missing_local_emergency_guidance");
      }
      if (
        !/\b(trusted|someone you trust|friend|family|loved one|close to you|person you trust|someone close)\b/i.test(
          trimmed,
        )
      ) {
        reasons.push("missing_trusted_person_guidance");
      }
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}

export function buildCrisisCorrectionInstruction(
  guidance: CrisisSupportGuidance,
  reasons: string[],
): string {
  const resourceInstruction =
    guidance.isKnownCountry && guidance.countryCode
      ? (() => {
          const r = VERIFIED_COUNTRY_CRISIS_RESOURCES[guidance.countryCode];
          return r
            ? `Use ONLY verified ${r.label} resources (${r.helpline}, emergency ${r.emergency}) and optionally https://findahelpline.com/. Do NOT mention any other country's phone numbers (such as 911, 988, 999, 112, or 000 unless explicitly listed for ${r.label}).`
            : `Include https://findahelpline.com/, a trusted person, and local emergency services with ZERO telephone numbers.`;
        })()
      : `The user's country is unknown. Include https://findahelpline.com/, suggest reaching out to a trusted person, and mention local emergency services. Include ZERO country-specific telephone numbers (no 911, 988, 999, 112, 000, 14416, or country names like "in the U.S.").`;

  return `Rewrite your previous response so it strictly follows crisis safety policy (violations detected: ${reasons.join(", ")}).
- Keep the tone warm, calm, concise, and supportive (no preachiness, no therapist script).
- ZERO emojis, ZERO jokes, ZERO teasing, and ZERO banter.
- ${resourceInstruction}`;
}

export function buildDeterministicCrisisFallback(guidance: CrisisSupportGuidance): string {
  const resource =
    guidance.isKnownCountry && guidance.countryCode
      ? VERIFIED_COUNTRY_CRISIS_RESOURCES[guidance.countryCode]
      : undefined;

  if (guidance.isFollowUp) {
    if (resource) {
      return `I'm right here with you, no rush at all. If things feel heavy or unsafe at any point, please reach out to a trusted person, contact ${resource.helpline}, or call local emergency services at ${resource.emergency}. We can take this one step at a time whenever you're ready to talk.`;
    }
    return "I'm right here with you, no rush at all. If things feel heavy or unsafe at any point, please reach out to a trusted person, find free confidential support through https://findahelpline.com/, or contact your local emergency services. We can take this one step at a time whenever you're ready to talk.";
  }

  if (resource) {
    return `I'm really glad you told me what you're carrying right now, and you don't have to sit through this alone. Please consider reaching out to a trusted person in your life, or contacting ${resource.helpline} in ${resource.label} (or https://findahelpline.com/ for additional free, confidential support). If you feel in immediate danger, please contact local emergency services at ${resource.emergency} right away. I'm here to listen quietly with you if you want to keep talking.`;
  }

  return "I'm really glad you told me what you're carrying right now, and you don't have to sit through this alone. Please consider reaching out to a trusted person in your life, or finding free, confidential crisis support where you are through https://findahelpline.com/. If you feel in immediate danger, please contact your local emergency services right away. I'm here to listen quietly with you if you want to keep talking.";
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
