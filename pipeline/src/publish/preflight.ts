import { dirname, join } from "node:path";
import { z } from "zod";
import type { AccountsConfig, AppConfig } from "../config";
import { OpenCodeClient, type TierName } from "../editorial/opencodeClient";
import { ensureDir, writeJsonAtomic } from "../util/files";
import { istDay } from "../util/time";
import { createTelegramClient, type TelegramClient } from "./telegram";
import { createZernioClient, type AccountHealth, type ZernioAccount, type ZernioClient } from "./zernio";

const REQUIRED_SECRETS = ["ZERNIO_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"] as const;
const SECRET_ENV_KEYS = ["ZERNIO_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"] as const;
const TIER_KEY_ENV: Record<TierName, string> = { opencode: "OPENCODE_API_KEY", openrouter: "OPENROUTER_API_KEY", google: "GEMINI_API_KEY" };
const TIER_MODEL_VAR: Record<TierName, string> = { opencode: "OPENCODE_MODEL", openrouter: "OPENROUTER_MODEL", google: "GEMINI_MODEL" };
const PLATFORMS = ["youtube", "instagram"] as const;

export type PreflightZernio = Pick<ZernioClient, "listAccounts" | "getAccountHealth">;
export type PreflightTelegram = Pick<TelegramClient, "getMe" | "sendMessage">;
export type PreflightModelSmoke = (args: { cfg: AppConfig; rootDir: string; env: NodeJS.ProcessEnv; now: Date }) => Promise<{ tier: string; model: string }>;
export interface PreflightCheck { id: string; ok: boolean; detail: string; }
export interface PreflightResult { ok: boolean; alertSent: boolean; checks: PreflightCheck[]; }
export interface PreflightArgs {
  cfg: AppConfig; rootDir: string; env?: NodeJS.ProcessEnv; now?: Date;
  zernio?: PreflightZernio; telegram?: PreflightTelegram; smokeModel?: PreflightModelSmoke;
}
export interface SetupArgs { rootDir: string; env?: NodeJS.ProcessEnv; zernio?: Pick<ZernioClient, "listAccounts">; }
export interface SetupResult { accounts: AccountsConfig; configPath: string; accountsList: ZernioAccount[]; }

function errorText(err: unknown): string { return err instanceof Error ? err.message : String(err); }

function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
  let out = text;
  for (const key of SECRET_ENV_KEYS) {
    const value = env[key];
    if (value && value.length >= 3) out = out.split(value).join("[redacted]");
  }
  return out;
}

function activeModelProblems(cfg: AppConfig, env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  for (const tier of new Set(cfg.models.tierOrder)) {
    // The opencode free tier runs keyless through the CLI, so always validate its allowlist;
    // the fallback tiers are only active (and only validated) when their key is present.
    if (tier !== "opencode" && !env[TIER_KEY_ENV[tier]]) continue;
    const model = cfg.models.tiers[tier].model;
    const label = TIER_MODEL_VAR[tier];
    if (tier === "opencode") {
      if (!cfg.models.tiers.opencode.allowlist.includes(model)) problems.push(`${label} ${model || "(unset)"} is not in the opencode allowlist`);
    } else if (tier === "openrouter") {
      if (!model) problems.push(`${label} is not configured for the active openrouter tier`);
      else if (cfg.models.tiers.openrouter.requireFreeSuffix && !model.endsWith(":free")) problems.push(`${label} ${model} is not a :free model`);
    } else if (!cfg.models.tiers.google.allowlist.includes(model)) {
      problems.push(`${label} ${model || "(unset)"} is not in the google allowlist`);
    }
  }
  return problems;
}

