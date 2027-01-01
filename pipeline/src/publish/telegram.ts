import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { DraftScript, FactCheckResult } from "../editorial/schemas";
import type { DraftRecord } from "../state/schemas";

export const TELEGRAM_API_BASE = "https://api.telegram.org";
const IST_OFFSET_MS = 330 * 60_000;
const DRAFT_ID_RE = /^\d{4}-\d{2}-\d{2}-(auto|approval)-\d{3}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type TelegramCallbackAction = "approve" | "edit" | "regenerate" | "skip";
export interface ParsedCallback { action: TelegramCallbackAction; draftId: string; }
export interface InlineKeyboardButton { text: string; callback_data: string; }
export interface InlineKeyboardMarkup { inline_keyboard: InlineKeyboardButton[][]; }
export interface TelegramMessage { message_id: number; }
export interface TelegramClientOptions { token: string; apiBase?: string; fetchImpl?: typeof fetch; }

const CALLBACK_CODES: Record<TelegramCallbackAction, string> = { approve: "approve", edit: "edit", regenerate: "regen", skip: "skip" };
const ACTION_BY_CODE: Record<string, TelegramCallbackAction> = { approve: "approve", edit: "edit", regen: "regenerate", skip: "skip" };
const FORMAT_BADGE: Record<DraftScript["format"], string> = { single_explainer: "SINGLE EXPLAINER", roundup: "ROUNDUP", tool_spotlight: "TOOL SPOTLIGHT" };

export class TelegramError extends Error {
  constructor(readonly method: string, readonly status: number, readonly code: number | null, message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

export function formatIst(iso: string): string {
  const d = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} IST`;
}

export function callbackData(action: TelegramCallbackAction, draftId: string): string {
  if (!DRAFT_ID_RE.test(draftId)) throw new Error(`Invalid draft id for callback data: ${draftId}`);
  const data = `${CALLBACK_CODES[action]}:${draftId}`;
  if (Buffer.byteLength(data, "utf8") > 64) throw new Error(`Callback data exceeds 64 bytes: ${data}`);
  return data;
}

export function parseCallbackData(data: string): ParsedCallback | null {
  const sep = data.indexOf(":");
  if (sep <= 0) return null;
  const action = ACTION_BY_CODE[data.slice(0, sep)];
  const draftId = data.slice(sep + 1);
  if (!action || !DRAFT_ID_RE.test(draftId)) return null;
  return { action, draftId };
}

export function previewKeyboard(draftId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: "✅ Approve & Post", callback_data: callbackData("approve", draftId) }, { text: "✏️ Edit", callback_data: callbackData("edit", draftId) }],
      [{ text: "🔄 Regenerate", callback_data: callbackData("regenerate", draftId) }, { text: "⏭️ Skip", callback_data: callbackData("skip", draftId) }]
    ]
  };
}

export function shortUrl(raw: string, maxLen = 56): string {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\./, "");
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
    const text = `${host}${path}`;
    return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
  } catch {
    return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`;
  }
}

export function formatVerifiedSummary(factCheck: FactCheckResult): string {
  const total = factCheck.claimChecks.length;
  const supported = factCheck.claimChecks.filter((c) => c.supported).length;
  return `Verified: ${supported}/${total} claims`;
}

export function formatPreviewMessage(input: { draft: DraftRecord; script: DraftScript; factCheck: FactCheckResult; expiresAt?: string | null }): string {
  const { draft, script, factCheck } = input;
  const modeLine = draft.slot === "auto"
    ? `Auto-scheduled${draft.scheduledFor ? ` • ${formatIst(draft.scheduledFor)}` : ""}`
    : "Approval • manual publish";
  const expiry = input.expiresAt ?? draft.expiresAt;
  const lines = [
    `🎬 ${draft.title}`,
    `${FORMAT_BADGE[draft.format]} • ${modeLine}`,
    `Hook: "${script.loop.openingHookLine}"`,
    "",
    "Sources:",
    ...script.sources.slice(0, 5).map((s) => `• ${shortUrl(s.url)}`),
    "",
    `✅ ${formatVerifiedSummary(factCheck)}`
  ];
  if (expiry) lines.push(`⏳ Expires: ${formatIst(expiry)}`);
  lines.push("", "Approve to post to YouTube Shorts + Instagram Reels, or request changes.");
  return lines.join("\n");
}

