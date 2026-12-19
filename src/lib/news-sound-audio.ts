import {
  NEWS_SOUND_DEFAULT_VOLUME,
  normalizeNewsSoundVolume,
} from "./news-sound-config.ts";

export type AudioUnlockState = "locked" | "unlocked" | "unsupported";

export type AudioParamLike = {
  value: number;
  setValueAtTime?: (value: number, startTime: number) => unknown;
  linearRampToValueAtTime?: (value: number, endTime: number) => unknown;
  exponentialRampToValueAtTime?: (value: number, endTime: number) => unknown;
  cancelScheduledValues?: (cancelTime: number) => unknown;
};

export type OscillatorLike = {
  type?: OscillatorType;
  frequency: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect?: () => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
  onended?: (() => void) | null;
};

export type GainLike = {
  gain: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect?: () => void;
};

export type DynamicsCompressorLike = {
  threshold?: AudioParamLike;
  knee?: AudioParamLike;
  ratio?: AudioParamLike;
  attack?: AudioParamLike;
  release?: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect?: () => void;
};

export type AudioContextLike = {
  state: string;
  currentTime: number;
  destination: unknown;
  createOscillator: () => OscillatorLike;
  createGain: () => GainLike;
  createDynamicsCompressor?: () => DynamicsCompressorLike;
  resume: () => Promise<void> | void;
  close?: () => Promise<void> | void;
  addEventListener?: (type: "statechange", listener: () => void) => void;
  removeEventListener?: (type: "statechange", listener: () => void) => void;
};

export type AudioContextCtor = new () => AudioContextLike;

export type NewsChimePartialSpec = {
  readonly harmonic: number;
  readonly type: OscillatorType;
  readonly weight: number;
  readonly durationScale: number;
};

export type NewsChimeNoteSpec = {
  readonly name: "ding" | "dong";
  readonly frequency: number;
  readonly startOffset: number;
  readonly duration: number;
  readonly basePeakGain: number;
};

/**
 * Perceptual volume curve exponent: linear slider percentages map to a smooth
 * power curve (80% -> ~0.732 master gain, 50% -> ~0.379, 100% -> 1.0).
 */
export const NEWS_CHIME_VOLUME_GAMMA = 1.4;
export const NEWS_CHIME_ENVELOPE_FLOOR = 0.0001;
export const NEWS_CHIME_ATTACK_S = 0.01;
export const NEWS_CHIME_BODY_FRACTION = 0.35;
export const NEWS_CHIME_BODY_LEVEL_RATIO = 0.45;
export const NEWS_CHIME_HEADROOM_CEILING = 0.8;
/** Short fade-out applied to any in-flight voice before a replacement voice begins. */
export const NEWS_CHIME_VOICE_FADE_OUT_S = 0.012;
const IMMEDIATE_CANCEL_WINDOW_S = 0.002;

/**
 * Soft-knee safety limiter inserted before AudioContext.destination.
 * Keeps output loud and clear on laptop/mobile speakers without clipping even at 100%.
 */
export const NEWS_CHIME_LIMITER_CONFIG = Object.freeze({
  threshold: -3,
  knee: 6,
  ratio: 12,
  attack: 0.003,
  release: 0.12,
});

/**
 * Additive bell-like partial recipe (weights sum to 1.00):
 * - 1x fundamental carries the warm "ding-dong" pitch
 * - 2x & 3x overtones sit in the 1.7–3.5 kHz clarity band and decay faster
 *   so laptop/phone speakers project clearly without sounding harsh or buzzy.
 */
export const NEWS_CHIME_PARTIALS: readonly NewsChimePartialSpec[] = Object.freeze([
  Object.freeze({ harmonic: 1, type: "sine", weight: 0.7, durationScale: 1.0 }),
  Object.freeze({ harmonic: 2, type: "sine", weight: 0.22, durationScale: 0.62 }),
  Object.freeze({ harmonic: 3, type: "sine", weight: 0.08, durationScale: 0.38 }),
]);

/**
 * Two-tone A5 -> D6 chime (total audible length 0.68s).
 * At default 80% volume, effective per-note peaks are ~0.512 / ~0.556 (measured rendered
 * peak ~2.7–3.2x and energy ~+13 dB over the old 0.16 / 0.18 pure-sine chime), while the
 * worst-case single-voice and voice-managed rapid-trigger peaks stay strictly below 0.80.
 */
