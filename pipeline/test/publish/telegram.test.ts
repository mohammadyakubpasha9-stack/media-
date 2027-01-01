import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DraftScript, FactCheckResult } from "../../src/editorial/schemas";
import {
  callbackData, createTelegramClient, formatPreviewMessage, formatVerifiedSummary, parseCallbackData, previewKeyboard,
  shortUrl, TELEGRAM_API_BASE, TelegramClient, TelegramError
} from "../../src/publish/telegram";
import { DraftRecordSchema, type DraftRecord } from "../../src/state/schemas";
import { readJson } from "../../src/util/files";

const fixtureDir = join(process.cwd(), "pipeline/test/fixtures/day-001/model");
const script = readJson<DraftScript>(join(fixtureDir, "2026-12-27-approval-001.script.json"));
const factCheck = readJson<FactCheckResult>(join(fixtureDir, "2026-12-27-approval-001.factcheck.json"));
const DRAFT_ID = "2026-12-27-approval-001";

function makeDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  const now = "2026-12-27T04:00:00.000Z";
  return DraftRecordSchema.parse({
    draftId: DRAFT_ID, day: "2026-12-27", slot: "approval", plannedSlot: "approval", format: "roundup", status: "awaiting_approval",
    title: "Mistral drops open-weight coding model", company: "mistral", candidateIds: ["c3"], primarySourceUrl: "https://github.com/mistralai/mistral-coder",
    sourceUrls: ["https://github.com/mistralai/mistral-coder"], canonicalUrls: ["https://github.com/mistralai/mistral-coder"], entities: ["company:mistral"],
    autoEligible: false, autoBlockReasons: ["planned_as_approval"], confidence: "medium", revisionCount: 0, createdAt: now, updatedAt: now,
    stagedAt: now, expiresAt: "2026-12-28T16:00:00.000Z", mediaUrl: "https://cdn.example/final.mp4", coverUrl: "https://cdn.example/cover.jpg", scheduledFor: null,
    factCheckVerdict: "pass", telegramMessageId: null, remindedAt: null, platforms: { instagram: {}, youtube: {} }, failureReason: null,
    history: [{ at: now, actor: "test", from: "awaiting_approval", to: "awaiting_approval", note: "seed" }], ...overrides
  });
}

function allSupported(): FactCheckResult {
  return {
    ...factCheck,
    claimChecks: [0, 1, 2, 3].map((i) => ({ claim: `claim ${i}`, supported: true, evidenceQuote: "quote", sourceUrl: "https://example.com", severity: "critical" as const }))
  };
}

interface Call { url: string; method: string; headers: Record<string, string>; json: unknown; form: FormData | null; }
function fakeTelegram(handler: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; });
    const form = init?.body instanceof FormData ? init.body : null;
    const json = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null;
    const call: Call = { url: String(input), method: init?.method ?? "GET", headers, json, form };
    calls.push(call);
    const res = handler(call);
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl: impl as unknown as typeof fetch, calls };
}

