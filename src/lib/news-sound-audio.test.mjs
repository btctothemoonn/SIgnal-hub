import assert from "node:assert/strict";
import test from "node:test";
import {
  applyNewsChimeLimiterCurve,
  createNewsAudioController,
  estimateNewsChimePeakGain,
  NEWS_CHIME_HEADROOM_CEILING,
  NEWS_CHIME_LIMITER_CONFIG,
  NEWS_CHIME_NOTES,
  NEWS_CHIME_PARTIALS,
  NEWS_CHIME_TOTAL_DURATION_S,
  newsSoundVolumeToGain,
  playNewsChime,
} from "./news-sound-audio.ts";
import { NEWS_SOUND_DEFAULT_VOLUME } from "./news-sound-config.ts";

function createFakeAudioContextCtor(
  initialState = "suspended",
  { withCompressor = true } = {},
) {
  const instances = [];
  class FakeAudioContext {
    constructor() {
      this.state = initialState;
      this.currentTime = 1.0;
      this.destination = { kind: "destination" };
      this.oscillators = [];
      this.gains = [];
      this.compressors = [];
      this.resumes = 0;
      this.closed = false;
      this.listeners = new Set();
      instances.push(this);
    }
    createOscillator() {
      const freqCalls = [];
      const osc = {
        type: "sine",
        frequency: {
          value: 0,
          setValueAtTime: (v, t) => {
            osc.frequency.value = v;
            freqCalls.push([v, t]);
          },
        },
        freqCalls,
        connectedTo: null,
        startedAt: null,
        stoppedAt: null,
        onended: null,
        connect: (dest) => {
          osc.connectedTo = dest;
        },
        start: (t) => {
          osc.startedAt = t;
        },
        stop: (t) => {
          osc.stoppedAt = t;
        },
      };
      this.oscillators.push(osc);
      return osc;
    }
    createGain() {
      const calls = [];
      const gain = {
        calls,
        disconnected: false,
        gain: {
          value: 0,
          setValueAtTime: (v, t) => {
            gain.gain.value = v;
            calls.push(["set", v, t]);
          },
          linearRampToValueAtTime: (v, t) => {
            gain.gain.value = v;
            calls.push(["linear", v, t]);
          },
          exponentialRampToValueAtTime: (v, t) => {
            gain.gain.value = v;
            calls.push(["exp", v, t]);
          },
          cancelScheduledValues: (t) => {
            calls.push(["cancel", t]);
          },
        },
        connectedTo: null,
        connect: (dest) => {
          gain.connectedTo = dest;
        },
        disconnect: () => {
          gain.disconnected = true;
        },
      };
      this.gains.push(gain);
      return gain;
    }
    async resume() {
      this.resumes += 1;
      this.state = "running";
      for (const listener of this.listeners) listener();
    }
    async close() {
      this.closed = true;
    }
    addEventListener(_type, listener) {
      this.listeners.add(listener);
    }
    removeEventListener(_type, listener) {
      this.listeners.delete(listener);
    }
  }
  if (withCompressor) {
    FakeAudioContext.prototype.createDynamicsCompressor = function createDynamicsCompressor() {
      const makeParam = () => {
        const param = {
          value: 0,
          setValueAtTime: (v) => {
            param.value = v;
          },
        };
        return param;
      };
      const comp = {
        threshold: makeParam(),
        knee: makeParam(),
        ratio: makeParam(),
        attack: makeParam(),
        release: makeParam(),
        connectedTo: null,
        connect: (dest) => {
          comp.connectedTo = dest;
        },
      };
      this.compressors.push(comp);
      return comp;
    };
  }
  return { Ctor: FakeAudioContext, instances };
}

test("newsSoundVolumeToGain maps 0-100% monotonically with clamping and default fallback", () => {
  assert.equal(newsSoundVolumeToGain(0), 0);
  assert.equal(newsSoundVolumeToGain(-25), 0);
  assert.equal(newsSoundVolumeToGain(100), 1);
  assert.equal(newsSoundVolumeToGain(180), 1);
  assert.equal(newsSoundVolumeToGain(Number.NaN), newsSoundVolumeToGain(NEWS_SOUND_DEFAULT_VOLUME));

  const samples = [0, 10, 25, 50, 80, 100].map((pct) => newsSoundVolumeToGain(pct));
  for (let i = 1; i < samples.length; i += 1) {
    assert.ok(samples[i] > samples[i - 1], `expected gain(${i}) > gain(${i - 1})`);
  }
  // Default 80% sits in the loud-yet-headroom-preserving perceptual range
  assert.ok(samples[4] > 0.7 && samples[4] < 0.78);
});

