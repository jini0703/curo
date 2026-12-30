import { useCallback, useEffect, useRef, useState } from "react";
import { createVoicePlayer, type RobotId } from "@/lib/curo/voice";

/** Minimal Web Speech Recognition types — standard TS DOM lib does not ship them. */
type SpeechRecognitionAlternative = {
  transcript: string;
  confidence: number;
};

type SpeechRecognitionResultItem = {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternative;
};

type SpeechRecognitionResultEvent = {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultItem;
  };
};

type SpeechRecognitionErrorEventLike = {
  error: string;
  message?: string;
};

type SpeechRecognitionInstance = {
  start: () => void;
  stop: () => void;
  abort: () => void;
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((e: SpeechRecognitionResultEvent) => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

type WindowWithSpeech = Window & {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
};

export type MicErrorCode = "unsupported" | "permission-denied" | "no-mic" | "network" | "unknown";

export type MicError = {
  code: MicErrorCode;
  message: string;
};

type Opts = {
  robot: RobotId;
  onUserUtterance: (text: string) => void;
  onPartial?: (text: string) => void;
  silenceMs?: number;
};

export function useVoiceLoop({ robot, onUserUtterance, onPartial, silenceMs = 1400 }: Opts) {
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [supported, setSupported] = useState(true);
  const [partial, setPartial] = useState("");
  const [micError, setMicError] = useState<MicError | null>(null);

  const recRef = useRef<SpeechRecognitionInstance | null>(null);
  const playerRef = useRef<ReturnType<typeof createVoicePlayer> | null>(null);
  const finalBufferRef = useRef("");
  const interimBufferRef = useRef("");
  const silenceTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const wantsListenRef = useRef(false);
  const activeSessionRef = useRef(false);
  const consecutiveErrorsRef = useRef(0);
  const speakSeqRef = useRef(0);

  // Keep latest callbacks in refs so recognition handlers never hold stale closures.
  const onUserUtteranceRef = useRef(onUserUtterance);
  const onPartialRef = useRef(onPartial);
  useEffect(() => {
    onUserUtteranceRef.current = onUserUtterance;
  }, [onUserUtterance]);
  useEffect(() => {
    onPartialRef.current = onPartial;
  }, [onPartial]);

  const clearTimers = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const player = createVoicePlayer(robot);
    playerRef.current = player;

    const win = window as WindowWithSpeech;
    const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Ctor) {
      setSupported(false);
      setMicError({
        code: "unsupported",
        message:
          "Voice input isn't supported in this browser. You can still type below or switch to Chrome/Edge for hands-free voice.",
      });
      return () => {
        player.dispose();
        playerRef.current = null;
      };
    }

    setSupported(true);
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = "en-US";

    r.onstart = () => {
      activeSessionRef.current = true;
      consecutiveErrorsRef.current = 0;
      setListening(true);
      setMicError(null);
    };

    r.onresult = (e: SpeechRecognitionResultEvent) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const transcript = res[0]?.transcript ?? "";
        if (res.isFinal) {
          finalBufferRef.current += " " + transcript;
        } else {
          interim += transcript;
        }
      }
      interimBufferRef.current = interim.trim();
      const live = `${finalBufferRef.current} ${interim}`.trim();
      setPartial(live);
      onPartialRef.current?.(live);

      if (silenceTimerRef.current !== null) {
        window.clearTimeout(silenceTimerRef.current);
      }
      silenceTimerRef.current = window.setTimeout(() => {
        const text = (finalBufferRef.current.trim() || interimBufferRef.current.trim()).trim();
        if (text.length > 0) {
          finalBufferRef.current = "";
          interimBufferRef.current = "";
          setPartial("");
          onPartialRef.current?.("");
          wantsListenRef.current = false;
          try {
            r.stop();
          } catch {
            // recognition may already be stopped
          }
          onUserUtteranceRef.current(text);
        }
      }, silenceMs);
    };

    r.onerror = (e: SpeechRecognitionErrorEventLike) => {
      const errCode = e?.error ?? "unknown";
      if (errCode === "aborted" || errCode === "no-speech") {
        return;
      }
      consecutiveErrorsRef.current += 1;

      if (errCode === "not-allowed" || errCode === "service-not-allowed") {
        wantsListenRef.current = false;
        setListening(false);
        setMicError({
          code: "permission-denied",
          message:
            "Microphone permission was denied. Allow mic access in your browser settings, or type your message below.",
        });
        return;
      }

      if (errCode === "audio-capture") {
        wantsListenRef.current = false;
        setListening(false);
        setMicError({
          code: "no-mic",
          message: "No microphone was detected. Connect a microphone or type your message below.",
        });
        return;
      }

      if (errCode === "network") {
        if (consecutiveErrorsRef.current >= 2) {
          wantsListenRef.current = false;
          setListening(false);
        }
        setMicError({
          code: "network",
          message:
            "Speech recognition lost network connection. Tap the mic to retry or type your message below.",
        });
        return;
      }

      if (consecutiveErrorsRef.current >= 3) {
        wantsListenRef.current = false;
        setListening(false);
        setMicError({
          code: "unknown",
          message: "Microphone encountered an issue. Tap the mic to retry or type below.",
        });
      }
    };

    r.onend = () => {
      activeSessionRef.current = false;
      setListening(false);
      if (wantsListenRef.current && consecutiveErrorsRef.current < 3) {
        restartTimerRef.current = window.setTimeout(() => {
          if (!wantsListenRef.current || activeSessionRef.current) return;
          try {
            r.start();
          } catch {
            // Avoid tight restart loops if browser blocks start
            wantsListenRef.current = false;
            setListening(false);
          }
        }, 250);
      }
    };

    recRef.current = r;
    return () => {
      wantsListenRef.current = false;
      activeSessionRef.current = false;
      clearTimers();
      try {
        r.abort();
      } catch {
        // ignore cleanup abort error
      }
      recRef.current = null;
      player.dispose();
      playerRef.current = null;
    };
  }, [robot, silenceMs, clearTimers]);

  const startListening = useCallback(() => {
    const r = recRef.current;
    if (!r) return;
    if (activeSessionRef.current) {
      wantsListenRef.current = true;
      setListening(true);
      return;
    }
    clearTimers();
    wantsListenRef.current = true;
    consecutiveErrorsRef.current = 0;
    finalBufferRef.current = "";
    interimBufferRef.current = "";
    setPartial("");
    setMicError(null);
    try {
      r.start();
      setListening(true);
    } catch {
      // Already starting or blocked by browser autoplay/gesture policy
      if (!activeSessionRef.current) {
        wantsListenRef.current = false;
        setListening(false);
      }
    }
  }, [clearTimers]);

  const stopListening = useCallback(() => {
    wantsListenRef.current = false;
    clearTimers();
    finalBufferRef.current = "";
    interimBufferRef.current = "";
    setPartial("");
    onPartialRef.current?.("");
    try {
      recRef.current?.stop();
    } catch {
      // ignore stop error
    }
    activeSessionRef.current = false;
    setListening(false);
  }, [clearTimers]);

  const speak = useCallback(
    async (text: string) => {
      const player = playerRef.current;
      if (!player || !text.trim()) return;
      stopListening();
      const seq = ++speakSeqRef.current;
      setSpeaking(true);
      try {
        await player.play(text);
      } finally {
        if (speakSeqRef.current === seq) {
          setSpeaking(false);
        }
      }
    },
    [stopListening],
  );

  const cancelSpeech = useCallback(() => {
    speakSeqRef.current += 1;
    playerRef.current?.cancel();
    setSpeaking(false);
  }, []);

  const clearError = useCallback(() => setMicError(null), []);

  const getAmplitude = useCallback(() => playerRef.current?.getAmplitude() ?? 0, []);

  return {
    listening,
    speaking,
    supported,
    partial,
    micError,
    clearError,
    startListening,
    stopListening,
    speak,
    cancelSpeech,
    getAmplitude,
  };
}
