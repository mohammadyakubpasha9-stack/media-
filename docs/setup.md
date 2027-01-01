# Setup Guide â€” AI Brief Reels

This guide takes the owner from a fresh repository to the first live approval draft. Everything in v1 runs on free tiers: GitHub Actions (CPU), Cloudflare Workers/KV Free plan, Zernio's free tier (first 2 connected accounts, unlimited posts), and free AI model tiers. **Never attach a payment method to Cloudflare or Zernio.** If any service asks for billing, stop â€” the pipeline is built to fail closed instead of using a paid path.

## 1. Prerequisites

- A GitHub repository with Actions enabled (public or private) and permission to add Actions secrets and variables.
- Node.js 24+ and npm on any machine running pipeline commands. Live CI runs need no local tooling beyond GitHub; local runs need FFmpeg/FFprobe (audio normalization, media probing, faststart remux) and, for anything that renders video, the Remotion browser (`npx remotion browser ensure`) plus `npm run fonts`.
- For local commands that call a model (`editorial`, `factcheck`, `publish --action edit`, `publish --action regenerate`, `preflight`) or capture screenshots (`assets`): install the OpenCode CLI globally with `npm install --global @opencode/cli@2` and, for screenshots, Playwright Chromium (`npx playwright install chromium`). The workflows install these tools themselves. Every model call runs `opencode run --standalone --agent pipeline-json --model <model> --file <input> <prompt>` from the repository root so the committed `.opencode/agents/pipeline-json.md` agent (tool permissions denied, `steps: 1`, JSON only) is always used. Offline tests and the dry run never launch OpenCode.
- Free accounts, no card attached: GitHub, Zernio (with the YouTube channel and Instagram professional account to publish to), Telegram plus a bot, Cloudflare, OpenCode Console, and optionally OpenRouter and Google AI Studio (free tier only).
- Keep the repository active: GitHub disables scheduled workflows after 60 days without repository activity; a commit or manual run re-enables them.

## 2. Go-live checklist (spec Â§9)