export const NEWS_CHIME_NOTES: readonly NewsChimeNoteSpec[] = Object.freeze([
  Object.freeze({
    name: "ding",
    frequency: 880,
    startOffset: 0,
    duration: 0.32,
    basePeakGain: 0.7,
  }),
  Object.freeze({
    name: "dong",
    frequency: 1174.66,
    startOffset: 0.2,
    duration: 0.48,
    basePeakGain: 0.76,
  }),
]);

export const NEWS_CHIME_TOTAL_DURATION_S = Math.max(
  ...NEWS_CHIME_NOTES.map((note) => note.startOffset + note.duration),
);

type ActiveChimeVoice = {
  kind: "chime" | "test";
  masterGain: GainLike;
  oscillators: OscillatorLike[];
  masterGainValue: number;
  startTime: number;
  endTime: number;
  fadeEndTime: number;
  fadingOut: boolean;
  disconnectOnce: () => void;
};

type ContextAudioState = {
  limiter: DynamicsCompressorLike | null;
  limiterAttempted: boolean;
  voices: ActiveChimeVoice[];
  fadeTailUntil: number;
};

const contextStates = new WeakMap<AudioContextLike, ContextAudioState>();

function getContextState(ctx: AudioContextLike): ContextAudioState {
  let state = contextStates.get(ctx);
  if (!state) {
    state = {
      limiter: null,
      limiterAttempted: false,
      voices: [],
      fadeTailUntil: 0,
    };
    contextStates.set(ctx, state);
  }
  return state;
}

function getDefaultAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function setAudioParam(param: AudioParamLike | undefined, value: number, atTime: number): void {
  if (!param) return;
  if (typeof param.setValueAtTime === "function") {
    param.setValueAtTime(value, atTime);
  } else {
    param.value = value;
  }
}

/**
 * Converts a user-facing 0–100% volume setting into a perceptual Web Audio master gain scalar in [0, 1].
 */
export function newsSoundVolumeToGain(volumePercent: number): number {
  const normalized = normalizeNewsSoundVolume(volumePercent, NEWS_SOUND_DEFAULT_VOLUME);
  if (normalized <= 0) return 0;
  return (normalized / 100) ** NEWS_CHIME_VOLUME_GAMMA;
}

function evaluatePartialEnvelopeAt(
  t: number,
  {
    startOffset,
    duration,
    peakGain,
  }: {
    startOffset: number;
    duration: number;
    peakGain: number;
  },
): number {
  const elapsed = t - startOffset;
  if (elapsed < 0 || elapsed > duration || peakGain <= 0) return 0;

  const floor = NEWS_CHIME_ENVELOPE_FLOOR;
  const attackEnd = Math.min(NEWS_CHIME_ATTACK_S, duration * 0.25);
  const bodyEnd = Math.min(
    duration,
    attackEnd + Math.max(0.01, (duration - attackEnd) * NEWS_CHIME_BODY_FRACTION),
  );
  const bodyLevel = Math.max(floor, peakGain * NEWS_CHIME_BODY_LEVEL_RATIO);

  if (elapsed <= attackEnd) {
    const frac = attackEnd > 0 ? elapsed / attackEnd : 1;
    return floor + (peakGain - floor) * frac;
  }
  if (elapsed <= bodyEnd) {
    const span = bodyEnd - attackEnd;
    const frac = span > 0 ? (elapsed - attackEnd) / span : 1;
    return peakGain * (bodyLevel / peakGain) ** frac;
  }
  const tailSpan = duration - bodyEnd;
  const frac = tailSpan > 0 ? (elapsed - bodyEnd) / tailSpan : 1;
  return bodyLevel * (floor / bodyLevel) ** frac;
}

/**
 * Static soft-knee compressor transfer curve matching NEWS_CHIME_LIMITER_CONFIG.
 */
export function applyNewsChimeLimiterCurve(linearAmplitude: number): number {
  if (!Number.isFinite(linearAmplitude) || linearAmplitude <= 0) return 0;
  const { threshold, knee, ratio } = NEWS_CHIME_LIMITER_CONFIG;
  const inputDb = 20 * Math.log10(linearAmplitude);
  const halfKnee = knee / 2;

  let outputDb: number;
  if (inputDb <= threshold - halfKnee) {
    outputDb = inputDb;
  } else if (inputDb >= threshold + halfKnee) {
    outputDb = threshold + (inputDb - threshold) / ratio;
  } else {
    const over = inputDb - (threshold - halfKnee);
    outputDb = inputDb + ((1 / ratio - 1) * over * over) / (2 * knee);
  }
  return 10 ** (outputDb / 20);
}

/**
 * Computes the worst-case instantaneous combined peak gain across all overlapping notes and
 * partials (assuming constructive phase alignment) for a given 0–100% volume setting.
 */
