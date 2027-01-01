import { describe, expect, it } from "vitest";
import { trimSilence } from "../../src/audio/tts";

describe("trimSilence", () => {
  const sr = 24000;

  it("trims leading and trailing silence while keeping a short pad", () => {
    const samples = new Float32Array(sr);
    for (let i = 12000; i < 18000; i++) samples[i] = 0.5;
    const out = trimSilence(samples, sr, 0.002, 0.01);
    expect(out.length).toBe(6000 + 2 * 240);
    expect(out[0]).toBe(0);
    expect(out[240]).toBe(0.5);
    expect(out[out.length - 241]).toBe(0.5);
    expect(out[out.length - 1]).toBe(0);
  });

  it("returns the input when no sample is above the threshold", () => {
    const silent = new Float32Array(1000);
    expect(trimSilence(silent, sr)).toBe(silent);
  });

  it("keeps the full clip when it is already tight at both ends", () => {
    const tight = new Float32Array(480).fill(0.2);
    expect(trimSilence(tight, sr).length).toBe(480);
  });
});
