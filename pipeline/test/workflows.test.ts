import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

interface WorkflowInput { description?: string; required?: boolean; type?: string; default?: unknown; options?: string[]; }
interface WorkflowOn {
  schedule?: Array<{ cron: string }>;
  workflow_dispatch?: { inputs?: Record<string, WorkflowInput> };
  repository_dispatch?: { types?: string[] };
  push?: unknown;
  pull_request?: unknown;
}
interface WorkflowStep { name?: string; id?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown>; }
interface WorkflowJob { "runs-on"?: string; "timeout-minutes"?: number; if?: string; env?: Record<string, string>; steps?: WorkflowStep[]; }
interface Workflow {
  name?: string; on: WorkflowOn; permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress"?: boolean }; env?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

const MODEL_SECRETS = ["GEMINI_API_KEY", "OPENCODE_API_KEY", "OPENROUTER_API_KEY"];
const PUBLISH_SECRETS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "ZERNIO_API_KEY"];
const REQUIRED_SETUP_SECRETS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "ZERNIO_API_KEY"];
const ALL_SETUP_SECRETS = ["GEMINI_API_KEY", "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "ZERNIO_API_KEY"];

function readRaw(name: string): string {
  return readFileSync(join(process.cwd(), ".github", "workflows", name), "utf8");
}
function loadWorkflow(name: string): Workflow {
  return parseYaml(readRaw(name)) as Workflow;
}
function jobOf(wf: Workflow, jobId: string): WorkflowJob {
  const job = wf.jobs[jobId];
  if (!job) throw new Error(`missing job ${jobId}`);
  return job;
}
function stepsOf(wf: Workflow, jobId: string): WorkflowStep[] {
  return jobOf(wf, jobId).steps ?? [];
}
function stepNames(wf: Workflow, jobId: string): string[] {
  return stepsOf(wf, jobId).map((s) => s.name ?? s.uses ?? "");
}
function stepOf(wf: Workflow, jobId: string, name: string): WorkflowStep {
  const found = stepsOf(wf, jobId).find((s) => s.name === name);
  if (!found) throw new Error(`missing step "${name}" in job ${jobId}`);
  return found;
}
function dispatchInputs(wf: Workflow): Record<string, WorkflowInput> {
  const inputs = wf.on.workflow_dispatch?.inputs;
  if (!inputs) throw new Error("missing workflow_dispatch inputs");
  return inputs;
}
function secretRefs(step: WorkflowStep): string[] {
  const refs = new Set<string>();
  for (const value of Object.values(step.env ?? {})) {
    for (const match of value.matchAll(/\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}/g)) refs.add(match[1]!);
  }
  return [...refs].sort();
}
function secretRefsInText(text: string): string[] {
  return [...new Set([...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]!))].sort();
}
function pipelineCommand(step: WorkflowStep): string | null {
  return (step.run ?? "").match(/npm run pipeline -- ([a-z]+)/)?.[1] ?? null;
}

