import { SAMPLE_RATE } from "./wav";

export function rmsDb(samples: Float32Array): number {
  if (samples.length === 0) return -120;
  let sum = 0; for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / samples.length);
  return rms <= 1e-9 ? -120 : 20 * Math.log10(rms);
}

// Loop-seam guard: when the first and last windows differ by more than tolerance, first try scaling the
// tail (20 ms ramp, bounded gain, -1 dBFS ceiling). Speech endings often decay 20-30 dB below the onset,
// which bounded gain cannot fix; then apply a symmetric equal-power crossfade between the head and tail
// windows so both windows carry the same average energy and the seam loops without a level jump.
export function matchBoundaryRms(samples: Float32Array, sampleRate = SAMPLE_RATE, windowSec = 0.1, toleranceDb = 2.5): { deltaDb: number; gain: number } {
  const w = Math.min(Math.floor(windowSec * sampleRate), Math.floor(samples.length / 2));
  if (w < 1) return { deltaDb: 0, gain: 1 };
  const headRms = Math.sqrt(samples.subarray(0, w).reduce((s, v) => s + v * v, 0) / w);
  const tail = samples.subarray(samples.length - w);
  const tailRms = Math.sqrt(tail.reduce((s, v) => s + v * v, 0) / w);
  if (headRms <= 1e-5 || tailRms <= 1e-5) return { deltaDb: 0, gain: 1 };
  const deltaDb = 20 * Math.log10(tailRms / headRms);
  if (Math.abs(deltaDb) <= toleranceDb) return { deltaDb, gain: 1 };
  const clamp01 = (v: number): number => Math.max(-0.89, Math.min(0.89, v));
  const neededGain = headRms / tailRms;
  if (neededGain >= 0.7 && neededGain <= 1.4) {
    const gain = neededGain;
    const ramp = Math.min(tail.length, Math.floor(0.02 * sampleRate));
    for (let i = 0; i < tail.length; i++) {
      const t = ramp > 0 && i < ramp ? i / ramp : 1;
      tail[i] = clamp01((tail[i] ?? 0) * (1 + (gain - 1) * t));
    }
    return { deltaDb, gain };
  }
  const head = samples.slice(0, w);
  const tailCopy = samples.slice(samples.length - w);
  for (let i = 0; i < w; i++) {
    const t = (i + 0.5) / w;
    const fadeIn = Math.sin((t * Math.PI) / 2);
    const fadeOut = Math.cos((t * Math.PI) / 2);
    samples[i] = clamp01((head[i] ?? 0) * fadeIn + (tailCopy[i] ?? 0) * fadeOut);
    samples[samples.length - w + i] = clamp01((tailCopy[i] ?? 0) * fadeIn + (head[i] ?? 0) * fadeOut);
  }
  // Trim any residual delta (energy unevenly distributed inside the windows) with an exact tail gain
  // so the seam lands near 0 dB and downstream encoding shifts cannot reopen it past the QA tolerance.
  const targetDb = Math.min(0.5, toleranceDb * 0.25);
  for (let iter = 0; iter < 3; iter++) {
    const h = Math.sqrt(samples.subarray(0, w).reduce((s, v) => s + v * v, 0) / w);
    const t = Math.sqrt(samples.subarray(samples.length - w).reduce((s, v) => s + v * v, 0) / w);
    if (h <= 1e-5 || t <= 1e-5) break;
    if (Math.abs(20 * Math.log10(t / h)) <= targetDb) break;
    const g = Math.max(0.2, Math.min(5, h / t));
    const ramp = Math.min(w, Math.floor(0.02 * sampleRate));
    const tailNow = samples.subarray(samples.length - w);
    for (let i = 0; i < w; i++) {
      const blend = ramp > 0 && i < ramp ? i / ramp : 1;
      tailNow[i] = clamp01((tailNow[i] ?? 0) * (1 + (g - 1) * blend));
    }
  }
  return { deltaDb, gain: neededGain };
}