export function estimateNewsChimePeakGain(
  volumePercent: number,
  { limited = true }: { limited?: boolean } = {},
): number {
  const masterGain = newsSoundVolumeToGain(volumePercent);
  if (masterGain <= 0) return 0;

  const samplePoints = new Set<number>();
  for (const note of NEWS_CHIME_NOTES) {
    samplePoints.add(note.startOffset);
    samplePoints.add(note.startOffset + NEWS_CHIME_ATTACK_S);
  }
  const step = 0.0005;
  for (let t = 0; t <= NEWS_CHIME_TOTAL_DURATION_S + step; t += step) {
    samplePoints.add(Number(t.toFixed(6)));
  }

  let maxUnlimited = 0;
  for (const t of samplePoints) {
    let sum = 0;
    for (const note of NEWS_CHIME_NOTES) {
      for (const partial of NEWS_CHIME_PARTIALS) {
        sum += evaluatePartialEnvelopeAt(t, {
          startOffset: note.startOffset,
          duration: note.duration * partial.durationScale,
          peakGain: note.basePeakGain * partial.weight,
        });
      }
    }
    const scaled = sum * masterGain;
    if (scaled > maxUnlimited) maxUnlimited = scaled;
  }

  return limited ? applyNewsChimeLimiterCurve(maxUnlimited) : maxUnlimited;
}

function getOrCreateLimiterOutput(
  ctx: AudioContextLike,
  state: ContextAudioState,
  nowTime: number,
): unknown {
  if (state.limiter) return state.limiter;
  if (state.limiterAttempted || typeof ctx.createDynamicsCompressor !== "function") {
    return ctx.destination;
  }
  state.limiterAttempted = true;

  try {
    const compressor = ctx.createDynamicsCompressor();
    setAudioParam(compressor.threshold, NEWS_CHIME_LIMITER_CONFIG.threshold, nowTime);
    setAudioParam(compressor.knee, NEWS_CHIME_LIMITER_CONFIG.knee, nowTime);
    setAudioParam(compressor.ratio, NEWS_CHIME_LIMITER_CONFIG.ratio, nowTime);
    setAudioParam(compressor.attack, NEWS_CHIME_LIMITER_CONFIG.attack, nowTime);
    setAudioParam(compressor.release, NEWS_CHIME_LIMITER_CONFIG.release, nowTime);
    compressor.connect(ctx.destination);
    state.limiter = compressor;
    return compressor;
  } catch {
    return ctx.destination;
  }
}

function stopOscillatorsSafely(oscillators: readonly OscillatorLike[], stopAt: number): void {
  for (const osc of oscillators) {
    try {
      osc.stop(stopAt);
    } catch {
      // Ignore mocks or engines that reject adjusting stop time on an already-ended oscillator.
    }
  }
}

function cancelQueuedVoice(voice: ActiveChimeVoice, now: number): void {
  const param = voice.masterGain.gain;
  param.cancelScheduledValues?.(now);
  setAudioParam(param, 0, now);
  const stopAt = Math.max(now, voice.startTime) + 0.001;
  stopOscillatorsSafely(voice.oscillators, stopAt);
  voice.fadingOut = true;
  voice.fadeEndTime = now;
  voice.endTime = stopAt;
}

/**
 * Ensures at most one chime voice is ever audible at a time on a given AudioContext,
 * while strictly prioritizing live news ("chime") over manual previews ("test"):
 * - Voices that already ended are pruned.
 * - Voices matching `targetKinds` that have not yet meaningfully started are zeroed immediately;
 *   currently audible matching voices are ramped smoothly to 0 over 12ms.
 * - Untargeted active voices (e.g. a live news chime when a preview arrives) remain untouched.
 */