test("playNewsChime synthesizes a brighter 0.68s harmonic ding-dong chime routed through a shared limiter", () => {
  const { Ctor } = createFakeAudioContextCtor("running", { withCompressor: true });
  const ctx = new Ctor();
  const played = playNewsChime(ctx);

  assert.equal(played, true);
  assert.equal(ctx.oscillators.length, NEWS_CHIME_NOTES.length * NEWS_CHIME_PARTIALS.length);
  // 1 master gain + 6 partial gains
  assert.equal(ctx.gains.length, 1 + NEWS_CHIME_NOTES.length * NEWS_CHIME_PARTIALS.length);
  assert.equal(ctx.compressors.length, 1);

  const comp = ctx.compressors[0];
  assert.equal(comp.connectedTo, ctx.destination);
  assert.equal(comp.threshold.value, NEWS_CHIME_LIMITER_CONFIG.threshold);
  assert.equal(comp.knee.value, NEWS_CHIME_LIMITER_CONFIG.knee);
  assert.equal(comp.ratio.value, NEWS_CHIME_LIMITER_CONFIG.ratio);
  assert.equal(comp.attack.value, NEWS_CHIME_LIMITER_CONFIG.attack);
  assert.equal(comp.release.value, NEWS_CHIME_LIMITER_CONFIG.release);

  const masterGain = ctx.gains[0];
  assert.equal(masterGain.connectedTo, comp);
  assert.equal(masterGain.gain.value, newsSoundVolumeToGain(NEWS_SOUND_DEFAULT_VOLUME));

  // Verify fundamentals + 2nd & 3rd harmonics for both A5 (880 Hz) and D6 (1174.66 Hz)
  const freqs = ctx.oscillators.map((osc) => Number(osc.frequency.value.toFixed(2)));
  assert.deepEqual(freqs, [880, 1760, 2640, 1174.66, 2349.32, 3523.98]);

  // Verify total chime length sits within 0.6–0.8s and dong starts after ding
  assert.ok(NEWS_CHIME_TOTAL_DURATION_S >= 0.6 && NEWS_CHIME_TOTAL_DURATION_S <= 0.8);
  const dingOsc = ctx.oscillators[0];
  const dongOsc = ctx.oscillators[3];
  assert.ok(dongOsc.startedAt > dingOsc.startedAt);
  const audibleSpan = dongOsc.stoppedAt - dingOsc.startedAt - 0.02;
  assert.ok(audibleSpan >= 0.6 && audibleSpan <= 0.8, `expected 0.6-0.8s audible span, got ${audibleSpan}`);

  // All partial gains connect to masterGain
  for (const partialGain of ctx.gains.slice(1)) {
    assert.equal(partialGain.connectedTo, masterGain);
  }

  // Subsequent chime after previous finished reuses the same shared limiter on the context
  ctx.currentTime = 3.0;
  playNewsChime(ctx, { volume: 50 });
  assert.equal(ctx.compressors.length, 1);
  const secondMasterGain = ctx.gains[7];
  assert.equal(secondMasterGain.connectedTo, comp);
  assert.equal(secondMasterGain.gain.value, newsSoundVolumeToGain(50));

  // Tail oscillator cleans up per-chime masterGain on ended
  dongOsc.onended?.();
  assert.equal(masterGain.disconnected, true);
});

test("rapid overlapping previews fade out prior voices cleanly before starting replacement, even when compressor creation throws", () => {
  const { Ctor } = createFakeAudioContextCtor("running", { withCompressor: true });
  const ctx = new Ctor();
  ctx.createDynamicsCompressor = () => {
    throw new Error("compressor unavailable");
  };

  // Trigger #1 at t = 1.0s (no compressor fallback -> connects directly to destination)
  assert.equal(playNewsChime(ctx, { volume: 100, kind: "test" }), true);
  const firstMaster = ctx.gains[0];
  assert.equal(firstMaster.connectedTo, ctx.destination);
  assert.equal(ctx.oscillators[0].startedAt, 1.0);

  // Trigger #2 (another preview) at t = 1.2s (200ms later while #1 is still sounding)
  ctx.currentTime = 1.2;
  assert.equal(playNewsChime(ctx, { volume: 100, kind: "test" }), true);

  // Prior preview ramps linearly down to 0 over 12ms and stops before new preview starts
  const fadeRamp = firstMaster.calls.find(([kind, val]) => kind === "linear" && val === 0);
  assert.ok(fadeRamp, "expected linear fade-out to 0 on prior masterGain");
  const fadeEndTime = fadeRamp[2];
  assert.ok(fadeEndTime > 1.2 && fadeEndTime <= 1.22);
  const secondStart = ctx.oscillators[6].startedAt;
  assert.ok(secondStart >= fadeEndTime - 1e-9, `expected replacement start ${secondStart} >= fadeEnd ${fadeEndTime}`);

  // Same-instant preview retrigger (t = 1.2s again while #2 is queued at fadeEndTime) zeroes #2 immediately
  assert.equal(playNewsChime(ctx, { volume: 80, kind: "test" }), true);
  const secondMaster = ctx.gains[7];
  assert.equal(secondMaster.gain.value, 0);
  const thirdStart = ctx.oscillators[12].startedAt;
  assert.ok(thirdStart >= fadeEndTime - 1e-9);

  // Triggering volume 0 while a preview voice is active silences it cleanly without scheduling new oscillators
  ctx.currentTime = 1.3;
  assert.equal(playNewsChime(ctx, { volume: 0, kind: "test" }), false);
  assert.equal(ctx.oscillators.length, 18);
  const thirdMaster = ctx.gains[14];
  assert.ok(
    thirdMaster.calls.some(([kind, val]) => kind === "linear" && val === 0),
    "expected active preview voice to fade out when muted to 0%",
  );
});