1. Create the GitHub repository and push this code (section 3).
2. Add the optional model-override repository variables (section 4).
3. Connect YouTube and Instagram in Zernio and add `ZERNIO_API_KEY` (section 5).
4. Create the Telegram bot and add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` (section 6).
5. Add the model secrets: `OPENCODE_API_KEY` (required); `OPENROUTER_API_KEY` and `GEMINI_API_KEY` (optional fallbacks) (section 4).
6. Create the Cloudflare Worker and KV namespace, set its secrets, deploy it, and register the Telegram webhook (section 7).
7. Run **Actions â†’ Setup** (it checks the four required secrets, writes and commits `config/accounts.json`, installs OpenCode CLI and runs preflight), then produce one approval-mode draft, review and approve it from Telegram, and verify the YouTube and Instagram links (section 8).
8. Confirm the 06:30 IST schedule is enabled, monitor the first week, and confirm no billing or card is attached anywhere.
9. Later (Phase 5): deliver avatar footage, a voice sample and photos through a private channel (section 10).

## 3. GitHub repository and Actions

Push the repository to the default branch (`main`). Actions workflows live in `.github/workflows/`:

| Workflow | Trigger | Purpose |
|---|---|---|
| `checks.yml` | push / pull request (ignores `state/**` and `content/**`-only changes) | typecheck, lint, tests, Remotion smoke render |
| `daily.yml` | cron `0 1 * * *` (06:30 IST) + manual dispatch (`dry_run`, `date`, `force`) | offline dry-run job or full live pipeline and state commit |
| `publish.yml` | `repository_dispatch` from the Worker (`telegram_approve`, `telegram_edit`, `telegram_regenerate`, `telegram_skip`) + manual dispatch (`draft_id`, `action`, `instructions`) | apply approval actions and revisions |
| `maintenance.yml` | cron `45 3 * * *` (09:15 IST), `30 14 * * *` (20:00 IST) + manual dispatch (`remind`) | 09:15 reconcile only; 20:00 reconcile + expiry + reminder; manual runs maintenance (reconcile + expiry) and reminds only when `remind` is true |
| `setup.yml` | manual dispatch only | validate the three required secrets, write `config/accounts.json`, install OpenCode CLI, run preflight |

Required repository setting: **Settings â†’ Actions â†’ General â†’ Workflow permissions â†’ Read and write permissions**. Workflows commit `state/`, `content/` and `config/accounts.json` with the built-in `GITHUB_TOKEN`, scoped per workflow to `contents: write` (`publish.yml` and `daily.yml` also declare `actions: read`, which `publish.yml` needs to restore the `ai-reels-<day>` artifact). Do not create personal access tokens for normal workflow commits.

`daily.yml`, `publish.yml` (edit/regenerate only) and `setup.yml` install the OpenCode CLI with `npm install --global @opencode/cli@2` before any model step. `maintenance.yml` and `checks.yml` never install or invoke it.

## 4. Secrets and repository variables

Add secrets under **Settings â†’ Secrets and variables â†’ Actions â†’ Secrets**. Never commit keys, never paste them into issues or chat, and never put them in `config/` files. For local runs, copy `.env.example` to `.env` (gitignored) and export the values yourself.

| Secret | Required | Used by | Notes |
|---|---|---|---|
| `OPENCODE_API_KEY` | Yes | daily editorial + fact-check, publish edit/regenerate, Setup preflight (`model.smoke`) | Free Console key (opencode.ai/console; no card or credits needed for free models). The opencode free tier also runs keyless through the CLI, but only on a small anonymous quota; set this key for reliable daily volume. Passed to the `opencode` CLI child process when set |
| `OPENROUTER_API_KEY` | No | same model steps | fallback tier; model ID must end with `:free` and be listed by `opencode models`; tier skipped when the key is absent |
| `GEMINI_API_KEY` | No | same model steps | Google AI Studio free-tier key; no billing account attached; model must be in the Google allowlist and listed by `opencode models` |
| `ZERNIO_API_KEY` | Yes | daily reconcile + stage, publish (all actions), maintenance, setup, preflight | Zernio API v2 key |
| `TELEGRAM_BOT_TOKEN` | Yes | daily notify, reconcile/maintenance alerts, publish notices, preflight | BotFather HTTP API token |
| `TELEGRAM_CHAT_ID` | Yes | daily notify, reconcile/maintenance alerts, publish notices, preflight | private chat or group id that receives previews and alerts |

The editorial, fact-check, publish edit/regenerate and setup preflight steps are the only steps that receive model keys or model variables. `setup.yml` passes the model variables only to the preflight step; `daily.yml` passes them only to editorial and fact-check; `publish.yml` passes them only to the edit/regenerate step.

Add optional repository variables under **Settings â†’ Secrets and variables â†’ Actions â†’ Variables**:

| Variable | Default in `config/models.yaml` | Rule |
|---|---|---|
| `OPENCODE_MODEL` | `opencode/deepseek-v4.1-flash-free` | must be in the OpenCode allowlist |
| `OPENROUTER_MODEL` | empty | required whenever `OPENROUTER_API_KEY` is set (otherwise preflight fails `models.config`); must end with `:free` and be listed by `opencode models` |
| `GEMINI_MODEL` | `google/gemini-3.5-flash` | must be in the Google allowlist and listed by `opencode models` |

Preflight rejects any active tier whose model ID is not allowlisted/free before making a model call, and it fails closed. An unset repository variable expands to an empty string and the config default is used. If you add `OPENROUTER_API_KEY`, also set `OPENROUTER_MODEL` to a `:free` model listed by `opencode models`; otherwise preflight's `models.config` check stops the run. Leave both unset to run on the OpenCode tier alone. The model client never calls a paid or unlisted model: `openrouter` requires the `:free` suffix, and both fallback tiers must appear in `opencode models`. When a call runs, only an allowlisted set of environment variables (basic OS variables plus `OPENCODE_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, the model override variables and OpenCode config variables) reaches the child `opencode` process; Zernio, Telegram and GitHub secrets are stripped.

## 5. Zernio (YouTube Shorts + Instagram Reels)

1. Create a free Zernio account and do **not** add a payment method. The free plan covers the first 2 connected accounts with unlimited posts.
2. Create one profile (for example `AI Brief`). Connect exactly two accounts: your YouTube channel and your Instagram professional account. `setup` and preflight refuse more than 2 accounts, or anything other than one YouTube plus one Instagram.
3. Create a Zernio API key and add it as the `ZERNIO_API_KEY` GitHub secret.
4. Run **Actions â†’ Setup â†’ Run workflow** once all four required secrets (`ZERNIO_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `OPENCODE_API_KEY`) are stored, because `setup.yml` validates them first. It then runs `npm run pipeline -- setup` (calls `GET /v2/accounts` and writes `config/accounts.json` as `{ "youtube": "<id>", "instagram": "<id>" }`; refuses more than 2 accounts, anything other than exactly one YouTube and one Instagram, or duplicate ids), commits the file as `ai-reels-bot` (an unchanged file exits 0 with no commit), installs the OpenCode CLI, and finally runs `npm run pipeline -- preflight` without posting anything.
5. Re-running Setup is safe: an unchanged `config/accounts.json` produces no commit. If you reconnect an account and its id changes, re-run Setup so the new id is committed.
6. Local equivalent: export `ZERNIO_API_KEY`, run `npm run pipeline -- setup`, commit `config/accounts.json`, then (with OpenCode CLI installed and `OPENCODE_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` plus any optional model keys/variables exported) run `npm run pipeline -- preflight`.

## 6. Telegram approval bot

1. In Telegram open `@BotFather`, run `/newbot`, choose a name and username, and save the HTTP API token as the `TELEGRAM_BOT_TOKEN` GitHub secret.
2. Send a message to the new bot from your own account (or add it to a private group and send a message there). Then open `https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getUpdates`: `message.chat.id` is your `TELEGRAM_CHAT_ID` (group ids are negative, for example `-1001234567890`) and `message.from.id` is your numeric user id, used later as the Worker's `TELEGRAM_ALLOWED_USER_ID`.
3. Add `TELEGRAM_CHAT_ID` as a GitHub secret as well. The numeric user id is **not** a GitHub secret; it is only a Worker secret.
4. Register the webhook only after the Worker is deployed (section 7). Once a webhook is set, `getUpdates` no longer returns updates, so collect the ids first.
5. Approval uses the inline buttons on the video preview: **Approve & Post**, **Edit**, **Regenerate**, **Skip**. The video message caption shows the title, format and slot, hook, up to five sources, verified-claims count and expiry; a follow-up message carries the full script, Instagram caption and YouTube first comment. **Edit** asks you to reply to the bot with the requested changes (up to 1,000 characters). If the bot or Worker is unavailable, use the manual `publish.yml` dispatch described in `docs/operations.md`.

## 7. Cloudflare Worker approval bridge (Free plan, no card)

The Worker only verifies Telegram webhook calls, checks the allowlisted user and chat, dedupes and rate-limits updates, and relays Approve/Edit/Regenerate/Skip to GitHub `repository_dispatch`. It never renders, calls models or stores media.

1. Create a Cloudflare account on the Free plan with **no payment method**. Run `npx wrangler login` once on your machine.
2. Create the KV namespace: `npx wrangler kv namespace create APPROVAL_KV` and the preview namespace `npx wrangler kv namespace create APPROVAL_KV --preview`. Put the returned 32-hex ids into `bridge/wrangler.toml` (`id` and `preview_id`; the zeros committed there are placeholders).
3. Create a fine-grained GitHub token limited to this single repository with Contents read/write (and Metadata read). It is used only by the Worker as `GITHUB_DISPATCH_TOKEN`; never commit it.
4. Generate a random webhook secret, for example `openssl rand -hex 32`. Set the six Worker secrets (run once per name, paste the value when prompted): `npx wrangler secret put <NAME> --config bridge/wrangler.toml` for `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ALLOWED_USER_ID`, `TELEGRAM_CHAT_ID`, `GITHUB_REPO` (`owner/repo`) and `GITHUB_DISPATCH_TOKEN`.
5. Deploy from the repository root: `npm run worker:deploy` (wraps `wrangler deploy bridge/src/index.ts --config bridge/wrangler.toml`). Note the `https://<worker-url>` printed in the output. The Telegram webhook URL is `https://<worker-url>/telegram/webhook` (the Worker treats every path the same; only the HTTP method and secret header are checked). For local testing use `npm run worker:dev`.
6. Register the webhook with a single POST to Telegram: `curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" -H "Content-Type: application/json" -d '{"url":"https://<worker-url>/telegram/webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message","callback_query"]}'`. Confirm with `https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo`.
7. Test the bridge with a staged approval draft: press **Edit**, reply to the bot with a small change, and confirm a `publish.yml` run starts in GitHub Actions (dispatched as `telegram_edit`). Pressing a button or replying from any other user or chat is ignored silently.
8. How the Worker handles requests and its guardrails (free plan):
   - Anything other than `POST` â†’ HTTP 405. A missing or mismatched `X-Telegram-Bot-Api-Secret-Token` header, or an unset `TELEGRAM_WEBHOOK_SECRET`, â†’ HTTP 403 (fails closed). Invalid JSON or an update without a numeric `update_id` â†’ HTTP 400.
   - Duplicate `update_id` values are remembered for 10 minutes in KV (`upd:<update_id>`, TTL 600 s) and answered with `{ "ok": true, "duplicate": true }` without any action.
   - Callbacks and messages whose `from.id` or `chat.id` is not the allowlisted `TELEGRAM_ALLOWED_USER_ID` / `TELEGRAM_CHAT_ID` are dropped silently with HTTP 200 (no Telegram call, no dispatch, no rate token consumed).
   - Allowed events consume a rate token: at most 20 events per minute and 200 per day (`rate:min:<minute>` TTL 120 s, `rate:day:<YYYY-MM-DD>` TTL 172 800 s). Over the limit Telegram receives a notice ("Too many actions in the last minuteâ€¦" or "Daily action limit reachedâ€¦") and nothing is dispatched.
   - Buttons (`approve`, `regen`, `skip:<draftId>`): dispatch `telegram_approve`, `telegram_regenerate` or `telegram_skip` with payload `{ draftId, userId, action }`, answer the callback with "Queued.", and replace the preview keyboard with "â³ Approve|Regenerate|Skip queued â€” GitHub Actions is working on it." If the dispatch fails the callback alert says "âš ï¸ Could not queue this action â€” please try again or use GitHub Actions." Unknown callback data answers "Unknown action." `publish.yml` maps the four dispatch types `telegram_approve`, `telegram_edit`, `telegram_regenerate`, `telegram_skip` to the approve/edit/regenerate/skip actions.
   - Edit: the `edit` callback sends a force-reply prompt ("âœï¸ Reply with the changes you want for <draftId> (up to 1,000 characters)."), stores `edit:reply:<promptMessageId>` â†’ draftId in KV for 24 hours (TTL 86 400 s) and answers "Reply to the prompt with your changes." (or alerts "âš ï¸ Could not send the edit prompt â€” please try again."). A text reply to that prompt of at most 1,000 characters dispatches `telegram_edit` with `{ draftId, instructions, userId, action: "edit" }`, deletes the mapping and confirms "âœ… Edit queued for <draftId> â€” GitHub Actions is working on it." A non-text reply gets a request for text, a reply over 1,000 characters gets a too-long notice and keeps the mapping, and a failed dispatch keeps the mapping and asks you to reply again. Publish revision prompts/dispatches are handled by `publish.yml` and `pipeline/src/publish/approval.ts`.
   - Free-plan limits fail closed; expected usage is well under 100 Worker requests per day and far below the Workers Free and KV Free quotas.

## 8. Preflight and the first live run

Preflight runs at the end of `setup.yml`. You can rerun it with **Actions â†’ Setup â†’ Run workflow**, or locally with `npm run pipeline -- preflight` once the environment variables are exported and the OpenCode CLI is installed. Its checks run in this order:

1. `env` â€” the four required secrets are present (`ZERNIO_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `OPENCODE_API_KEY`). Missing â†’ stops immediately without network calls.
2. `models.config` â€” for every tier whose key variable is present: the opencode model is in the opencode allowlist; the openrouter model is configured and ends with `:free`; the google model is in the google allowlist. Any problem â†’ stops.
3. `zernio.accounts` â€” `config/accounts.json` must contain two distinct, non-empty YouTube and Instagram ids, otherwise stops. Then `GET /v2/accounts` (paged) must return at most 2 accounts, and each configured id must exist with the matching platform.
4. `zernio.health.youtube` and `zernio.health.instagram` â€” only when the account list matched; each account must report `canPost: true` and `needsReconnect: false` via `GET /v2/accounts/<id>/health`.
5. `telegram.getMe` â€” always checked after the account gate; the token must resolve to a bot account (`is_bot`).
6. `model.smoke` â€” only when every earlier check passed. Sends one smoke prompt through the active model tier chain with the same tool-less OpenCode client used by editorial (not one call per tier). If anything earlier failed, the smoke call is skipped so no model budget is spent.
7. Finish â€” `ok` only when every check passed. On failure, when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are present, one Telegram alert is sent: a `ðŸš¨ Preflight failed` headline followed by one `â€¢ <check id>: <detail>` line per failed check, with secret values redacted.

It never posts. Check ids to expect in errors and alerts: `env`, `models.config`, `zernio.accounts`, `zernio.health.youtube`, `zernio.health.instagram`, `telegram.getMe`, `model.smoke`.

First live test:

1. Run **Actions â†’ Daily â†’ Run workflow** with `dry_run` unchecked (leave `date` empty for today in IST, or set `YYYY-MM-DD`). Or run the offline dry run first: **Actions â†’ Daily** with `dry_run` checked, which needs no secrets and uploads `work/dry-run/**`.
2. The approval draft arrives in Telegram as a 720Ã—1280 video preview whose caption shows title, format/mode, hook, up to five sources, verified claim count and expiry, with the four buttons; a follow-up message carries the full script, Instagram caption and YouTube first comment. Review it; try **Edit** or **Regenerate** once (each counts toward the 3-revision limit), then press **Approve & Post**.
3. Confirm the Telegram confirmation lists the YouTube Short and Instagram Reel links and that both open.
4. The auto draft (when news supports 2 drafts) is scheduled through Zernio for 08:30 IST, or published immediately if staging finishes at or after 08:20 IST (within 10 minutes of the slot). Confirm its publication after the 09:15 IST reconciliation or run `maintenance.yml` manually.
5. Do not use `force=true` unless you intentionally want a second live run for the same day: without it, `daily.yml` skips any day that already has `state/runs/<day>.json` and writes the skip reason to the GitHub Actions step summary.
6. Each daily run uploads an `ai-reels-<day>` artifact with 14-day retention (MP4s, covers, QA reports, assets, `work/editorial/plan.json`, `work/candidates.json`). Keep it until pending drafts are resolved, because **Edit** and **Regenerate** restore it into `work/`.

## 9. Local dry run (no credentials)

With Node 24, FFmpeg/FFprobe and the repository checked out: `npm ci`, then `npm run fonts`, then `npx remotion browser ensure`, then `DRY_RUN=1 npm run daily` (equivalently `npm run daily -- --dry-run`; optional `--date YYYY-MM-DD` and `--work-dir <dir>`, defaulting to the fixture day `2026-12-27` and `work`). No Playwright Chromium download and no OpenCode CLI are needed: the dry run substitutes the committed fixture model and fixture TTS, captures synthetic gradient screenshots instead of opening pages, and copies the fixture audio instead of running ffmpeg loudnorm. It rebuilds a sandbox under `work/dry-run/` (copying `config/`, the fixture `candidates.json` and `snapshots/`), runs editorial â†’ fact-check â†’ assets â†’ audio â†’ render â†’ QA, and never runs stage, publish, notify or reconcile and never calls Zernio, Telegram or a live model. The Remotion render and ffprobe inspection are real.

Expected result: the command prints a JSON summary, writes `work/dry-run/run-summary.json` and `work/dry-run/state/runs/2026-12-27-dry-run.json` with `errors: []` and two fixture drafts (`2026-12-27-auto-001` and `2026-12-27-approval-001`) that both report `qaPassed: true`, and leaves their rendered files under `work/dry-run/work/<draftId>/output/`. It exits non-zero if any stage errored, no drafts were produced, or any draft did not pass QA. `npm test` and `npm run lint` need no network or credentials.

The dry run is not a deployment preview of Zernio or Telegram; those integrations are exercised only by live runs in GitHub Actions.

## 10. Free-tier guardrails and deferred phases

| Service | Free limit relied on | Guardrail in the repo |
|---|---|---|
| GitHub Actions | public repos free standard minutes; private 2,000 min/month | CPU-only, rough daily cost of minutes, caches for npm/Playwright/Kokoro, workflow timeouts (45/25/15/20/25 min), no GPU runners |
| OpenCode Console | free models only | allowlist + preflight + 14 logical calls/day and 30 provider attempts/day caps; tool-less single-step `pipeline-json` agent |
| OpenRouter | `:free` models only | `requireFreeSuffix` check + preflight; tier skipped when the key is absent or model is not `:free`/not listed |
| Google AI Studio | free-tier key only | allowlist check + preflight; no billing account attached |
| Cloudflare Workers/KV | Workers Free, card not attached | secret header, allowlist, KV dedupe, 20/min + 200/day caps; hard failure, no overage |
| Zernio | first 2 connected accounts free, unlimited posts, no card | exactly YouTube + Instagram; preflight refuses extras; never add a card |

**Phase 5 (avatar and voice, later):** v1 renders an animated placeholder presenter and Kokoro-82M CPU TTS (`am_michael`). Phase 5 starts only when you provide: 2â€“5 minutes of clear, front-facing, well-lit video of yourself speaking to camera (normal voice, minimal background noise, looking at the lens); 2â€“3 minutes of clean voice recording (quiet room, normal speaking pace); 2â€“3 clear photos; and confirmation that the face and voice are your own. Those assets stay in private encrypted storage accessible only to you and the pipeline â€” never committed to the repo, never uploaded as public artifacts. Later secrets `KAGGLE_USERNAME` and `KAGGLE_KEY` are used only by the avatar step; Kaggle GPU quota is optional and falls back to the placeholder, and voice cloning is added only with commercial-use-compatible weights. Colab is not used.

**Phase 6 (post-launch optimization, later):** the weekly analytics digest (`weekly-report.yml`), prompt tuning and A/B cover/hook variants are not part of v1. Keep editorial config changes documented and reversible in git.
