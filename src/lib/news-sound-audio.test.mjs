import assert from "node:assert/strict";
import test from "node:test";
import { createNewsAudioController, playNewsChime } from "./news-sound-audio.ts";

function createFakeAudioContextCtor(initialState = "suspended") {
  const instances = [];
  class FakeAudioContext {
    constructor() {
      this.state = initialState;
      this.currentTime = 1.0;
      this.destination = { kind: "destination" };
      this.oscillators = [];
      this.gains = [];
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
      const gain = {
        gain: {
          value: 0,
          setValueAtTime: (v) => {
            gain.gain.value = v;
          },
          linearRampToValueAtTime: (v) => {
            gain.gain.value = v;
          },
          exponentialRampToValueAtTime: (v) => {
            gain.gain.value = v;
          },
        },
        connectedTo: null,
        connect: (dest) => {
          gain.connectedTo = dest;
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
  return { Ctor: FakeAudioContext, instances };
}

test("playNewsChime synthesizes a pleasant two-tone ding-dong chime", () => {
  const { Ctor } = createFakeAudioContextCtor("running");
  const ctx = new Ctor();
  playNewsChime(ctx);

  assert.equal(ctx.oscillators.length, 2);
  assert.equal(ctx.gains.length, 2);
  assert.equal(ctx.oscillators[0].frequency.value, 880);
  assert.equal(ctx.oscillators[1].frequency.value, 1174.66);
  assert.ok(ctx.oscillators[1].startedAt > ctx.oscillators[0].startedAt);
  assert.ok(ctx.oscillators[0].stoppedAt > ctx.oscillators[0].startedAt);
  assert.ok(ctx.oscillators[1].stoppedAt > ctx.oscillators[1].startedAt);
  assert.equal(ctx.gains[0].connectedTo, ctx.destination);
  assert.equal(ctx.gains[1].connectedTo, ctx.destination);
});

test("audio controller starts locked until user gesture unlocks it, then plays chimes", async () => {
  const { Ctor, instances } = createFakeAudioContextCtor("suspended");
  const states = [];
  const controller = createNewsAudioController({
    getAudioContextCtor: () => Ctor,
    onStateChange: (state) => states.push(state),
  });

  // No eager AudioContext creation before user gesture
  assert.equal(controller.getState(), "locked");
  assert.equal(instances.length, 0);
  assert.equal(await controller.play(), false);

  // Unlock transitions to unlocked
  assert.equal(await controller.unlock(), true);
  assert.equal(controller.getState(), "unlocked");
  assert.equal(instances.length, 1);
  assert.equal(instances[0].resumes, 1);
  assert.deepEqual(states, ["unlocked"]);

  // Play emits 2 oscillators (ding-dong)
  assert.equal(await controller.play(), true);
  assert.equal(instances[0].oscillators.length, 2);

  controller.dispose();
  assert.equal(instances[0].closed, true);
});