export class TelegramClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly botPath: string;

  constructor(private readonly opts: TelegramClientOptions) {
    if (!opts.token) throw new Error("Missing TELEGRAM_BOT_TOKEN");
    this.base = (opts.apiBase ?? TELEGRAM_API_BASE).replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    // Kept only in the request URL; error messages never include it.
    this.botPath = `${this.base}/bot${opts.token}`;
  }

  private async call<T>(method: string, payload: Record<string, unknown> | FormData): Promise<T> {
    let res: Response;
    try {
      const init: RequestInit = payload instanceof FormData
        ? { method: "POST", body: payload }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) };
      res = await this.fetchImpl(`${this.botPath}/${method}`, init);
    } catch (err) {
      // Surface only the underlying error code/name (e.g. ECONNRESET from undici), never its message,
      // which can embed the request URL containing the bot token.
      const cause = (err as { cause?: unknown } | null)?.cause;
      const code = cause && typeof cause === "object" && "code" in cause && typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code
        : cause instanceof Error ? cause.name : null;
      const base = err instanceof Error ? err.message : String(err);
      throw new TelegramError(method, 0, null, `Telegram ${method} network error: ${base}${code ? ` (${code})` : ""}`);
    }
    let json: { ok?: boolean; result?: unknown; description?: string; error_code?: number } = {};
    try { json = (await res.json()) as typeof json; } catch { /* keep defaults */ }
    if (!res.ok || json.ok !== true) {
      throw new TelegramError(method, res.status, json.error_code ?? null, `Telegram ${method} failed (${json.error_code ?? res.status}): ${json.description ?? "unknown error"}`);
    }
    return json.result as T;
  }

  async sendMessage(input: { chatId: string; text: string; replyMarkup?: InlineKeyboardMarkup; replyToMessageId?: number }): Promise<TelegramMessage> {
    const payload: Record<string, unknown> = { chat_id: input.chatId, text: input.text.slice(0, 4096), link_preview_options: { is_disabled: true } };
    if (input.replyMarkup) payload.reply_markup = input.replyMarkup;
    if (input.replyToMessageId) payload.reply_to_message_id = input.replyToMessageId;
    return this.call<TelegramMessage>("sendMessage", payload);
  }

  async sendVideo(input: { chatId: string; videoPath: string; caption: string; replyMarkup?: InlineKeyboardMarkup; width?: number; height?: number; durationSec?: number }): Promise<TelegramMessage> {
    const bytes = new Uint8Array(readFileSync(input.videoPath));
    const form = new FormData();
    form.append("chat_id", input.chatId);
    form.append("video", new Blob([bytes], { type: "video/mp4" }), basename(input.videoPath));
    form.append("caption", input.caption.slice(0, 1024));
    form.append("supports_streaming", "true");
    form.append("width", String(input.width ?? 720));
    form.append("height", String(input.height ?? 1280));
    if (input.durationSec) form.append("duration", String(Math.round(input.durationSec)));
    if (input.replyMarkup) form.append("reply_markup", JSON.stringify(input.replyMarkup));
    return this.call<TelegramMessage>("sendVideo", form);
  }

  async editMessageText(input: { chatId: string; messageId: number; text: string; replyMarkup?: InlineKeyboardMarkup | null }): Promise<{ edited: boolean }> {
    const payload: Record<string, unknown> = { chat_id: input.chatId, message_id: input.messageId, text: input.text.slice(0, 4096), link_preview_options: { is_disabled: true } };
    if (input.replyMarkup !== undefined) payload.reply_markup = input.replyMarkup;
    try {
      await this.call("editMessageText", payload);
      return { edited: true };
    } catch (err) {
      if (err instanceof TelegramError && /message is not modified/i.test(err.message)) return { edited: false };
      throw err;
    }
  }

  async answerCallbackQuery(input: { callbackQueryId: string; text?: string }): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: input.callbackQueryId, ...(input.text ? { text: input.text.slice(0, 200) } : {}) });
  }

  async getMe(): Promise<{ id: number; username?: string; is_bot: boolean }> {
    // Idempotent health check: retry transport failures briefly (runner→Telegram resets are transient).
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { return await this.call("getMe", {}); }
      catch (err) {
        lastErr = err;
        if (!(err instanceof TelegramError) || err.status !== 0 || attempt === 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 500 : 1500));
      }
    }
    throw lastErr;
  }

  async setWebhook(input: { url: string; secretToken: string; allowedUpdates?: string[] }): Promise<boolean> {
    return this.call<boolean>("setWebhook", { url: input.url, secret_token: input.secretToken, allowed_updates: input.allowedUpdates ?? ["message", "callback_query"] });
  }
}

export function createTelegramClient(env: NodeJS.ProcessEnv = process.env, opts: Omit<TelegramClientOptions, "token"> = {}): TelegramClient {
  const token = env.TELEGRAM_BOT_TOKEN ?? "";
  if (!token) throw new Error("Missing TELEGRAM_BOT_TOKEN");
  return new TelegramClient({ ...opts, token });
}
