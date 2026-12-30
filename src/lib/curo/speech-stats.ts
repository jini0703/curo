const FILLERS = [
  "um",
  "uh",
  "like",
  "you know",
  "sort of",
  "kind of",
  "basically",
  "literally",
  "actually",
  "i mean",
  "right",
];

export type SpeechStats = {
  wordCount: number;
  fillerCount: number;
  wpm: number;
  turns: number;
};

export function analyzeUserSpeech(userMessages: string[], durationS: number): SpeechStats {
  const joined = userMessages.join(" ").toLowerCase();
  const words = joined.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  let fillerCount = 0;
  for (const f of FILLERS) {
    const re = new RegExp(`\\b${f.replace(/ /g, "\\s+")}\\b`, "g");
    fillerCount += (joined.match(re) ?? []).length;
  }
  const minutes = Math.max(durationS / 60, 0.1);
  const wpm = wordCount === 0 ? 0 : Math.round(wordCount / minutes);
  return { wordCount, fillerCount, wpm, turns: userMessages.length };
}