describe("daily.yml", () => {
  it("runs at 06:30 IST, exposes dry_run/date/force dispatch inputs and declares workflow permissions and concurrency", () => {
    const wf = loadWorkflow("daily.yml");
    expect(wf.on.schedule).toEqual([{ cron: "0 1 * * *" }]);
    expect(wf.on).not.toHaveProperty("push");
    expect(wf.on).not.toHaveProperty("pull_request");
    const inputs = dispatchInputs(wf);
    expect(Object.keys(inputs).sort()).toEqual(["date", "dry_run", "force"]);
    expect(inputs.dry_run).toMatchObject({ type: "boolean", default: false });
    expect(inputs.force).toMatchObject({ type: "boolean", default: false });
    expect(inputs.date).toMatchObject({ type: "string", default: "" });
    expect(wf.permissions).toEqual({ contents: "write", actions: "read" });
    expect(wf.concurrency).toEqual({ group: "daily-pipeline", "cancel-in-progress": false });
    expect(jobOf(wf, "live")["runs-on"]).toBe("ubuntu-latest");
    expect(jobOf(wf, "live")["timeout-minutes"]).toBe(45);
    expect(jobOf(wf, "live").if).toContain("inputs.dry_run");
    expect(jobOf(wf, "dry-run").if).toContain("inputs.dry_run");
  });

  it("runs the live stages in order and gives each step only its own secrets", () => {
    const wf = loadWorkflow("daily.yml");
    const live = stepsOf(wf, "live");
    expect(wf.env).toBeUndefined();
    expect(jobOf(wf, "live").env).toBeUndefined();
    expect(live.map(pipelineCommand).filter((c) => c !== null)).toEqual([
      "reconcile", "collect", "editorial", "factcheck", "assets", "audio", "render", "qa", "stage", "notify"
    ]);
    expect(secretRefs(stepOf(wf, "live", "Reconcile prior posts"))).toEqual(PUBLISH_SECRETS);
    expect(secretRefs(stepOf(wf, "live", "Collect sources"))).toEqual([]);
    for (const name of ["Editorial plan and scripts", "Fact-check scripts"]) {
      const step = stepOf(wf, "live", name);
      expect(secretRefs(step)).toEqual(MODEL_SECRETS);
      expect(step.env).toMatchObject({ OPENCODE_MODEL: "${{ vars.OPENCODE_MODEL }}", OPENROUTER_MODEL: "${{ vars.OPENROUTER_MODEL }}", GEMINI_MODEL: "${{ vars.GEMINI_MODEL }}" });
    }
    for (const name of ["Install OpenCode CLI", "Capture assets", "Synthesize audio and captions", "Prepare Remotion toolchain", "Render reels", "QA checks"]) {
      expect(secretRefs(stepOf(wf, "live", name))).toEqual([]);
    }
    const opencodeInstall = stepOf(wf, "live", "Install OpenCode CLI");
    expect(opencodeInstall.run).toBe("npm install --global @opencode/cli@2");
    expect(live.indexOf(opencodeInstall)).toBeLessThan(live.indexOf(stepOf(wf, "live", "Editorial plan and scripts")));
    expect(secretRefs(stepOf(wf, "live", "Stage media and schedule auto post"))).toEqual(PUBLISH_SECRETS);
    const notify = stepOf(wf, "live", "Send previews and alerts");
    expect(secretRefs(notify)).toEqual(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);
    expect(notify.if).toContain("always()");
    for (const step of live) expect(step.run ?? "").not.toMatch(/secrets\.|OPENCODE_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY/);
    expect(secretRefsInText(readRaw("daily.yml"))).toEqual(ALL_SETUP_SECRETS);
  });

  it("derives the IST day, refuses duplicate live runs unless force is true, and skips work when the guard trips", () => {
    const wf = loadWorkflow("daily.yml");
    const guard = stepOf(wf, "live", "Resolve IST day and guard duplicate live runs");
    expect(guard.id).toBe("day");
    expect(guard.env).toMatchObject({ REQUESTED_DATE: "${{ inputs.date }}", FORCE: "${{ inputs.force }}" });
    expect(guard.run).toContain("TZ=Asia/Kolkata date +%F");
    expect(guard.run).toContain("state/runs/${DAY}.json");
    expect(guard.run).toContain('"$FORCE" != "true"');
    expect(guard.run).toContain("skip=true");
    expect(guard.run).toContain("skip=false");
    for (const name of ["Install OpenCode CLI", "Reconcile prior posts", "Send previews and alerts", "Commit state and content", "Upload reel artifact"]) {
      expect(stepOf(wf, "live", name).if).toContain("steps.day.outputs.skip != 'true'");
    }
    for (const name of ["Reconcile prior posts", "Editorial plan and scripts", "Stage media and schedule auto post"]) {
      expect(stepOf(wf, "live", name).run).toContain('--date "$DAY"');
    }
  });

  it("always commits state and content with rebase retries and uploads the 14-day reel artifact the publish workflow restores", () => {
    const wf = loadWorkflow("daily.yml");
    const names = stepNames(wf, "live");
    const commit = stepOf(wf, "live", "Commit state and content");
    expect(commit.if).toContain("always()");
    expect(commit.run).toContain('git add -A "$dir"');
    expect(commit.run).toContain("chore(state): daily run ${DAY}");
    expect(commit.run).toContain('git pull --rebase origin "${GITHUB_REF_NAME}"');
    expect(commit.run).toContain('[ "$attempt" = "3" ]');
    expect(secretRefs(commit)).toEqual([]);
    const upload = stepOf(wf, "live", "Upload reel artifact");
    expect(upload.uses).toBe("actions/upload-artifact@v4");
    expect(upload.if).toContain("always()");
    expect(upload.with).toMatchObject({ name: "ai-reels-${{ steps.day.outputs.day }}", "retention-days": 14 });
    const uploadPath = String(upload.with?.path ?? "");
    for (const entry of ["work/*/output/**", "work/*/assets/**", "work/*/qa/**", "work/editorial/plan.json", "work/candidates.json"]) {
      expect(uploadPath).toContain(entry);
    }
    expect(uploadPath).not.toContain("remotion-public");
    expect(names.indexOf("Send previews and alerts")).toBeLessThan(names.indexOf("Commit state and content"));
    expect(names.indexOf("Commit state and content")).toBeLessThan(names.indexOf("Upload reel artifact"));
  });

  it("runs only the offline fixture dry run, without secrets, when dry_run is dispatched", () => {
    const wf = loadWorkflow("daily.yml");
    const steps = stepsOf(wf, "dry-run");
    expect(steps.some((s) => s.run === "npm run daily -- --dry-run")).toBe(true);
    expect(steps.some((s) => (s.run ?? "").includes("npx remotion browser ensure"))).toBe(true);
    expect(JSON.stringify(jobOf(wf, "dry-run"))).not.toContain("secrets.");
    const upload = steps.find((s) => s.uses === "actions/upload-artifact@v4");
    expect(upload?.with).toMatchObject({ name: "ai-reels-dry-run", path: "work/dry-run/**", "retention-days": 14 });
  });
});

