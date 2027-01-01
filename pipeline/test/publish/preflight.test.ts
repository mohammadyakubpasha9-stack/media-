import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";
import {
  runPreflight, setupZernioAccounts,
  type PreflightModelSmoke, type PreflightTelegram, type PreflightZernio
} from "../../src/publish/preflight";
import type { AccountHealth, ZernioAccount } from "../../src/publish/zernio";

const cfg = { ...loadConfig(process.cwd(), {}), accounts: { youtube: "yt-1", instagram: "ig-1" } };
const NOW = new Date("2026-12-27T06:00:00.000Z");
const ENV = {
  ZERNIO_API_KEY: "zernio-secret-value",
  TELEGRAM_BOT_TOKEN: "123:telegram-secret",
  TELEGRAM_CHAT_ID: "-100123",
  OPENCODE_API_KEY: "opencode-secret-value"
};
const ACCOUNTS: ZernioAccount[] = [
  { id: "yt-1", platform: "youtube", username: "AI Brief", profileId: "p1", status: "connected" },
  { id: "ig-1", platform: "instagram", username: "ai.brief", profileId: "p1", status: "connected" }
];
const HEALTH: Record<string, AccountHealth> = {
  "yt-1": { id: "yt-1", platform: "youtube", status: "healthy", needsReconnect: false, canPost: true },
  "ig-1": { id: "ig-1", platform: "instagram", status: "healthy", needsReconnect: false, canPost: true }
};

interface HarnessOverrides {
  accounts?: ZernioAccount[];
  health?: Record<string, AccountHealth>;
  listAccounts?: PreflightZernio["listAccounts"];
  getMe?: PreflightTelegram["getMe"];
  sendMessage?: PreflightTelegram["sendMessage"];
  smoke?: PreflightModelSmoke;
}

function harness(overrides: HarnessOverrides = {}) {
  const calls = { listAccounts: 0, health: [] as string[], getMe: 0, messages: [] as string[], smoke: 0 };
  const zernio: PreflightZernio = {
    async listAccounts() {
      calls.listAccounts++;
      return overrides.listAccounts ? overrides.listAccounts() : (overrides.accounts ?? ACCOUNTS);
    },
    async getAccountHealth(accountId) {
      calls.health.push(accountId);
      const health = (overrides.health ?? HEALTH)[accountId];
      if (!health) throw new Error(`unexpected health request for ${accountId}`);
      return health;
    }
  };
  const telegram: PreflightTelegram = {
    async getMe() {
      calls.getMe++;
      return overrides.getMe ? overrides.getMe() : { id: 99, username: "ai_brief_bot", is_bot: true };
    },
    async sendMessage(input) {
      calls.messages.push(input.text);
      return overrides.sendMessage ? overrides.sendMessage(input) : { message_id: 1 };
    }
  };
  const smokeModel: PreflightModelSmoke = async (args) => {
    calls.smoke++;
    return overrides.smoke ? overrides.smoke(args) : { tier: "opencode", model: "opencode/deepseek-v4.1-flash-free" };
  };
  return { deps: { zernio, telegram, smokeModel }, calls };
}

