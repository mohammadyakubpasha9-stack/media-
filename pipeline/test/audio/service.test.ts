import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chunkWords } from "../../src/audio/captions";
import { matchBoundaryRms, rmsDb, runAudioStage, type TtsProvider } from "../../src/audio/service";
import { loadConfig } from "../../src/config";
import type { DraftScript } from "../../src/editorial/schemas";
import { applyTransition } from "../../src/state/transitions";
import { createDraft, readDraft, writeDraft, type CreateDraftInput } from "../../src/state/store";
import { readJson } from "../../src/util/files";
import type { Timeline } from "../../src/render/types";

const cfg = loadConfig(process.cwd(), {});
const DAY = "2026-12-27";
const DRAFT = `${DAY}-auto-001`;

function scriptFor(): DraftScript {
  return {
    draftId: DRAFT, format: "single_explainer", language: "en-IN",
    loop: { enabled: true, openingHookLine: "DeepSeek just dropped V4.", closingBridgeLine: "That is why open weights win.", visualLoopMotif: "pulse" },
    targetDurationSec: 40,
    scenes: [
      { id: "s1", kind: "hook", narration: "DeepSeek just dropped V4. It is open.", onScreenText: "DeepSeek V4", captionLines: ["DeepSeek just dropped V4.", "It is open."], visual: { type: "placeholder_presenter" }, durationSecEstimate: 4 },
      { id: "s2", kind: "cta", narration: "Follow for daily AI updates.", onScreenText: "Follow", captionLines: ["Follow for daily AI updates."], visual: { type: "placeholder_presenter" }, durationSecEstimate: 3 }
    ],
    metadata: { youtubeTitle: "DeepSeek V4", youtubeDescription: "d", youtubeTags: ["ai"], instagramCaption: "c #ai #llm #deepseek", hashtags: ["#ai", "#llm", "#deepseek"], coverText: "DeepSeek V4 is here now", firstComment: "q?", aiDisclosureRequired: true },
    sources: [{ title: "DeepSeek GitHub", url: "https://github.com/deepseek-ai/DeepSeek-V4" }], claims: []
  };
}

function makeDraft(rootDir: string, status: "planned" | "verified", input: Partial<CreateDraftInput> = {}) {
  const draft = createDraft(rootDir, { day: DAY, slot: "auto", format: "single_explainer", title: "DeepSeek V4", company: "deepseek", candidateIds: ["c1"], primarySourceUrl: "https://github.com/deepseek-ai/DeepSeek-V4", sourceUrls: ["https://github.com/deepseek-ai/DeepSeek-V4"], canonicalUrls: ["https://github.com/deepseek-ai/DeepSeek-V4"], entities: [], autoEligible: true, autoBlockReasons: [], confidence: "high", ...input });
  const script = { ...scriptFor(), draftId: draft.draftId };
  const contentDir = join(rootDir, "content", DAY, draft.draftId); mkdirSync(contentDir, { recursive: true });
  writeFileSync(join(contentDir, "script.json"), JSON.stringify(script), "utf8");
  if (status === "verified") {
    let walked = applyTransition(draft, { to: "scripted", actor: "t", note: "t" });
    walked = applyTransition(walked, { to: "verified", actor: "t", note: "t" });
    writeDraft(rootDir, walked);
  }
  return { draft, script };
}

const fakeTts = (failOn?: string): TtsProvider => ({ async synthesize(text) {
  if (failOn && text.includes(failOn)) throw new Error("model load failed");
  const sr = 24000; const samples = new Float32Array(Math.round(sr * 0.6));
  for (let i = 0; i < samples.length; i++) samples[i] = 0.2 * Math.sin(i * 0.05);
  return { samples, sampleRate: sr };
} });