function accountProblems(listed: ZernioAccount[], configured: AccountsConfig): string[] {
  const problems: string[] = [];
  if (listed.length > 2) {
    problems.push(`Zernio returned ${listed.length} connected accounts; the free plan covers exactly 2 (YouTube + Instagram). Disconnect extra accounts.`);
  }
  if (configured.youtube && configured.instagram && configured.youtube === configured.instagram) {
    problems.push("config/accounts.json youtube and instagram account ids must be different");
  }
  for (const platform of PLATFORMS) {
    const id = configured[platform];
    if (!id) continue;
    const account = listed.find((a) => a.id === id);
    if (!account) problems.push(`${platform} account id ${id} is not connected in Zernio (run setup)`);
    else if (account.platform.toLowerCase() !== platform) problems.push(`${platform} account id ${id} is a ${account.platform} account in Zernio (expected ${platform})`);
  }
  return problems;
}

function healthProblem(platform: (typeof PLATFORMS)[number], id: string, health: AccountHealth): string | null {
  if (health.canPost && !health.needsReconnect) return null;
  const reasons = [!health.canPost ? "posting not allowed" : null, health.needsReconnect ? "reconnect required" : null].filter(Boolean).join(", ");
  return `${platform} account ${id} is not ready to post (status ${health.status}; ${reasons})`;
}

const SmokeSchema = z.object({ ok: z.literal(true) });

async function defaultModelSmoke(args: { cfg: AppConfig; rootDir: string; env: NodeJS.ProcessEnv; now: Date }): Promise<{ tier: string; model: string }> {
  const client = new OpenCodeClient({
    cwd: args.rootDir, rootDir: args.rootDir, workDir: join(args.rootDir, "work"), day: istDay(args.now),
    config: args.cfg.models, env: args.env, now: () => args.now
  });
  const res = await client.run({
    stage: "preflight",
    prompt: 'Preflight smoke test. Reply with only the JSON object {"ok":true}.',
    input: { check: "preflight" },
    schema: SmokeSchema
  });
  return { tier: res.tier, model: res.model };
}

async function sendPreflightAlert(input: PreflightArgs, env: NodeJS.ProcessEnv, checks: PreflightCheck[]): Promise<boolean> {
  const chatId = env.TELEGRAM_CHAT_ID ?? "";
  if (!chatId || !env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const telegram: PreflightTelegram = input.telegram ?? createTelegramClient(env);
    const lines = checks.filter((c) => !c.ok).map((c) => `• ${c.id}: ${c.detail.slice(0, 300)}`);
    const text = redactSecrets(`🚨 Preflight failed\n${lines.join("\n")}`.slice(0, 4096), env);
    await telegram.sendMessage({ chatId, text });
    return true;
  } catch {
    return false;
  }
}