describe("publish.yml", () => {
  it("accepts Worker dispatch events and the manual fallback inputs with draft-scoped concurrency", () => {
    const wf = loadWorkflow("publish.yml");
    expect(wf.on.repository_dispatch?.types).toEqual(["telegram_approve", "telegram_edit", "telegram_regenerate", "telegram_skip"]);
    const inputs = dispatchInputs(wf);
    expect(Object.keys(inputs).sort()).toEqual(["action", "draft_id", "instructions"]);
    expect(inputs.draft_id).toMatchObject({ required: true, type: "string" });
    expect(inputs.action?.options).toEqual(["approve", "edit", "regenerate", "skip", "retry_platform"]);
    expect(wf.on).not.toHaveProperty("schedule");
    expect(wf.permissions).toEqual({ contents: "write", actions: "read" });
    expect(wf.concurrency).toEqual({ group: "draft-${{ github.event.client_payload.draftId || inputs.draft_id }}", "cancel-in-progress": false });
    expect(jobOf(wf, "publish")["runs-on"]).toBe("ubuntu-latest");
    expect(jobOf(wf, "publish")["timeout-minutes"]).toBe(25);
  });

  it("maps repository_dispatch payloads and manual inputs to a validated draft id, action and day", () => {
    const wf = loadWorkflow("publish.yml");
    const req = stepOf(wf, "publish", "Resolve draft and action");
    expect(req.id).toBe("req");
    expect(req.env).toMatchObject({
      EVENT_ACTION: "${{ github.event.action }}",
      PAYLOAD_DRAFT_ID: "${{ github.event.client_payload.draftId }}",
      PAYLOAD_INSTRUCTIONS: "${{ github.event.client_payload.instructions }}",
      INPUT_DRAFT_ID: "${{ inputs.draft_id }}",
      INPUT_ACTION: "${{ inputs.action }}"
    });
    for (const pair of ["telegram_approve) ACTION=\"approve\"", "telegram_edit) ACTION=\"edit\"", "telegram_regenerate) ACTION=\"regenerate\"", "telegram_skip) ACTION=\"skip\""]) {
      expect(req.run).toContain(pair);
    }
    expect(req.run).toContain("cut -d- -f1-3");
    expect(req.run).toContain("grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'");
    expect(req.run).toContain("instructions<<AI_REELS_EOF");
    expect(req.run).toContain('"$GITHUB_OUTPUT"');
  });

  it("restores the day artifact only for revisions and exposes model secrets only to the revision step", () => {
    const wf = loadWorkflow("publish.yml");
    const names = stepNames(wf, "publish");
    const restore = stepOf(wf, "publish", "Restore work artifact for revisions");
    const revisionIf = "${{ steps.req.outputs.action == 'edit' || steps.req.outputs.action == 'regenerate' }}";
    for (const name of ["Restore work artifact for revisions", "Install OpenCode CLI", "Install Playwright Chromium", "Prepare Remotion toolchain", "Apply edit or regenerate"]) {
      expect(stepOf(wf, "publish", name).if).toBe(revisionIf);
    }
    const opencodeInstall = stepOf(wf, "publish", "Install OpenCode CLI");
    expect(opencodeInstall.run).toBe("npm install --global @opencode/cli@2");
    expect(secretRefs(opencodeInstall)).toEqual([]);
    expect(names.indexOf("Restore work artifact for revisions")).toBeLessThan(names.indexOf("Install OpenCode CLI"));
    expect(names.indexOf("Install OpenCode CLI")).toBeLessThan(names.indexOf("Apply edit or regenerate"));
    expect(restore.run).toContain('gh api "/repos/${GITHUB_REPOSITORY}/actions/artifacts?name=ai-reels-${DAY}&per_page=100"');
    expect(restore.run).toContain("/actions/artifacts/${ARTIFACT_ID}/zip");
    expect(restore.run).toContain('unzip -q -o "${RUNNER_TEMP}/ai-reels-${DAY}.zip" -d work');
    expect(restore.env).toMatchObject({ DAY: "${{ steps.req.outputs.day }}", GH_TOKEN: "${{ github.token }}" });
    expect(names.indexOf("Restore work artifact for revisions")).toBeLessThan(names.indexOf("Apply edit or regenerate"));
    expect(names.indexOf("Prepare Remotion toolchain")).toBeLessThan(names.indexOf("Apply edit or regenerate"));

    const direct = stepOf(wf, "publish", "Apply approve, retry_platform or skip");
    expect(direct.if).toBe("${{ steps.req.outputs.action != 'edit' && steps.req.outputs.action != 'regenerate' }}");
    expect(direct.run).toBe('npm run pipeline -- publish --draft-id "$DRAFT_ID" --action "$ACTION" --date "$DAY"');
    expect(secretRefs(direct)).toEqual(PUBLISH_SECRETS);

    const revision = stepOf(wf, "publish", "Apply edit or regenerate");
    expect(secretRefs(revision)).toEqual(ALL_SETUP_SECRETS);
    expect(revision.env).toMatchObject({ OPENCODE_MODEL: "${{ vars.OPENCODE_MODEL }}", OPENROUTER_MODEL: "${{ vars.OPENROUTER_MODEL }}", GEMINI_MODEL: "${{ vars.GEMINI_MODEL }}" });
    expect(revision.run).toContain('ARGS+=(--instructions "$INSTRUCTIONS")');
    expect(revision.run).toContain('npm run pipeline -- publish "${ARGS[@]}"');
    for (const step of stepsOf(wf, "publish")) {
      if (step === revision) continue;
      for (const secret of MODEL_SECRETS) expect(secretRefs(step)).not.toContain(secret);
    }
    expect(secretRefsInText(readRaw("publish.yml"))).toEqual(ALL_SETUP_SECRETS);
  });

  it("sends the refreshed preview after a revision and always commits state with rebase retries", () => {
    const wf = loadWorkflow("publish.yml");
    const names = stepNames(wf, "publish");
    const notify = stepOf(wf, "publish", "Send revised preview and alerts");
    expect(notify.if).toContain("always()");
    expect(notify.if).toContain("steps.req.outputs.action == 'edit'");
    expect(notify.run).toBe('npm run pipeline -- notify --date "$DAY"');
    expect(secretRefs(notify)).toEqual(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);
    expect(names.indexOf("Apply edit or regenerate")).toBeLessThan(names.indexOf("Send revised preview and alerts"));
    expect(names.indexOf("Send revised preview and alerts")).toBeLessThan(names.indexOf("Commit state and content"));
    const commit = stepOf(wf, "publish", "Commit state and content");
    expect(commit.if).toContain("always()");
    expect(commit.if).toContain("steps.req.outputs.draft_id != ''");
    expect(commit.run).toContain("chore(state): ${ACTION} ${DRAFT_ID}");
    expect(commit.run).toContain('git pull --rebase origin "${GITHUB_REF_NAME}"');
    expect(commit.run).toContain('[ "$attempt" = "3" ]');
    expect(secretRefs(commit)).toEqual([]);
  });
});

