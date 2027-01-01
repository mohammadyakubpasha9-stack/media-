import { KokoroTTS } from "kokoro-js";
import type { PipelineConfig } from "../config";

export interface TtsProvider {
  synthesize(text: string): Promise<{ samples: Float32Array; sampleRate: number }>;
}

// Kokoro pads each clip with ~0.3-0.5 s of silence; trim to a short pad so captions stay tight and the QA trailing-silence gate passes.
export function trimSilence(samples: Float32Array, sampleRate: number, threshold = 0.002, padSec = 0.01): Float32Array {
  let first = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) { if (Math.abs(samples[i]!) > threshold) { first = i; break; } }
  if (first < 0) return samples;
  for (let i = samples.length - 1; i >= first; i--) { if (Math.abs(samples[i]!) > threshold) { last = i; break; } }
  const pad = Math.round(padSec * sampleRate);
  return samples.slice(Math.max(0, first - pad), Math.min(samples.length, last + 1 + pad));
}

export class KokoroTtsProvider implements TtsProvider {
  private model: Promise<KokoroTTS> | null = null;
  constructor(private readonly voice: PipelineConfig["voice"]) {}
  private getModel(): Promise<KokoroTTS> {
    this.model ??= KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", { dtype: "q8", device: "cpu" });
    return this.model;
  }
  async synthesize(text: string): Promise<{ samples: Float32Array; sampleRate: number }> {
    const tts = await this.getModel();
    const audio = await tts.generate(text, { voice: this.voice.voice as never, speed: this.voice.speed });
    return { samples: trimSilence(audio.audio as Float32Array, audio.sampling_rate), sampleRate: audio.sampling_rate };
  }
}
