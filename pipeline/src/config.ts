import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const FormatBudget = z.object({ minSec: z.number().positive(), maxSec: z.number().positive(), minWords: z.number().int().positive(), maxWords: z.number().int().positive() });

export const BrandSchema = z.object({
  name: z.string().min(1).max(40), handle: z.string().min(1).max(40).nullable(),
  // Optional presenter image bundled from remotion/public (for example "brand/avatar.png"); absent keeps the animated host mark.
  avatarImage: z.string().min(1).optional(),
  tagline: z.string().min(1), cta: z.string().min(1).max(120), disclosureText: z.string().min(1),
  colors: z.object({ background: Hex, primary: Hex, accent: Hex, text: Hex, muted: Hex, success: Hex, danger: Hex }),
  fonts: z.object({ headline: z.string().min(1), body: z.string().min(1) })
});

export const ScheduleSchema = z.object({
  timezone: z.literal("Asia/Kolkata"), researchTime: z.string().regex(/^\d{2}:\d{2}$/), autoSlotTime: z.string().regex(/^\d{2}:\d{2}$/), reminderTime: z.string().regex(/^\d{2}:\d{2}$/), reconcileMorningTime: z.string().regex(/^\d{2}:\d{2}$/), autoSlotBufferMinutes: z.number().int().min(0).max(60), draftTtlHours: z.number().positive()
});

export const ModelsSchema = z.object({
  tierOrder: z.array(z.enum(["opencode", "openrouter", "google"])).min(1), dailyLogicalCallCap: z.number().int().positive(), dailyProviderAttemptCap: z.number().int().positive(), perCallTimeoutSec: z.number().int().positive(), maxAttemptsPerTier: z.number().int().min(1).max(3),
  tiers: z.object({
    opencode: z.object({ model: z.string().min(1), allowlist: z.array(z.string().min(1)).min(1) }),
    openrouter: z.object({ model: z.string(), requireFreeSuffix: z.boolean() }),
    google: z.object({ model: z.string().min(1), allowlist: z.array(z.string().min(1)).min(1) })
  })
});

export const PipelineConfigSchema = z.object({
  editorial: z.object({
    candidateWindowHours: z.number().int().positive(), extendedWindowHours: z.number().int().positive(), minClustersForNormalWindow: z.number().int().positive(), maxDraftsPerDay: z.number().int().min(1).max(2), maxScreenshotsPerDraft: z.number().int().positive(), maxRevisionsPerDraft: z.number().int().min(0).max(3),
    officialDomains: z.array(z.string().min(1)).min(1), officialGitHubOwners: z.array(z.string().min(1)).min(1), officialHuggingFaceOrgs: z.array(z.string().min(1)).min(1)
  }),
  voice: z.object({ provider: z.literal("kokoro"), voice: z.string().min(1), speed: z.number().positive(), loudnessLufs: z.number(), truePeakDbtp: z.number(), segmentGapMs: z.number().int().min(0), sampleRateHz: z.literal(24000) }),
  render: z.object({ width: z.literal(1080), height: z.literal(1920), fps: z.literal(30), crf: z.number().int(), preset: z.string(), audioBitrate: z.string(), maxFinalSizeMb: z.number(), previewWidth: z.literal(720), previewHeight: z.literal(1280), previewCrf: z.number().int(), previewAudioBitrate: z.string(), maxPreviewSizeMb: z.number(), renderConcurrency: z.number().int().min(1).max(4) }),
  loop: z.object({ maxPHashDistance: z.number().int(), maxBoundaryRmsDeltaDb: z.number(), maxTrailingSilenceMs: z.number() }),
  qa: z.object({ durationToleranceSec: z.number(), captionSyncToleranceSec: z.number(), minMeanVolumeDb: z.number() }),
  formats: z.object({ single_explainer: FormatBudget, roundup: FormatBudget, tool_spotlight: FormatBudget })
});

export const AccountsSchema = z.object({ youtube: z.string(), instagram: z.string() });

export type BrandConfig = z.infer<typeof BrandSchema>;
export type ScheduleConfig = z.infer<typeof ScheduleSchema>;
export type ModelsConfig = z.infer<typeof ModelsSchema>;
export type PipelineConfig = z.infer<typeof PipelineConfigSchema>;
export type AccountsConfig = z.infer<typeof AccountsSchema>;
export interface AppConfig { brand: BrandConfig; schedule: ScheduleConfig; models: ModelsConfig; pipeline: PipelineConfig; accounts: AccountsConfig; }

function readYaml(path: string): unknown { return parseYaml(readFileSync(path, "utf8")); }

export function applyModelEnvOverrides(models: ModelsConfig, env: NodeJS.ProcessEnv): ModelsConfig {
  const next = structuredClone(models);
  if (env.OPENCODE_MODEL) next.tiers.opencode.model = env.OPENCODE_MODEL;
  if (env.OPENROUTER_MODEL) next.tiers.openrouter.model = env.OPENROUTER_MODEL;
  if (env.GEMINI_MODEL) next.tiers.google.model = env.GEMINI_MODEL;
  return next;
}

export function loadConfig(rootDir = process.cwd(), env: NodeJS.ProcessEnv = process.env): AppConfig {
  const at = (name: string) => resolve(rootDir, "config", name);
  return {
    brand: BrandSchema.parse(readYaml(at("brand.yml"))),
    schedule: ScheduleSchema.parse(readYaml(at("schedule.yaml"))),
    models: applyModelEnvOverrides(ModelsSchema.parse(readYaml(at("models.yaml"))), env),
    pipeline: PipelineConfigSchema.parse(readYaml(at("pipeline.yml"))),
    accounts: AccountsSchema.parse(JSON.parse(readFileSync(at("accounts.json"), "utf8")))
  };
}
