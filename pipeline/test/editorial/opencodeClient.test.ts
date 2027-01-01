import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../../src/config";
import { AllTiersFailedError, isAllowedModel, modelSubprocessEnv, ModelBudgetExceededError, NoModelTierAvailableError, OpenCodeClient, type CommandRunner } from "../../src/editorial/opencodeClient";
import { readUsage, usagePath } from "../../src/editorial/usageLog";

const schema = z.object({ ok: z.literal(true), n: z.number() });
const env = { OPENCODE_API_KEY: "k1", OPENROUTER_API_KEY: "k2", GEMINI_API_KEY: "k3", OPENROUTER_MODEL: "deepseek/deepseek-chat:free" };
const modelOf = (args: string[]) => args[args.indexOf("--model") + 1]!;

function setup(over: { env?: NodeJS.ProcessEnv; runner?: CommandRunner } = {}) {
  const root = mkdtempSync(join(tmpdir(), "llm-"));
  const effectiveEnv = over.env ?? env;
  const cfg = loadConfig(process.cwd(), effectiveEnv).models;
  return { root, cfg, opts: { cwd: process.cwd(), rootDir: root, workDir: join(root, "work"), day: "2026-12-27", config: cfg, env: effectiveEnv, runner: over.runner, listModels: async () => ["deepseek/deepseek-chat:free", "google/gemini-3.5-flash"] } };
}

function seedUsage(root: string, day: string, ledger: { day: string; logicalCalls: number; providerAttempts: number; entries: [] }) {
  mkdirSync(join(root, "state", "usage"), { recursive: true });
  writeFileSync(usagePath(root, day), JSON.stringify(ledger));
}

