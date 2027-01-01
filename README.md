# AI Brief Reels — agent-now

Automated daily pipeline that turns AI news into original 9:16 reels for YouTube Shorts and Instagram Reels:
source collection, editorial scripting and fact-checking with free model tiers, an animated avatar presenter,
locally generated Kokoro TTS voice, QA gates, Telegram approval, and publishing via Zernio. Runs on free tiers
only (GitHub Actions CPU, Cloudflare Workers/KV free plan) — never attach a payment method.

- Setup / go-live checklist: `docs/setup.md`
- Operations runbook: `docs/operations.md`
- Editorial style guide: `docs/style-guide.md`

Local offline dry run (no credentials):

```bash
npm ci && npm run fonts && npx remotion browser ensure && npm run daily -- --dry-run
```

Tests: `npm test`