describe("runPreflight", () => {
  it("passes all checks when secrets, Zernio accounts and health, Telegram and the model smoke test are valid", async () => {
    const h = harness();
    const result = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h.deps });
    expect(result.ok).toBe(true);
    expect(result.alertSent).toBe(false);
    expect(result.checks.map((c) => [c.id, c.ok])).toEqual([
      ["env", true], ["models.config", true], ["zernio.accounts", true],
      ["zernio.health.youtube", true], ["zernio.health.instagram", true], ["telegram.getMe", true], ["model.smoke", true]
    ]);
    expect(result.checks.at(-1)!.detail).toContain("opencode/deepseek-v4.1-flash-free");
    expect(h.calls).toMatchObject({ listAccounts: 1, health: ["yt-1", "ig-1"], getMe: 1, messages: [], smoke: 1 });
  });

  it("fails fast on missing secrets, names them without values, and alerts only when Telegram is configured", async () => {
    const h = harness();
    const env = { TELEGRAM_BOT_TOKEN: ENV.TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID: ENV.TELEGRAM_CHAT_ID };
    const result = await runPreflight({ cfg, rootDir: process.cwd(), env, now: NOW, ...h.deps });
    expect(result.ok).toBe(false);
    expect(result.alertSent).toBe(true);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ id: "env", ok: false });
    expect(result.checks[0]!.detail).toContain("ZERNIO_API_KEY");
    expect(result.checks[0]!.detail).not.toContain("OPENCODE_API_KEY");
    expect(JSON.stringify(result)).not.toContain(ENV.TELEGRAM_BOT_TOKEN);
    expect(h.calls).toMatchObject({ listAccounts: 0, getMe: 0, smoke: 0 });
    expect(h.calls.messages).toHaveLength(1);
    expect(h.calls.messages[0]).toContain("ZERNIO_API_KEY");
    expect(h.calls.messages[0]).not.toContain(ENV.TELEGRAM_BOT_TOKEN);

    const noTelegram = harness();
    const envNoTelegram = { ZERNIO_API_KEY: ENV.ZERNIO_API_KEY, OPENCODE_API_KEY: ENV.OPENCODE_API_KEY, TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" };
    const second = await runPreflight({ cfg, rootDir: process.cwd(), env: envNoTelegram, now: NOW, ...noTelegram.deps });
    expect(second.ok).toBe(false);
    expect(second.alertSent).toBe(false);
    expect(second.checks[0]!.detail).toContain("TELEGRAM_BOT_TOKEN");
    expect(second.checks[0]!.detail).toContain("TELEGRAM_CHAT_ID");
    expect(noTelegram.calls.messages).toEqual([]);
    expect(noTelegram.calls.getMe).toBe(0);
  });

  it("rejects non-free or non-allowlisted active model IDs before any network call", async () => {
    const openRouterCfg = {
      ...cfg,
      models: { ...cfg.models, tiers: { ...cfg.models.tiers, openrouter: { model: "anthropic/claude-sonnet", requireFreeSuffix: true } } }
    };
    const h = harness();
    const result = await runPreflight({ cfg: openRouterCfg, rootDir: process.cwd(), env: { ...ENV, OPENROUTER_API_KEY: "openrouter-secret-value" }, now: NOW, ...h.deps });
    expect(result.ok).toBe(false);
    expect(result.checks.map((c) => [c.id, c.ok])).toEqual([["env", true], ["models.config", false]]);
    expect(result.checks[1]!.detail).toContain("OPENROUTER_MODEL");
    expect(result.checks[1]!.detail).toContain(":free");
    expect(JSON.stringify(result)).not.toContain("openrouter-secret-value");
    expect(h.calls).toMatchObject({ listAccounts: 0, getMe: 0, smoke: 0 });
    expect(h.calls.messages).toHaveLength(1);

    const badOpenCode = {
      ...cfg,
      models: { ...cfg.models, tiers: { ...cfg.models.tiers, opencode: { ...cfg.models.tiers.opencode, model: "opencode/paid-model" } } }
    };
    const r2 = await runPreflight({ cfg: badOpenCode, rootDir: process.cwd(), env: ENV, now: NOW, ...harness().deps });
    expect(r2.ok).toBe(false);
    expect(r2.checks.find((c) => c.id === "models.config")).toMatchObject({ ok: false });
    expect(r2.checks[1]!.detail).toContain("OPENCODE_MODEL");
    expect(r2.checks[1]!.detail).toContain("allowlist");
  });

  it("fails fast when config/accounts.json has not been populated by setup", async () => {
    const emptyCfg = { ...cfg, accounts: { youtube: "", instagram: "" } };
    const h = harness();
    const result = await runPreflight({ cfg: emptyCfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h.deps });
    expect(result.ok).toBe(false);
    expect(result.alertSent).toBe(true);
    expect(result.checks.at(-1)).toMatchObject({ id: "zernio.accounts", ok: false });
    expect(result.checks.at(-1)!.detail).toContain("run setup");
    expect(h.calls).toMatchObject({ listAccounts: 0, getMe: 0, smoke: 0 });
  });

  it("refuses more than two connected Zernio accounts and configured accounts that are missing or on the wrong platform", async () => {
    const third: ZernioAccount = { id: "tt-1", platform: "tiktok", username: "ai.brief", profileId: "p1", status: "connected" };
    const h1 = harness({ accounts: [...ACCOUNTS, third] });
    const r1 = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h1.deps });
    expect(r1.ok).toBe(false);
    expect(r1.checks.find((c) => c.id === "zernio.accounts")).toMatchObject({ ok: false });
    expect(r1.checks.find((c) => c.id === "zernio.accounts")!.detail).toContain("free plan covers exactly 2");
    expect(r1.checks.some((c) => c.id === "zernio.health.youtube")).toBe(false);
    expect(h1.calls.health).toEqual([]);
    expect(h1.calls.messages).toHaveLength(1);

    const h2 = harness({ accounts: [ACCOUNTS[0]!, { ...ACCOUNTS[1]!, id: "ig-other" }] });
    const r2 = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h2.deps });
    const detail2 = r2.checks.find((c) => c.id === "zernio.accounts")!.detail;
    expect(detail2).toContain("instagram account id ig-1 is not connected in Zernio");
    expect(detail2).toContain("run setup");

    const h3 = harness({ accounts: [{ ...ACCOUNTS[0]! }, { ...ACCOUNTS[1]!, platform: "youtube" }] });
    const r3 = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h3.deps });
    const detail3 = r3.checks.find((c) => c.id === "zernio.accounts")!.detail;
    expect(detail3).toContain("instagram account id ig-1 is a youtube account");
    expect(h3.calls.health).toEqual([]);
  });

  it("fails when an account health check cannot post, skips the model smoke, and alerts", async () => {
    const h = harness({
      health: { ...HEALTH, "yt-1": { id: "yt-1", platform: "youtube", status: "error", needsReconnect: true, canPost: false } }
    });
    const result = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h.deps });
    expect(result.ok).toBe(false);
    expect(result.checks.map((c) => [c.id, c.ok])).toEqual([
      ["env", true], ["models.config", true], ["zernio.accounts", true],
      ["zernio.health.youtube", false], ["zernio.health.instagram", true], ["telegram.getMe", true]
    ]);
    const health = result.checks.find((c) => c.id === "zernio.health.youtube")!;
    expect(health.detail).toContain("not ready to post");
    expect(health.detail).toContain("reconnect required");
    expect(h.calls.smoke).toBe(0);
    expect(result.alertSent).toBe(true);
    expect(h.calls.messages).toHaveLength(1);
    expect(h.calls.messages[0]).toContain("zernio.health.youtube");
  });

  it("fails when Telegram getMe does not identify a bot, and reports alertSent false if the alert cannot be sent", async () => {
    const h = harness({
      getMe: async () => ({ id: 7, is_bot: false }),
      sendMessage: async () => { throw new Error("blocked"); }
    });
    const result = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h.deps });
    expect(result.ok).toBe(false);
    expect(result.alertSent).toBe(false);
    expect(result.checks.find((c) => c.id === "telegram.getMe")).toMatchObject({ ok: false });
    expect(result.checks.find((c) => c.id === "telegram.getMe")!.detail).toContain("TELEGRAM_BOT_TOKEN");
    expect(h.calls.smoke).toBe(0);
  });

  it("redacts secret values from errors and alerts, and fails when the model smoke prompt fails", async () => {
    const h1 = harness({ listAccounts: async () => { throw new Error(`auth failed for ${ENV.ZERNIO_API_KEY}`); } });
    const r1 = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h1.deps });
    expect(r1.ok).toBe(false);
    expect(JSON.stringify(r1)).not.toContain(ENV.ZERNIO_API_KEY);
    expect(JSON.stringify(r1)).toContain("[redacted]");
    expect(h1.calls.messages[0]).not.toContain(ENV.ZERNIO_API_KEY);
    expect(h1.calls.smoke).toBe(0);

    const h2 = harness({ smoke: async () => { throw new Error(`opencode rate limit for ${ENV.OPENCODE_API_KEY}`); } });
    const r2 = await runPreflight({ cfg, rootDir: process.cwd(), env: ENV, now: NOW, ...h2.deps });
    expect(r2.ok).toBe(false);
    expect(r2.alertSent).toBe(true);
    expect(r2.checks.find((c) => c.id === "model.smoke")).toMatchObject({ ok: false });
    expect(r2.checks.find((c) => c.id === "model.smoke")!.detail).toContain("opencode rate limit");
    expect(JSON.stringify(r2)).not.toContain(ENV.OPENCODE_API_KEY);
    expect(h2.calls.messages).toHaveLength(1);
    expect(h2.calls.messages[0]).not.toContain(ENV.OPENCODE_API_KEY);
  });
});