describe("maintenance.yml", () => {
  it("runs at 09:15 and 20:00 IST with a manual remind input and write-only repo permissions", () => {
    const wf = loadWorkflow("maintenance.yml");
    expect(wf.on.schedule).toEqual([{ cron: "45 3 * * *" }, { cron: "30 14 * * *" }]);
    const inputs = dispatchInputs(wf);
    expect(Object.keys(inputs)).toEqual(["remind"]);
    expect(inputs.remind).toMatchObject({ type: "boolean", default: false });
    expect(wf.on).not.toHaveProperty("push");
    expect(wf.permissions).toEqual({ contents: "write" });
    expect(wf.concurrency).toEqual({ group: "maintenance", "cancel-in-progress": false });
    expect(jobOf(wf, "maintenance")["timeout-minutes"]).toBe(15);
  });

  it("reconciles at 09:15 IST and expires plus reminds at 20:00 IST or on manual request", () => {
    const wf = loadWorkflow("maintenance.yml");
    const names = stepNames(wf, "maintenance");
    const reconcile = stepOf(wf, "maintenance", "Reconcile post statuses");
    expect(reconcile.if).toBe("${{ github.event.schedule == '45 3 * * *' }}");
    expect(reconcile.run).toBe("npm run pipeline -- reconcile");
    expect(secretRefs(reconcile)).toEqual(PUBLISH_SECRETS);
    const nightly = stepOf(wf, "maintenance", "Expire stale drafts and send reminders");
    expect(nightly.if).toBe("${{ github.event.schedule == '30 14 * * *' || github.event_name == 'workflow_dispatch' }}");
    expect(nightly.env?.REMIND).toBe("${{ github.event.schedule == '30 14 * * *' || inputs.remind == true }}");
    expect(nightly.run).toContain('if [ "$REMIND" = "true" ]; then');
    expect(nightly.run).toContain("npm run pipeline -- maintenance --remind");
    expect(nightly.run).toContain("npm run pipeline -- maintenance\n");
    expect(secretRefs(nightly)).toEqual(PUBLISH_SECRETS);
    const commit = stepOf(wf, "maintenance", "Commit state");
    expect(commit.if).toContain("always()");
    expect(commit.run).toContain("chore(state): maintenance run ${GITHUB_RUN_ID}");
    expect(commit.run).toContain('git pull --rebase origin "${GITHUB_REF_NAME}"');
    expect(secretRefs(commit)).toEqual([]);
    expect(names.indexOf("Reconcile post statuses")).toBeLessThan(names.indexOf("Commit state"));
    expect(names.indexOf("Expire stale drafts and send reminders")).toBeLessThan(names.indexOf("Commit state"));
  });

  it("never receives model keys or any renderer/TTS tooling", () => {
    const raw = readRaw("maintenance.yml");
    expect(raw).not.toMatch(/OPENCODE_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|remotion|playwright|kokoro/i);
    expect(secretRefsInText(raw)).toEqual(PUBLISH_SECRETS);
    const wf = loadWorkflow("maintenance.yml");
    for (const step of stepsOf(wf, "maintenance")) expect(step.run ?? "").not.toMatch(/pipeline -- (daily|editorial|factcheck|assets|audio|render|qa|stage|publish|notify)\b/);
  });
});