export async function runPreflight(input: PreflightArgs): Promise<PreflightResult> {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const checks: PreflightCheck[] = [];
  const add = (id: string, ok: boolean, detail: string) => { checks.push({ id, ok, detail: redactSecrets(detail, env) }); };
  const finish = async (): Promise<PreflightResult> => {
    const ok = checks.every((c) => c.ok);
    const alertSent = ok ? false : await sendPreflightAlert(input, env, checks);
    return { ok, alertSent, checks };
  };

  // Gate 1: required secrets (fail fast, no network calls).
  const missing = REQUIRED_SECRETS.filter((key) => !env[key]);
  if (missing.length > 0) {
    add("env", false, `Missing required secret(s): ${missing.join(", ")}`);
    return finish();
  }
  add("env", true, "Required secrets are present");

  // Gate 2: only allowlisted free models on the active tiers (never spend against a paid ID).
  const modelProblems = activeModelProblems(input.cfg, env);
  if (modelProblems.length > 0) {
    add("models.config", false, modelProblems.join("; "));
    return finish();
  }
  add("models.config", true, "Active model tiers use allowlisted free models");

  // Gate 3: account ids must have been written by setup.
  const configured = input.cfg.accounts;
  if (!configured.youtube || !configured.instagram || configured.youtube === configured.instagram) {
    const missingIds = [!configured.youtube ? "youtube" : null, !configured.instagram ? "instagram" : null].filter(Boolean);
    const detail = missingIds.length > 0
      ? `config/accounts.json is missing ${missingIds.join(" and ")} account id(s); run setup to fill them`
      : "config/accounts.json youtube and instagram account ids must be different";
    add("zernio.accounts", false, detail);
    return finish();
  }

  const zernio: PreflightZernio = input.zernio ?? createZernioClient(configured, env);
  let accountsOk = false;
  try {
    const listed = await zernio.listAccounts();
    const problems = accountProblems(listed, configured);
    accountsOk = problems.length === 0;
    add("zernio.accounts", accountsOk, accountsOk
      ? `Connected YouTube (${configured.youtube}) and Instagram (${configured.instagram}) accounts match config/accounts.json`
      : problems.join("; "));
  } catch (err) {
    add("zernio.accounts", false, `ZERNIO_API_KEY / Zernio account check failed: ${errorText(err)}`);
  }
  if (accountsOk) {
    for (const platform of PLATFORMS) {
      const id = configured[platform];
      try {
        const health = await zernio.getAccountHealth(id);
        const problem = healthProblem(platform, id, health);
        add(`zernio.health.${platform}`, problem === null, problem ?? `${platform} account ${id} can post (status ${health.status})`);
      } catch (err) {
        add(`zernio.health.${platform}`, false, `Zernio health check for ${platform} account ${id} failed: ${errorText(err)}`);
      }
    }
  }

  const telegram: PreflightTelegram = input.telegram ?? createTelegramClient(env);
  try {
    const me = await telegram.getMe();
    if (me.is_bot) add("telegram.getMe", true, `Telegram bot @${me.username ?? me.id} is reachable`);
    else add("telegram.getMe", false, "TELEGRAM_BOT_TOKEN / Telegram getMe did not return a bot account");
  } catch (err) {
    add("telegram.getMe", false, `TELEGRAM_BOT_TOKEN / Telegram getMe failed: ${errorText(err)}`);
  }

  // Do not spend a model call when credentials/accounts/Telegram already need fixing.
  if (checks.some((c) => !c.ok)) return finish();

  try {
    const smoke = input.smokeModel ?? defaultModelSmoke;
    const smokeResult = await smoke({ cfg: input.cfg, rootDir: input.rootDir, env, now });
    add("model.smoke", true, `Smoke prompt passed on ${smokeResult.tier} (${smokeResult.model})`);
  } catch (err) {
    add("model.smoke", false, `Model smoke prompt failed: ${errorText(err)}`);
  }
  return finish();
}

export async function setupZernioAccounts(args: SetupArgs): Promise<SetupResult> {
  const env = args.env ?? process.env;
  const zernio: Pick<ZernioClient, "listAccounts"> = args.zernio ?? createZernioClient({ youtube: "", instagram: "" }, env);
  const accountsList = await zernio.listAccounts();
  if (accountsList.length > 2) {
    throw new Error(`Zernio returned ${accountsList.length} connected accounts; the free plan covers exactly 2 (YouTube + Instagram). Disconnect extra accounts before setup.`);
  }
  const youtube = accountsList.filter((a) => a.platform.toLowerCase() === "youtube");
  const instagram = accountsList.filter((a) => a.platform.toLowerCase() === "instagram");
  if (accountsList.length !== 2 || youtube.length !== 1 || instagram.length !== 1) {
    throw new Error(`Expected exactly one YouTube and one Instagram account in Zernio, found ${youtube.length} YouTube and ${instagram.length} Instagram (${accountsList.length} total).`);
  }
  if (youtube[0]!.id === instagram[0]!.id) throw new Error("Zernio returned the same account id for YouTube and Instagram");
  const accounts: AccountsConfig = { youtube: youtube[0]!.id, instagram: instagram[0]!.id };
  const configPath = join(args.rootDir, "config", "accounts.json");
  ensureDir(dirname(configPath));
  writeJsonAtomic(configPath, accounts);
  return { accounts, configPath, accountsList };
}