describe("setupZernioAccounts", () => {
  it("writes exactly one YouTube and one Instagram account into config/accounts.json", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "setup-root-"));
    const zernio = { async listAccounts() { return ACCOUNTS; } };
    const result = await setupZernioAccounts({ rootDir, env: { ZERNIO_API_KEY: ENV.ZERNIO_API_KEY }, zernio });
    expect(result.accounts).toEqual({ youtube: "yt-1", instagram: "ig-1" });
    expect(result.configPath).toBe(join(rootDir, "config", "accounts.json"));
    expect(JSON.parse(readFileSync(result.configPath, "utf8"))).toEqual({ youtube: "yt-1", instagram: "ig-1" });
    expect(result.accountsList.map((a) => a.id)).toEqual(["yt-1", "ig-1"]);
  });

  it("refuses ambiguous or over-limit accounts without overwriting accounts.json, and requires ZERNIO_API_KEY", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "setup-root-"));
    const configPath = join(rootDir, "config", "accounts.json");
    mkdirSync(join(rootDir, "config"), { recursive: true });
    writeFileSync(configPath, '{"youtube":"old","instagram":"old"}\n', "utf8");

    const three = { async listAccounts() { return [...ACCOUNTS, { id: "tt-1", platform: "tiktok", username: null, profileId: "p1", status: "connected" }]; } };
    await expect(setupZernioAccounts({ rootDir, env: ENV, zernio: three })).rejects.toThrow(/free plan covers exactly 2/);
    expect(readFileSync(configPath, "utf8")).toContain('"old"');

    const twoYouTube = { async listAccounts() { return [ACCOUNTS[0]!, { ...ACCOUNTS[0]!, id: "yt-2" }]; } };
    await expect(setupZernioAccounts({ rootDir, env: ENV, zernio: twoYouTube })).rejects.toThrow(/Expected exactly one YouTube and one Instagram/);
    expect(readFileSync(configPath, "utf8")).toContain('"old"');

    await expect(setupZernioAccounts({ rootDir, env: {} })).rejects.toThrow("Missing ZERNIO_API_KEY");
    expect(readFileSync(configPath, "utf8")).toContain('"old"');
  });
});