describe("setup.yml", () => {
  it("is manual-only and commits account ids with write permission", () => {
    const wf = loadWorkflow("setup.yml");
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
    expect(wf.permissions).toEqual({ contents: "write" });
    expect(wf.concurrency).toEqual({ group: "setup", "cancel-in-progress": false });
    expect(jobOf(wf, "setup")["timeout-minutes"]).toBe(20);
  });

  it("validates secrets, writes Zernio account ids, commits them, then runs preflight without posting", () => {
    const wf = loadWorkflow("setup.yml");
    const names = stepNames(wf, "setup");
    const ordered = ["Validate required secrets", "Write Zernio account ids to config/accounts.json", "Commit config/accounts.json", "Run preflight (no posting)"].map((name) => names.indexOf(name));
    expect(ordered.every((index) => index >= 0)).toBe(true);
    expect([...ordered].sort((a, b) => a - b)).toEqual(ordered);

    const validate = stepOf(wf, "setup", "Validate required secrets");
    expect(secretRefs(validate)).toEqual(REQUIRED_SETUP_SECRETS);
    expect(validate.run).toContain("for name in ZERNIO_API_KEY TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID");
    expect(validate.run).toContain('if [ -z "${!name}" ]');
    expect(validate.run).toContain("exit 1");

    const write = stepOf(wf, "setup", "Write Zernio account ids to config/accounts.json");
    expect(write.run).toBe("npm run pipeline -- setup");
    expect(secretRefs(write)).toEqual(["ZERNIO_API_KEY"]);

    const commit = stepOf(wf, "setup", "Commit config/accounts.json");
    expect(commit.run).toContain("git add config/accounts.json");
    expect(commit.run).toContain("chore(config): record Zernio account ids");
    expect(commit.run).toContain('git pull --rebase origin "${GITHUB_REF_NAME}"');
    expect(secretRefs(commit)).toEqual([]);

    const opencodeInstall = stepOf(wf, "setup", "Install OpenCode CLI");
    expect(opencodeInstall.run).toBe("npm install --global @opencode/cli@2");
    expect(secretRefs(opencodeInstall)).toEqual([]);
    expect(names.indexOf("Commit config/accounts.json")).toBeLessThan(names.indexOf("Install OpenCode CLI"));
    expect(names.indexOf("Install OpenCode CLI")).toBeLessThan(names.indexOf("Run preflight (no posting)"));

    const preflight = stepOf(wf, "setup", "Run preflight (no posting)");
    expect(preflight.run).toBe("npm run pipeline -- preflight");
    expect(secretRefs(preflight)).toEqual(ALL_SETUP_SECRETS);
    expect(preflight.env).toMatchObject({ OPENCODE_MODEL: "${{ vars.OPENCODE_MODEL }}", OPENROUTER_MODEL: "${{ vars.OPENROUTER_MODEL }}", GEMINI_MODEL: "${{ vars.GEMINI_MODEL }}" });
  });

  it("only uses the expected secrets and never calls a posting command", () => {
    const raw = readRaw("setup.yml");
    expect(secretRefsInText(raw)).toEqual(ALL_SETUP_SECRETS);
    const wf = loadWorkflow("setup.yml");
    for (const step of stepsOf(wf, "setup")) {
      expect(step.run ?? "").not.toMatch(/secrets\./);
      expect(step.run ?? "").not.toMatch(/pipeline -- (publish|stage|notify|daily)\b/);
    }
  });
});