test("news chime has priority over preview: news fades active preview, while previews during news defer and coalesce", () => {
  const { Ctor } = createFakeAudioContextCtor("running", { withCompressor: true });
  const ctx = new Ctor();

  // 1) 0ms preview -> 200ms news -> 208ms preview -> 250ms preview (different volume)
  ctx.currentTime = 1.0;
  assert.equal(playNewsChime(ctx, { volume: 100, kind: "test" }), true);
  const preview1Master = ctx.gains[0];

  ctx.currentTime = 1.2;
  assert.equal(playNewsChime(ctx, { volume: 100, kind: "chime" }), true);
  // Active preview fades out over 12ms; news starts at 1.212s
  assert.ok(preview1Master.calls.some(([kind, val]) => kind === "linear" && val === 0));
  const newsMaster = ctx.gains[7];
  const newsStart = ctx.oscillators[6].startedAt;
  const newsEnd = ctx.oscillators[9].stoppedAt; // dong fundamental stopAt = start + 0.68 + 0.02
  assert.ok(Math.abs(newsStart - 1.212) < 1e-6);

  // 208ms preview arrives while news is queued for 212ms -> MUST NOT cancel/fade news, defers to newsEnd
  ctx.currentTime = 1.208;
  assert.equal(playNewsChime(ctx, { volume: 100, kind: "test" }), true);
  assert.equal(
    newsMaster.calls.some(([, val]) => val === 0),
    false,
    "news chime must never be zeroed or faded by a subsequent preview",
  );
  const deferredPreviewMaster = ctx.gains[14];
  const deferredPreviewStart = ctx.oscillators[12].startedAt;
  assert.ok(
    deferredPreviewStart >= newsEnd - 1e-6,
    `expected deferred preview start ${deferredPreviewStart} >= newsEnd ${newsEnd}`,
  );
  assert.equal(ctx.oscillators.length, 18);

  // Additional preview clicks during the same news chime coalesce into the single deferred preview
  ctx.currentTime = 1.3;
  assert.equal(playNewsChime(ctx, { volume: 50, kind: "test" }), true);
  assert.equal(ctx.oscillators.length, 18, "repeated preview during news must coalesce without new oscillators");
  assert.equal(deferredPreviewMaster.gain.value, newsSoundVolumeToGain(50));

  // Muting a preview (volume 0) during news cancels only the deferred preview, never the news chime
  ctx.currentTime = 1.35;
  assert.equal(playNewsChime(ctx, { volume: 0, kind: "test" }), false);
  assert.equal(deferredPreviewMaster.gain.value, 0);
  assert.equal(
    newsMaster.calls.some(([, val]) => val === 0),
    false,
    "muting preview must not silence active news chime",
  );

  // 2) Reverse same-tick order: news at 3.0s then preview at 3.0s -> news plays untouched, preview defers
  ctx.currentTime = 3.0;
  assert.equal(playNewsChime(ctx, { volume: 80, kind: "chime" }), true);
  const news2Master = ctx.gains[21];
  const news2Start = ctx.oscillators[18].startedAt;
  const news2End = ctx.oscillators[21].stoppedAt;
  assert.equal(news2Start, 3.0);

  assert.equal(playNewsChime(ctx, { volume: 80, kind: "test" }), true);
  assert.equal(news2Master.calls.some(([, val]) => val === 0), false);
  const deferredPreview2Start = ctx.oscillators[24].startedAt;
  assert.ok(deferredPreview2Start >= news2End - 1e-6);
});