describe("Telegram builders", () => {
  it("round-trips callback data for all actions and rejects malformed data", () => {
    expect(callbackData("approve", DRAFT_ID)).toBe(`approve:${DRAFT_ID}`);
    expect(callbackData("edit", DRAFT_ID)).toBe(`edit:${DRAFT_ID}`);
    expect(callbackData("regenerate", DRAFT_ID)).toBe(`regen:${DRAFT_ID}`);
    expect(callbackData("skip", DRAFT_ID)).toBe(`skip:${DRAFT_ID}`);
    expect(Buffer.byteLength(callbackData("regenerate", DRAFT_ID))).toBeLessThanOrEqual(64);
    for (const action of ["approve", "edit", "regenerate", "skip"] as const) {
      expect(parseCallbackData(callbackData(action, DRAFT_ID))).toEqual({ action, draftId: DRAFT_ID });
    }
    expect(parseCallbackData("boom:2026-12-27-approval-001")).toBeNull();
    expect(parseCallbackData("approve:not-a-draft")).toBeNull();
    expect(parseCallbackData("approve")).toBeNull();
    expect(parseCallbackData("approve:2026-12-27-approval-001:extra")).toBeNull();
  });

  it("builds the approval keyboard with short callback data", () => {
    const keyboard = previewKeyboard(DRAFT_ID);
    expect(keyboard.inline_keyboard.map((row) => row.map((b) => b.callback_data))).toEqual([
      [`approve:${DRAFT_ID}`, `edit:${DRAFT_ID}`],
      [`regen:${DRAFT_ID}`, `skip:${DRAFT_ID}`]
    ]);
    for (const row of keyboard.inline_keyboard) for (const button of row) expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
  });

  it("shortens source URLs for the preview and truncates very long paths", () => {
    expect(shortUrl("https://www.github.com/mistralai/mistral-coder/")).toBe("github.com/mistralai/mistral-coder");
    expect(shortUrl("https://huggingface.co/blog/foo?utm_source=x")).toBe("huggingface.co/blog/foo");
    const long = shortUrl(`https://example.com/${"a".repeat(100)}`, 40);
    expect(long).toHaveLength(40);
    expect(long.endsWith("…")).toBe(true);
  });

  it("counts supported claims in the verified summary", () => {
    expect(formatVerifiedSummary(allSupported())).toBe("Verified: 4/4 claims");
    const partial = allSupported();
    partial.claimChecks[1]!.supported = false;
    expect(formatVerifiedSummary(partial)).toBe("Verified: 3/4 claims");
  });

  it("formats the approval preview message with badge, hook, sources, mode and expiry", () => {
    const draft = makeDraft({ expiresAt: "2026-12-28T16:00:00.000Z" });
    const text = formatPreviewMessage({ draft, script, factCheck: allSupported() });
    expect(text).toContain(`🎬 ${draft.title}`);
    expect(text).toContain("ROUNDUP • Approval • manual publish");
    expect(text).toContain(`Hook: "${script.loop.openingHookLine}"`);
    expect(text).toContain(`• ${shortUrl(script.sources[0]!.url)}`);
    expect(text).toContain("✅ Verified: 4/4 claims");
    expect(text).toContain("⏳ Expires: 28 Dec 2026, 21:30 IST");
    expect(text).toContain("Approve to post to YouTube Shorts + Instagram Reels");
  });

  it("formats an auto-scheduled preview in IST", () => {
    const draft = makeDraft({ draftId: "2026-12-27-auto-001", slot: "auto", plannedSlot: "auto", format: "single_explainer", scheduledFor: "2026-12-27T03:00:00.000Z" });
    const text = formatPreviewMessage({ draft, script, factCheck: allSupported() });
    expect(text).toContain("SINGLE EXPLAINER • Auto-scheduled • 27 Dec 2026, 08:30 IST");
  });
});

