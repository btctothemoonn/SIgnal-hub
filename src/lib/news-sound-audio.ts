export type AudioUnlockState = "locked" | "unlocked" | "unsupported";

export type AudioParamLike = {
  value: number;
  setValueAtTime?: (value: number, startTime: number) => unknown;
  linearRampToValueAtTime?: (value: number, endTime: number) => unknown;
  exponentialRampToValueAtTime?: (value: number, endTime: number) => unknown;
};

export type OscillatorLike = {
  type?: OscillatorType;
  frequency: AudioParamLike;
  connect: (destination: unknown) => unknown;
  start: (when?: number) => void;
  stop: (when?: number) => void;
};

export type GainLike = {
  gain: AudioParamLike;
  connect: (destination: unknown) => unknown;
};

export type AudioContextLike = {
  state: string;
  currentTime: number;
  destination: unknown;
  createOscillator: () => OscillatorLike;
  createGain: () => GainLike;
  resume: () => Promise<void> | void;
  close?: () => Promise<void> | void;
  addEventListener?: (type: "statechange", listener: () => void) => void;
  removeEventListener?: (type: "statechange", listener: () => void) => void;
};

export type AudioContextCtor = new () => AudioContextLike;

function getDefaultAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function scheduleNote(
  ctx: AudioContextLike,
  {
    frequency,
    startOffset,
    duration,
    peakGain,
  }: {
    frequency: number;
    startOffset: number;
    duration: number;
    peakGain: number;
  },
) {
  const start = (Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0) + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  if ("type" in osc) {
    try {
      osc.type = "sine";
    } catch {
      // Minimal mocks may not allow writing oscillator.type.
    }
  }
  if (typeof osc.frequency.setValueAtTime === "function") {
    osc.frequency.setValueAtTime(frequency, start);
  } else {
    osc.frequency.value = frequency;
  }

  const param = gain.gain;
  if (
    typeof param.setValueAtTime === "function" &&
    typeof param.linearRampToValueAtTime === "function" &&
    typeof param.exponentialRampToValueAtTime === "function"
  ) {
    param.setValueAtTime(0.0001, start);
    param.linearRampToValueAtTime(peakGain, start + 0.012);
    param.exponentialRampToValueAtTime(0.0001, start + duration);
  } else {
    param.value = peakGain;
  }

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

/**
 * Plays a clear, pleasant two-tone "ding-dong" notification chime (A5 -> D6, ~0.44s).
 * Audible without being harsh or piercing, and resilient to minimal mock AudioContexts.
 */
export function playNewsChime(ctx: AudioContextLike): void {
  // First tone ("ding"): A5 (880 Hz)
  scheduleNote(ctx, {
    frequency: 880,
    startOffset: 0,
    duration: 0.18,
    peakGain: 0.16,
  });
  // Second tone ("dong"): D6 (1174.66 Hz)
  scheduleNote(ctx, {
    frequency: 1174.66,
    startOffset: 0.14,
    duration: 0.28,
    peakGain: 0.18,
  });
}

export type NewsAudioController = {
  getState: () => AudioUnlockState;
  unlock: () => Promise<boolean>;
  play: () => Promise<boolean>;
  testPlay: () => Promise<boolean>;
  dispose: () => void;
};

/**
 * Manages lazy Web AudioContext creation, autoplay unlock, and chime playback.
 * AudioContext is not created until a user gesture calls `unlock()` or `testPlay()`,
 * keeping fresh tabs honestly in the "locked" state until the user clicks once.
 */
export function createNewsAudioController({
  getAudioContextCtor = getDefaultAudioContextCtor,
  onStateChange,
}: {
  getAudioContextCtor?: () => AudioContextCtor | null;
  onStateChange?: (state: AudioUnlockState) => void;
} = {}): NewsAudioController {
  let ctx: AudioContextLike | null = null;
  let state: AudioUnlockState = getAudioContextCtor() ? "locked" : "unsupported";

  const setState = (next: AudioUnlockState) => {
    if (state === next) return;
    state = next;
    onStateChange?.(state);
  };

  const handleCtxStateChange = () => {
    if (!ctx) return;
    if (ctx.state === "running") setState("unlocked");
    else if (ctx.state === "suspended") setState("locked");
  };

  const ensureContext = (): AudioContextLike | null => {
    if (ctx) return ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) {
      setState("unsupported");
      return null;
    }
    try {
      ctx = new Ctor();
      ctx.addEventListener?.("statechange", handleCtxStateChange);
      if (ctx.state === "running") setState("unlocked");
      return ctx;
    } catch {
      setState("unsupported");
      return null;
    }
  };

  const unlock = async (): Promise<boolean> => {
    const audio = ensureContext();
    if (!audio) return false;
    try {
      if (audio.state !== "running") {
        await audio.resume();
      }
      const running = audio.state === "running";
      setState(running ? "unlocked" : "locked");
      return running;
    } catch {
      setState("locked");
      return false;
    }
  };

  const play = async (): Promise<boolean> => {
    if (!ctx) return false;
    if (ctx.state !== "running") {
      try {
        await ctx.resume();
      } catch {
        setState("locked");
        return false;
      }
    }
    if (ctx.state !== "running") {
      setState("locked");
      return false;
    }
    try {
      playNewsChime(ctx);
      setState("unlocked");
      return true;
    } catch {
      return false;
    }
  };

  const testPlay = async (): Promise<boolean> => {
    const ok = await unlock();
    if (!ok) return false;
    return play();
  };

  return {
    getState: () => state,
    unlock,
    play,
    testPlay,
    dispose() {
      if (!ctx) return;
      ctx.removeEventListener?.("statechange", handleCtxStateChange);
      const closing = ctx;
      ctx = null;
      try {
        void closing.close?.();
      } catch {
        // Ignore close errors.
      }
    },
  };
}