describe("OpenCodeClient", () => {
  it("retries transient errors on a tier, skips a tier on malformed output, and falls back in order", async () => {
    const calls: string[] = [];
    const argSets: string[][] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      argSets.push(args);
      const model = modelOf(args); calls.push(model);
      if (model === "opencode/deepseek-v4.1-flash-free") return { exitCode: 1, stdout: "", stderr: "HTTP 429 rate limited" };
      if (model === "deepseek/deepseek-chat:free") return { exitCode: 0, stdout: "```json\n{\"ok\": false}\n```", stderr: "" };
      return { exitCode: 0, stdout: "Here you go: {\"ok\": true, \"n\": 7}", stderr: "" };
    };
    const { root, opts } = setup({ runner });
    const client = new OpenCodeClient(opts);
    const result = await client.run({ stage: "plan", prompt: "Make a plan", input: { candidates: [] }, schema });
    expect(result.data).toEqual({ ok: true, n: 7 });
    expect(result.tier).toBe("google");
    expect(calls).toEqual(["opencode/deepseek-v4.1-flash-free", "opencode/deepseek-v4.1-flash-free", "deepseek/deepseek-chat:free", "google/gemini-3.5-flash"]);
    expect(argSets).toHaveLength(4);
    for (const args of argSets) {
      expect(args.slice(0, 4)).toEqual(["run", "--standalone", "--agent", "pipeline-json"]);
      expect(args).toContain("--file");
    }
    expect(readUsage(root, "2026-12-27")).toMatchObject({ logicalCalls: 1, providerAttempts: 4 });
  });

  it("runs the opencode free tier without an API key", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => { calls.push(modelOf(args)); return { exitCode: 0, stdout: "{\"ok\":true,\"n\":1}", stderr: "" }; };
    const { opts } = setup({ env: {}, runner });
    const result = await new OpenCodeClient(opts).run({ stage: "plan", prompt: "p", input: {}, schema });
    expect(result.tier).toBe("opencode");
    expect(calls).toEqual(["opencode/deepseek-v4.1-flash-free"]);
  });

  it("ships a JSON-only agent that denies every tool", () => {
    const agent = readFileSync(join(process.cwd(), ".opencode/agents/pipeline-json.md"), "utf8");
    expect(agent).toContain("mode: primary");
    expect(agent).toMatch(/steps:\s*1\b/);
    expect(agent).toMatch(/action:\s*"\*"/);
    expect(agent).toMatch(/resource:\s*"\*"/);
    expect(agent).toMatch(/effect:\s*deny/);
    expect(agent).toContain("Reply with only the JSON object requested by the user. Never call tools or ask questions.");
  });

  it("passes only model-related environment variables to the opencode child", () => {
    const out = modelSubprocessEnv({ PATH: "p", OPENCODE_API_KEY: "k", ZERNIO_API_KEY: "z", TELEGRAM_BOT_TOKEN: "t", GITHUB_TOKEN: "g" });
    expect(out).toEqual({ PATH: "p", OPENCODE_API_KEY: "k" });
    expect(modelSubprocessEnv({ PATH: "p", OPENCODE_API_KEY: "" })).toEqual({ PATH: "p" });
  });

  it("rejects paid or non-allowlisted models before any call", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => { calls.push(modelOf(args)); return { exitCode: 1, stdout: "", stderr: "boom" }; };
    const { opts, cfg } = setup({ runner });
    expect(isAllowedModel("openrouter", "anthropic/claude-sonnet", cfg, new Set(["anthropic/claude-sonnet"])).ok).toBe(false);
    expect(isAllowedModel("openrouter", "deepseek/deepseek-chat:free", cfg, new Set()).ok).toBe(false);
    expect(isAllowedModel("opencode", "opencode/paid-model", cfg, new Set()).ok).toBe(false);
    expect(isAllowedModel("opencode", "opencode/big-pickle", cfg, new Set()).ok).toBe(true);
    const paidEnv = { ...env, OPENROUTER_MODEL: "anthropic/claude-sonnet" };
    const client = new OpenCodeClient({ ...opts, env: paidEnv, config: loadConfig(process.cwd(), { OPENROUTER_MODEL: "anthropic/claude-sonnet" }).models });
    await expect(client.run({ stage: "plan", prompt: "p", input: {}, schema })).rejects.toBeInstanceOf(AllTiersFailedError);
    expect(calls).toContain("opencode/deepseek-v4.1-flash-free");
    expect(calls).not.toContain("anthropic/claude-sonnet");
    const noTiers = new OpenCodeClient({ ...opts, env: { OPENCODE_MODEL: "opencode/not-allowed" }, config: loadConfig(process.cwd(), { OPENCODE_MODEL: "opencode/not-allowed" }).models, runner });
    await expect(noTiers.run({ stage: "plan", prompt: "p", input: {}, schema })).rejects.toBeInstanceOf(NoModelTierAvailableError);
  });

  it("includes a redacted stderr snippet when a tier fails", async () => {
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "401 Unauthorized: invalid api key sk-test-value" });
    const { opts } = setup({ env: { OPENCODE_API_KEY: "sk-test-value" }, runner });
    const err = await new OpenCodeClient(opts).run({ stage: "plan", prompt: "p", input: {}, schema }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllTiersFailedError);
    expect((err as Error).message).toContain("401 Unauthorized");
    expect((err as Error).message).toContain("[redacted]");
    expect((err as Error).message).not.toContain("sk-test-value");
  });

  it("stops before any call when the logical cap is reached", async () => {
    let calls = 0;
    const runner: CommandRunner = async () => { calls++; return { exitCode: 0, stdout: "{\"ok\":true,\"n\":1}", stderr: "" }; };
    const { root, opts } = setup({ runner });
    seedUsage(root, "2026-12-27", { day: "2026-12-27", logicalCalls: 14, providerAttempts: 0, entries: [] });
    await expect(new OpenCodeClient(opts).run({ stage: "plan", prompt: "p", input: {}, schema })).rejects.toBeInstanceOf(ModelBudgetExceededError);
    expect(calls).toBe(0);
  });

  it("stops mid-invocation when the provider attempt cap is reached", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => { calls.push(modelOf(args)); return { exitCode: 1, stdout: "", stderr: "HTTP 429" }; };
    const { root, opts } = setup({ runner });
    seedUsage(root, "2026-12-27", { day: "2026-12-27", logicalCalls: 0, providerAttempts: 29, entries: [] });
    await expect(new OpenCodeClient(opts).run({ stage: "plan", prompt: "p", input: {}, schema })).rejects.toBeInstanceOf(ModelBudgetExceededError);
    expect(calls).toHaveLength(1);
    expect(readUsage(root, "2026-12-27").providerAttempts).toBe(30);
  });
});
