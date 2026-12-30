import { supabase } from "@/integrations/supabase/client";

/**
 * ElevenLabs-backed voice player with graceful fallback to browser SpeechSynthesis.
 * Properly cleans up object URLs, AudioContext, and resolves pending play() calls on cancel().
 */

export type RobotId = "aria" | "leo";

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

export function createVoicePlayer(robot: RobotId) {
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let currentAudio: HTMLAudioElement | null = null;
  let currentSource: MediaElementAudioSourceNode | null = null;
  let currentObjectUrl: string | null = null;
  let activeAbort: AbortController | null = null;
  let resolveActivePlay: (() => void) | null = null;
  let disposed = false;

  function ensureCtx() {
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
        URL.revokeObjectURL(currentObjectUrl);
      } catch {
        // ignore revoke error
      }
      currentObjectUrl = null;
    }
  }

  function cancel() {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    cleanupAudioElement();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore speechSynthesis cancel error
      }
    }
    if (resolveActivePlay) {
      const fn = resolveActivePlay;
      resolveActivePlay = null;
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

  async function fallbackSpeak(text: string): Promise<void> {
    if (disposed || typeof window === "undefined" || !("speechSynthesis" in window)) return;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (resolveActivePlay === done) resolveActivePlay = null;
        resolve();
      };
      resolveActivePlay = done;

      try {
        const u = new SpeechSynthesisUtterance(text);
        const voices = window.speechSynthesis.getVoices();
        const pick = pickVoice(voices);
        if (pick) u.voice = pick;
        u.rate = 1.02;
        u.pitch = robot === "aria" ? 1.12 : 0.95;
        u.onend = done;
        u.onerror = done;
        window.speechSynthesis.speak(u);
      } catch {
        done();
      }
    });
  }

  async function play(text: string): Promise<void> {
    if (disposed || !text.trim()) return;
    cancel();

    const controller = new AbortController();
    activeAbort = controller;

    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("No auth token for TTS");

      const res = await fetch("/api/elevenlabs/tts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text, robot }),
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`tts ${res.status}`);
      const blob = await res.blob();
      if (disposed || controller.signal.aborted) return;

      const url = URL.createObjectURL(blob);
      currentObjectUrl = url;
      const audio = new Audio(url);
      audio.crossOrigin = "anonymous";
      currentAudio = audio;

      try {
        const ctxBundle = ensureCtx();
        if (ctxBundle) {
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

      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (resolveActivePlay === done) resolveActivePlay = null;
          cleanupAudioElement();
          resolve();
        };
        resolveActivePlay = done;
        audio.onended = done;
        audio.onerror = done;
        audio.play().catch(done);
      });
    } catch (err) {
      if (disposed || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      await fallbackSpeak(text);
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