describe("TelegramClient", () => {
  const TOKEN = "123456:secret-test-token";

  it("sends JSON messages with inline keyboards and never puts the token in error text", async () => {
    const { fetchImpl, calls } = fakeTelegram(() => ({ body: { ok: true, result: { message_id: 42 } } }));
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    const sent = await client.sendMessage({ chatId: "-100123", text: "hello", replyMarkup: previewKeyboard(DRAFT_ID) });
    expect(sent).toEqual({ message_id: 42 });
    expect(calls[0]!.url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendMessage`);
    expect(calls[0]!.json).toMatchObject({ chat_id: "-100123", text: "hello", reply_markup: previewKeyboard(DRAFT_ID), link_preview_options: { is_disabled: true } });
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  it("uploads the preview video as multipart form data", async () => {
    const { fetchImpl, calls } = fakeTelegram(() => ({ body: { ok: true, result: { message_id: 77 } } }));
    const dir = mkdtempSync(join(tmpdir(), "tg-video-"));
    const file = join(dir, "preview.mp4");
    writeFileSync(file, Buffer.from("fake-mp4"));
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    const sent = await client.sendVideo({ chatId: "-100123", videoPath: file, caption: "preview caption", replyMarkup: previewKeyboard(DRAFT_ID), durationSec: 47.2 });
    expect(sent).toEqual({ message_id: 77 });
    const call = calls[0]!;
    expect(call.url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendVideo`);
    expect(call.headers["content-type"]).toBeUndefined();
    const form = call.form!;
    expect(form.get("chat_id")).toBe("-100123");
    expect(form.get("caption")).toBe("preview caption");
    expect(form.get("supports_streaming")).toBe("true");
    expect(form.get("width")).toBe("720");
    expect(form.get("height")).toBe("1280");
    expect(form.get("duration")).toBe("47");
    expect(form.get("reply_markup")).toBe(JSON.stringify(previewKeyboard(DRAFT_ID)));
    expect((form.get("video") as File).name).toBe("preview.mp4");
  });

  it("edits messages, tolerates 'message is not modified', and raises sanitized TelegramError otherwise", async () => {
    const { fetchImpl, calls } = fakeTelegram((call) => call.url.endsWith("/editMessageText")
      ? { body: { ok: true, result: { message_id: 42, text: "updated" } } }
      : { status: 500, body: { ok: false, error_code: 500, description: "Internal Server Error" } });
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    expect(await client.editMessageText({ chatId: "-100123", messageId: 42, text: "updated" })).toEqual({ edited: true });
    expect(calls[0]!.json).toMatchObject({ chat_id: "-100123", message_id: 42, text: "updated" });

    const notModified = new TelegramClient({ token: TOKEN, fetchImpl: fakeTelegram(() => ({ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified" } })).fetchImpl });
    expect(await notModified.editMessageText({ chatId: "-100123", messageId: 42, text: "updated" })).toEqual({ edited: false });

    const failing = new TelegramClient({ token: TOKEN, fetchImpl });
    const err = await failing.answerCallbackQuery({ callbackQueryId: "cb-1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect((err as Error).message).toContain("Telegram answerCallbackQuery failed (500)");
    expect((err as Error).message).not.toContain("secret-test-token");
  });

  it("surfaces the network error code without leaking the token or cause message", async () => {
    const cause = Object.assign(new Error(`connect failed https://api.telegram.org/bot${TOKEN}/getMe`), { code: "ECONNRESET" });
    const fetchImpl = (async () => { throw Object.assign(new Error("fetch failed"), { cause }); }) as unknown as typeof fetch;
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    const err = await client.getMe().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect((err as Error).message).toContain("Telegram getMe network error: fetch failed (ECONNRESET)");
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).not.toContain("connect failed");
  });

  it("retries getMe after a transient network failure", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return new Response(JSON.stringify({ ok: true, result: { id: 99, is_bot: true, username: "ai_brief_bot" } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    expect(await client.getMe()).toMatchObject({ id: 99, is_bot: true });
    expect(calls).toBe(2);
  });

  it("calls answerCallbackQuery, getMe and setWebhook with the documented payloads", async () => {
    const { fetchImpl, calls } = fakeTelegram((call) => {
      if (call.url.endsWith("/getMe")) return { body: { ok: true, result: { id: 99, is_bot: true, username: "ai_brief_bot" } } };
      if (call.url.endsWith("/setWebhook")) return { body: { ok: true, result: true } };
      return { body: { ok: true, result: true } };
    });
    const client = new TelegramClient({ token: TOKEN, fetchImpl });
    await client.answerCallbackQuery({ callbackQueryId: "cb-1", text: "Queued" });
    expect(calls[0]!.json).toEqual({ callback_query_id: "cb-1", text: "Queued" });
    expect(await client.getMe()).toMatchObject({ id: 99, is_bot: true, username: "ai_brief_bot" });
    expect(await client.setWebhook({ url: "https://worker.example/telegram/webhook", secretToken: "s3cret" })).toBe(true);
    expect(calls[2]!.json).toEqual({ url: "https://worker.example/telegram/webhook", secret_token: "s3cret", allowed_updates: ["message", "callback_query"] });
  });

  it("refuses to construct a client without TELEGRAM_BOT_TOKEN", () => {
    expect(() => createTelegramClient({})).toThrow("Missing TELEGRAM_BOT_TOKEN");
    expect(createTelegramClient({ TELEGRAM_BOT_TOKEN: "t" })).toBeInstanceOf(TelegramClient);
  });
});