function fadeOutVoices(
  state: ContextAudioState,
  now: number,
  targetKinds: ReadonlySet<"chime" | "test">,
): number {
  const remaining: ActiveChimeVoice[] = [];
  let fadeUntil = state.fadeTailUntil > now ? state.fadeTailUntil : now;

  for (const voice of state.voices) {
    if (voice.endTime <= now) {
      continue;
    }

    if (!targetKinds.has(voice.kind)) {
      if (voice.fadingOut && voice.fadeEndTime > fadeUntil) {
        fadeUntil = voice.fadeEndTime;
      }
      remaining.push(voice);
      continue;
    }

    if (voice.startTime >= now - IMMEDIATE_CANCEL_WINDOW_S) {
      // Same-instant or queued future voice: zero it before it contributes audio.
      cancelQueuedVoice(voice, now);
      continue;
    }

    if (voice.fadingOut) {
      if (voice.fadeEndTime > fadeUntil) {
        fadeUntil = voice.fadeEndTime;
      }
      remaining.push(voice);
      continue;
    }

    // Currently audible voice: apply a short click-free linear fade-out to silence.
    const fadeEnd = now + NEWS_CHIME_VOICE_FADE_OUT_S;
    const param = voice.masterGain.gain;
    param.cancelScheduledValues?.(now);
    setAudioParam(param, voice.masterGainValue, now);
    if (typeof param.linearRampToValueAtTime === "function") {
      param.linearRampToValueAtTime(0, fadeEnd);
    } else {
      setAudioParam(param, 0, fadeEnd);
    }
    const stopAt = fadeEnd + 0.004;
    stopOscillatorsSafely(voice.oscillators, stopAt);
    voice.fadingOut = true;
    voice.fadeEndTime = fadeEnd;
    voice.endTime = stopAt;
    if (fadeEnd > fadeUntil) {
      fadeUntil = fadeEnd;
    }
    remaining.push(voice);
  }

  state.voices = remaining;
  state.fadeTailUntil = fadeUntil > now ? fadeUntil : 0;
  return fadeUntil;
}

const ALL_VOICE_KINDS = new Set<"chime" | "test">(["chime", "test"]);
const TEST_VOICE_KINDS = new Set<"chime" | "test">(["test"]);

function schedulePartial(
  ctx: AudioContextLike,
  destination: unknown,
  voiceStart: number,
  {
    frequency,
    type,
    startOffset,
    duration,
    peakGain,
  }: {
    frequency: number;
    type: OscillatorType;
    startOffset: number;
    duration: number;
    peakGain: number;
  },
): { oscillator: OscillatorLike; stopAt: number } {
  const start = voiceStart + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  if ("type" in osc) {
    try {
      osc.type = type;
    } catch {
      // Minimal mocks may not allow writing oscillator.type.
    }
  }
  setAudioParam(osc.frequency, frequency, start);

  const param = gain.gain;
  const floor = NEWS_CHIME_ENVELOPE_FLOOR;
  const attackSpan = Math.min(NEWS_CHIME_ATTACK_S, duration * 0.25);
  const attackEnd = start + attackSpan;
  const bodyEnd =
    start +
    Math.min(
      duration,
      attackSpan + Math.max(0.01, (duration - attackSpan) * NEWS_CHIME_BODY_FRACTION),
    );
  const bodyLevel = Math.max(floor, peakGain * NEWS_CHIME_BODY_LEVEL_RATIO);

  if (
    typeof param.setValueAtTime === "function" &&
    typeof param.linearRampToValueAtTime === "function" &&
    typeof param.exponentialRampToValueAtTime === "function"
  ) {
    param.setValueAtTime(floor, start);
    param.linearRampToValueAtTime(Math.max(floor, peakGain), attackEnd);
    param.exponentialRampToValueAtTime(bodyLevel, bodyEnd);
    param.exponentialRampToValueAtTime(floor, start + duration);
  } else {
    param.value = peakGain;
  }

  const stopAt = start + duration + 0.02;
  osc.connect(gain);
  gain.connect(destination);
  osc.start(start);
  osc.stop(stopAt);
  return { oscillator: osc, stopAt };
}

export type PlayNewsChimeOptions = {
  /** Playback volume percentage in [0, 100]. Defaults to 80%. */
  volume?: number;
  /** Optional trigger classification ("chime" for live alerts, "test" for manual preview). */
  kind?: "chime" | "test";
};

/**
 * Plays a clear, bell-like two-tone "ding—dong" notification chime (A5 -> D6, 0.68s)
 * with subtle 2nd/3rd harmonics for laptop speaker clarity, scalable master volume,
 * per-context monophonic overlap protection (short fade-out before starting a new voice),
 * and a shared DynamicsCompressor safety limiter so output never clips under any trigger rate.
 */