test("playNewsChime gracefully falls back to destination when DynamicsCompressor is unavailable and stays silent at 0%", () => {
  const { Ctor } = createFakeAudioContextCtor("running", { withCompressor: false });
  const ctx = new Ctor();

  assert.equal(playNewsChime(ctx, { volume: 0 }), false);
  assert.equal(ctx.oscillators.length, 0);
  assert.equal(ctx.gains.length, 0);

  assert.equal(playNewsChime(ctx, { volume: 60 }), true);
  assert.equal(ctx.gains[0].connectedTo, ctx.destination);
  assert.equal(ctx.gains[0].gain.value, newsSoundVolumeToGain(60));
});

test("peak loudness increases >=3x at default 80% while combined unlimited and limited peaks never clip at any volume", () => {
  const oldDingPeak = 0.16;
  const oldDongPeak = 0.18;
  const defaultScale = newsSoundVolumeToGain(NEWS_SOUND_DEFAULT_VOLUME);
  const newDefaultDing = NEWS_CHIME_NOTES[0].basePeakGain * defaultScale;
  const newDefaultDong = NEWS_CHIME_NOTES[1].basePeakGain * defaultScale;
  assert.ok(newDefaultDing / oldDingPeak >= 3, `expected >=3x ding peak, got ${newDefaultDing / oldDingPeak}`);
  assert.ok(newDefaultDong / oldDongPeak >= 3, `expected >=3x dong peak, got ${newDefaultDong / oldDongPeak}`);

  // Zero volume has zero peak
  assert.equal(estimateNewsChimePeakGain(0, { limited: false }), 0);
  assert.equal(estimateNewsChimePeakGain(0, { limited: true }), 0);

  // Every volume 1..100 stays strictly below 0.80 headroom ceiling even under worst-case overlap
  let prevLimited = 0;
  for (const volume of [10, 25, 50, 80, 90, 100]) {
    const unlimitedPeak = estimateNewsChimePeakGain(volume, { limited: false });
    const limitedPeak = estimateNewsChimePeakGain(volume, { limited: true });
    assert.ok(
      unlimitedPeak <= NEWS_CHIME_HEADROOM_CEILING,
      `volume ${volume}% unlimited peak ${unlimitedPeak} exceeded ${NEWS_CHIME_HEADROOM_CEILING}`,
    );
    assert.ok(
      limitedPeak <= NEWS_CHIME_HEADROOM_CEILING,
      `volume ${volume}% limited peak ${limitedPeak} exceeded ${NEWS_CHIME_HEADROOM_CEILING}`,
    );
    assert.ok(limitedPeak <= unlimitedPeak + 1e-9);
    assert.ok(limitedPeak > prevLimited, `expected monotonic peak at ${volume}%`);
    prevLimited = limitedPeak;
  }

  // Limiter tames extreme multi-chime overlaps (e.g., 1.5 linear -> strictly < 0.85, never clips >= 1.0)
  const clampedOverlap = applyNewsChimeLimiterCurve(1.5);
  assert.ok(clampedOverlap < 0.85, `expected limiter to tame 1.5 peak below 0.85, got ${clampedOverlap}`);
});

test("audio controller starts locked until user gesture unlocks it, then plays chimes at requested volume", async () => {
  const { Ctor, instances } = createFakeAudioContextCtor("suspended");
  const states = [];
  const controller = createNewsAudioController({
    getAudioContextCtor: () => Ctor,
    onStateChange: (state) => states.push(state),
  });

  // No eager AudioContext creation before user gesture
  assert.equal(controller.getState(), "locked");
  assert.equal(instances.length, 0);
  assert.equal(await controller.play(80), false);

  // Unlock transitions to unlocked
  assert.equal(await controller.unlock(), true);
  assert.equal(controller.getState(), "unlocked");
  assert.equal(instances.length, 1);
  assert.equal(instances[0].resumes, 1);
  assert.deepEqual(states, ["unlocked"]);

  // Play emits 6 harmonic oscillators (2 notes x 3 partials) at 40% volume
  assert.equal(await controller.play(40), true);
  assert.equal(instances[0].oscillators.length, 6);
  assert.equal(instances[0].gains[0].gain.value, newsSoundVolumeToGain(40));

  // Volume 0% skips playback cleanly while keeping context unlocked
  assert.equal(await controller.play(0), false);
  assert.equal(instances[0].oscillators.length, 6);
  assert.equal(controller.getState(), "unlocked");

  // testPlay honors requested volume
  assert.equal(await controller.testPlay(100), true);
  assert.equal(instances[0].oscillators.length, 12);
  assert.equal(instances[0].gains[7].gain.value, newsSoundVolumeToGain(100));

  controller.dispose();
  assert.equal(instances[0].closed, true);
});
