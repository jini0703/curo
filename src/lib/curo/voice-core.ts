/**
 * Core ElevenLabs + browser SpeechSynthesis voice player.
 * Pure runtime module (no Vite-only imports) so it can be unit-tested directly in Node.
 */

export type RobotId = "aria" | "leo";

/**
 * Strips Unicode emoji pictographs and variation selectors before TTS /
 * SpeechSynthesis playback so expressive chat emojis are not read aloud
 * awkwardly (e.g., "skull", "loudly crying face").
 */
export function stripEmojisForSpeech(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

export type AudioElementLike = {
  crossOrigin: string | null;
  src: string;
  onended: (() => void) | null;
  onerror: ((err?: unknown) => void) | null;
  play: () => Promise<void>;
  pause: () => void;
};

export type SpeechSynthesisLike = {
  cancel: () => void;
  getVoices: () => SpeechSynthesisVoice[];
  speak: (utterance: SpeechSynthesisUtterance) => void;
};

export type VoicePlayerDeps = {
  fetchImpl?: typeof fetch;
  getAuthToken: () => Promise<string | null>;
  createAudio?: (url: string) => AudioElementLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  speechSynthesis?: SpeechSynthesisLike | null;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
};

export function createVoicePlayerCore(robot: RobotId, deps: VoicePlayerDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getAuthToken = deps.getAuthToken;
  const createAudio =
    deps.createAudio ?? ((url: string) => new Audio(url) as unknown as AudioElementLike);
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectURL = deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const getSpeechSynthesis = (): SpeechSynthesisLike | null => {
    if (deps.speechSynthesis !== undefined) return deps.speechSynthesis;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      return window.speechSynthesis;
    }
    return null;
  };
  const createUtterance =
    deps.createUtterance ?? ((text: string) => new SpeechSynthesisUtterance(text));

  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let currentAudio: AudioElementLike | null = null;
  let currentSource: MediaElementAudioSourceNode | null = null;
  let currentObjectUrl: string | null = null;
  let activeAbort: AbortController | null = null;
  let settleActivePlay: (() => void) | null = null;
  let playToken = 0;
  let disposed = false;

  function ensureCtx() {
    if (typeof window === "undefined") return null;
    if (!audioCtx) {
      const win = window as WindowWithWebkitAudio;
      const Ctor = window.AudioContext || win.webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
    }
    return { audioCtx, analyser: analyser! };
  }

  function cleanupAudioElement() {
    if (currentSource) {
      try {
        currentSource.disconnect();
      } catch {
        // already disconnected
      }
      currentSource = null;
    }
    if (currentAudio) {
      try {
        currentAudio.onended = null;
        currentAudio.onerror = null;
        currentAudio.pause();
        currentAudio.src = "";
      } catch {
        // ignore audio cleanup error
      }
      currentAudio = null;
    }
    if (currentObjectUrl) {
      try {
        revokeObjectURL(currentObjectUrl);
      } catch {
        // ignore revoke error
      }
      currentObjectUrl = null;
    }
  }

  function cancel() {
    playToken += 1;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    cleanupAudioElement();
    const synth = getSpeechSynthesis();
    if (synth) {
      try {
        synth.cancel();
      } catch {
        // ignore speechSynthesis cancel error
      }
    }
    if (settleActivePlay) {
      const fn = settleActivePlay;
      settleActivePlay = null;
      fn();
    }
  }

  function dispose() {
    disposed = true;
    cancel();
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
      analyser = null;
    }
  }

  function pickVoice(voices: SpeechSynthesisVoice[]) {
    return voices.find((v) =>
      robot === "aria"
        ? /female|samantha|victoria|zira|aria|google us english/i.test(v.name)
        : /male|daniel|alex|mark|guy|google uk english male/i.test(v.name),
    );
  }

  async function fallbackSpeak(text: string, token: number): Promise<void> {
    if (disposed || token !== playToken) return;
    const synth = getSpeechSynthesis();
    if (!synth) return;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (settleActivePlay === done) settleActivePlay = null;
        resolve();
      };
      settleActivePlay = done;

      try {
        const u = createUtterance(text);
        const voices = synth.getVoices();
        const pick = pickVoice(voices);
        if (pick) u.voice = pick;
        u.rate = 1.02;
        u.pitch = robot === "aria" ? 1.12 : 0.95;
        u.onend = done;
        u.onerror = done;
        synth.speak(u);
      } catch {
        done();
      }
    });
  }

  async function play(text: string): Promise<void> {
    const trimmed = stripEmojisForSpeech(text);
    if (disposed || !trimmed) return;

    // Cancel any in-progress speech/audio so two voices can never play simultaneously.
    cancel();
    const token = playToken;

    const controller = new AbortController();
    activeAbort = controller;

    try {
      const authToken = await getAuthToken();
      if (disposed || token !== playToken) return;
      if (!authToken) throw new Error("No auth token for TTS");

      const res = await fetchImpl("/api/elevenlabs/tts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ text: trimmed, robot }),
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`tts ${res.status}`);
      const blob = await res.blob();
      if (disposed || token !== playToken || controller.signal.aborted) return;

      const url = createObjectURL(blob);
      currentObjectUrl = url;
      const audio = createAudio(url);
      audio.crossOrigin = "anonymous";
      currentAudio = audio;

      try {
        const ctxBundle = ensureCtx();
        if (
          ctxBundle &&
          typeof HTMLAudioElement !== "undefined" &&
          audio instanceof HTMLAudioElement
        ) {
          if (ctxBundle.audioCtx.state === "suspended") {
            await ctxBundle.audioCtx.resume();
          }
          currentSource = ctxBundle.audioCtx.createMediaElementSource(audio);
          currentSource.connect(ctxBundle.analyser);
          ctxBundle.analyser.connect(ctxBundle.audioCtx.destination);
        }
      } catch {
        // Analyser node is optional for lipsync; audio still plays normally
      }

      if (disposed || token !== playToken) {
        cleanupAudioElement();
        return;
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          if (settleActivePlay === finishResolve) settleActivePlay = null;
          cleanupAudioElement();
          resolve();
        };
        const finishReject = (reason: unknown) => {
          if (settled) return;
          settled = true;
          if (settleActivePlay === finishResolve) settleActivePlay = null;
          cleanupAudioElement();
          if (disposed || token !== playToken) {
            resolve();
            return;
          }
          reject(reason instanceof Error ? reason : new Error("Audio playback failed"));
        };

        settleActivePlay = finishResolve;
        audio.onended = finishResolve;
        audio.onerror = () => finishReject(new Error("Audio decode or playback error"));

        Promise.resolve(audio.play()).catch((err) => {
          finishReject(err);
        });
      });
    } catch (err) {
      cleanupAudioElement();
      if (disposed || token !== playToken || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      await fallbackSpeak(trimmed, token);
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  }

  function getAmplitude(): number {
    if (!analyser) return 0;
    const buf = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i];
    return sum / (buf.length * 255);
  }

  return { play, cancel, dispose, getAmplitude };
}