export function playNewsChime(
  ctx: AudioContextLike,
  options?: PlayNewsChimeOptions | number,
): boolean {
  const requestedVolume =
    typeof options === "number" ? options : (options?.volume ?? NEWS_SOUND_DEFAULT_VOLUME);
  const kind: "chime" | "test" =
    typeof options === "object" && options?.kind === "test" ? "test" : "chime";
  const masterGainValue = newsSoundVolumeToGain(requestedVolume);
  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
  const state = getContextState(ctx);

  if (masterGainValue <= 0) {
    // Muting a preview never interrupts an active or queued live news chime.
    fadeOutVoices(state, now, kind === "test" ? TEST_VOICE_KINDS : ALL_VOICE_KINDS);
    return false;
  }

  let voiceStart: number;
  if (kind === "test") {
    // Prune ended voices and check if any live news ("chime") is queued or playing.
    state.voices = state.voices.filter((voice) => voice.endTime > now);
    let activeNewsEnd = 0;
    let queuedTestVoice: ActiveChimeVoice | null = null;
    for (const voice of state.voices) {
      if (voice.kind === "chime" && !voice.fadingOut && voice.endTime > activeNewsEnd) {
        activeNewsEnd = voice.endTime;
      } else if (voice.kind === "test" && !voice.fadingOut && voice.startTime > now) {
        queuedTestVoice = voice;
      }
    }

    if (activeNewsEnd > now) {
      // News priority: never interrupt or cancel a queued/playing news chime.
      // Coalesce repeated preview clicks during the news chime into a single deferred preview.
      if (queuedTestVoice && queuedTestVoice.startTime >= activeNewsEnd - 1e-6) {
        const param = queuedTestVoice.masterGain.gain;
        param.cancelScheduledValues?.(now);
        setAudioParam(param, masterGainValue, queuedTestVoice.startTime);
        queuedTestVoice.masterGainValue = masterGainValue;
        return true;
      }
      const fadeUntil = fadeOutVoices(state, now, TEST_VOICE_KINDS);
      voiceStart = Math.max(activeNewsEnd, fadeUntil);
    } else {
      voiceStart = fadeOutVoices(state, now, TEST_VOICE_KINDS);
    }
  } else {
    // Live news ("chime") takes priority: fade out any active preview or cancel queued previews.
    voiceStart = fadeOutVoices(state, now, ALL_VOICE_KINDS);
  }

  const masterGain = ctx.createGain();
  setAudioParam(masterGain.gain, masterGainValue, voiceStart);

  const outputTarget = getOrCreateLimiterOutput(ctx, state, now);
  masterGain.connect(outputTarget);

  const oscillators: OscillatorLike[] = [];
  let tailOsc: OscillatorLike | null = null;
  let maxStopAt = -Infinity;

  for (const note of NEWS_CHIME_NOTES) {
    for (const partial of NEWS_CHIME_PARTIALS) {
      const scheduled = schedulePartial(ctx, masterGain, voiceStart, {
        frequency: note.frequency * partial.harmonic,
        type: partial.type,
        startOffset: note.startOffset,
        duration: note.duration * partial.durationScale,
        peakGain: note.basePeakGain * partial.weight,
      });
      oscillators.push(scheduled.oscillator);
      if (scheduled.stopAt >= maxStopAt) {
        maxStopAt = scheduled.stopAt;
        tailOsc = scheduled.oscillator;
      }
    }
  }

  let disconnected = false;
  const disconnectOnce = () => {
    if (disconnected) return;
    disconnected = true;
    try {
      masterGain.disconnect?.();
    } catch {
      // Ignore disconnect errors on torn-down contexts.
    }
    const idx = state.voices.indexOf(voice);
    if (idx !== -1) state.voices.splice(idx, 1);
  };

  const voice: ActiveChimeVoice = {
    kind,
    masterGain,
    oscillators,
    masterGainValue,
    startTime: voiceStart,
    endTime: maxStopAt,
    fadeEndTime: maxStopAt,
    fadingOut: false,
    disconnectOnce,
  };
  state.voices.push(voice);

  if (tailOsc && typeof masterGain.disconnect === "function") {
    try {
      tailOsc.onended = disconnectOnce;
    } catch {
      // Minimal mocks may not allow writing oscillator.onended.
    }
  }

  return true;
}

export type NewsAudioController = {
  getState: () => AudioUnlockState;
  unlock: () => Promise<boolean>;
  play: (volume?: number) => Promise<boolean>;
  testPlay: (volume?: number) => Promise<boolean>;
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

  const playWithKind = async (
    volume: number,
    kind: "chime" | "test",
  ): Promise<boolean> => {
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
      setState("unlocked");
      return playNewsChime(ctx, { volume, kind });
    } catch {
      return false;
    }
  };

  const play = async (volume = NEWS_SOUND_DEFAULT_VOLUME): Promise<boolean> => {
    return playWithKind(volume, "chime");
  };

  const testPlay = async (volume = NEWS_SOUND_DEFAULT_VOLUME): Promise<boolean> => {
    const ok = await unlock();
    if (!ok) return false;
    return playWithKind(volume, "test");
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
      contextStates.delete(closing);
      try {
        void closing.close?.();
      } catch {
        // Ignore close errors.
      }
    },
  };
}