describe("audio service", () => {
  it("lays out scenes, gaps, caption durations and a sub-frame loop-safe tail", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "audio-")); const workDir = join(rootDir, "work");
    makeDraft(rootDir, "verified");
    const copyNormalize = async (raw: string, out: string) => { writeFileSync(out, readFileSync(raw)); };
    const results = await runAudioStage({ cfg, rootDir, workDir, day: DAY, tts: fakeTts(), normalize: copyNormalize });
    expect(results).toEqual([{ draftId: DRAFT, ok: true, durationSec: expect.any(Number) }]);
    const timeline = readJson<Timeline>(join(workDir, DRAFT, "timeline.json"));
    expect(timeline.scenes[0]).toMatchObject({ id: "s1", startSec: 0 });
    expect(timeline.scenes[1]!.startSec).toBeCloseTo(1.44, 6);
    expect(timeline.narrationDurationSec).toBeCloseTo(1.8, 6);
    expect(timeline.durationSec).toBeGreaterThanOrEqual(2.04);
    expect(timeline.durationSec - 2.04).toBeLessThan(1 / 30 + 1e-9);
    expect(timeline.scenes[1]!.endSec).toBeCloseTo(timeline.durationSec, 9);
    expect(timeline.wordCount).toBe(12);
    const captionTotal = timeline.captionChunks.reduce((sum, c) => sum + (c.endSec - c.startSec), 0);
    expect(captionTotal).toBeCloseTo(1.8, 6);
    expect(timeline.captionChunks[0]!.text).toBe("DeepSeek just dropped V4.");
    expect(timeline.captionChunks.at(-1)!.endSec).toBeCloseTo(2.04, 6);
    expect(existsSync(join(workDir, DRAFT, "audio", "narration.wav"))).toBe(true);
    expect(existsSync(join(rootDir, "content", DAY, DRAFT, "captions.srt"))).toBe(true);
    const srt = readFileSync(join(rootDir, "content", DAY, DRAFT, "captions.srt"), "utf8");
    expect(srt).toContain("00:00:00,000 -->");
    expect(readFileSync(join(rootDir, "content", DAY, DRAFT, "transcript.txt"), "utf8")).toContain("DeepSeek just dropped V4.");
  });

  it("marks a draft failed when TTS fails, without throwing", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "audio-")); const workDir = join(rootDir, "work");
    const { draft } = makeDraft(rootDir, "verified");
    const results = await runAudioStage({ cfg, rootDir, workDir, day: DAY, tts: fakeTts("open"), normalize: async (raw, out) => { writeFileSync(out, readFileSync(raw)); } });
    expect(results[0]).toMatchObject({ draftId: draft.draftId, ok: false });
    expect(results[0]!.error).toContain("TTS failed");
    expect(readDraft(rootDir, draft.draftId)).toMatchObject({ status: "failed" });
    expect(readDraft(rootDir, draft.draftId).failureReason).toContain("TTS failed");
  });

  it("matches boundary RMS at the loop seam within tolerance", () => {
    const sr = 24000; const samples = new Float32Array(sr);
    for (let i = 0; i < sr; i++) {
      const amp = i < 2400 ? 0.2 : i >= sr - 2400 ? 0.12 : 0.15;
      samples[i] = amp * Math.sin(i * 0.11);
    }
    const before = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(before).toBeGreaterThan(3);
    const result = matchBoundaryRms(samples, sr, 0.1, 2.5);
    expect(result.gain).toBeGreaterThan(1);
    const after = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(after).toBeLessThanOrEqual(2.5);
    expect([...samples].every((v) => Math.abs(v) <= 0.9)).toBe(true);
  });

  it("crossfades the seam when the speech tail decays far below the onset", () => {
    const sr = 24000; const samples = new Float32Array(sr * 2);
    for (let i = 0; i < samples.length; i++) {
      const amp = i < 2400 ? 0.3 : i > samples.length - 2400 ? 0.012 : 0.15;
      samples[i] = amp * Math.sin(i * 0.11);
    }
    const before = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(before).toBeGreaterThan(10);
    matchBoundaryRms(samples, sr, 0.1, 2.5);
    const after = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(after).toBeLessThanOrEqual(2.5);
    expect([...samples].every((v) => Math.abs(v) <= 0.9)).toBe(true);
  });

  it("trims the residual seam delta after crossfading uneven speech windows", () => {
    const sr = 24000; const samples = new Float32Array(sr * 2);
    for (let i = 0; i < samples.length; i++) {
      let amp = 0.15;
      if (i < 1200) amp = 0.15;
      else if (i < 2400) amp = 0.35;
      else if (i >= samples.length - 2400 && i < samples.length - 1200) amp = 0.002;
      else if (i >= samples.length - 1200) amp = 0.02;
      samples[i] = amp * Math.sin(i * 0.11);
    }
    const before = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(before).toBeGreaterThan(10);
    matchBoundaryRms(samples, sr, 0.1, 2.5);
    const after = Math.abs(rmsDb(samples.subarray(samples.length - 2400)) - rmsDb(samples.subarray(0, 2400)));
    expect(after).toBeLessThanOrEqual(1);
    expect([...samples].every((v) => Math.abs(v) <= 0.9)).toBe(true);
  });

  it("matches the word chunking used by the timeline", () => {
    expect(chunkWords("Follow for daily AI updates.")).toEqual(["Follow for daily", "AI updates."]);
  });
});
