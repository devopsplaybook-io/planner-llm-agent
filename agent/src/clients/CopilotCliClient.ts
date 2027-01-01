import * as fse from "fs-extra";
import * as os from "os";
import * as path from "path";
import { getAgentSkillsPath } from "../AgentConfigRepository";
import { getCoreSkillsPath } from "../CoreSkills";
import { ExecFileError, extractErrorDetail, runCli } from "../CliUtils";
import { OTelLogger } from "../OTelContext";
import { CliUsageMetrics } from "./CliOutput";
import { BaseCliAgent } from "./BaseCliAgent";

const logger = OTelLogger().createModuleLogger("copilot-cli");

const SKILL_ADD_TIMEOUT_MS = 30000;
// Copilot offers no system-prompt/tool restriction flags: lean helper
// prompts disable the built-in MCP servers, custom instructions and the
// interactive questions instead.
const LEAN_HELPER_FLAGS = [
  "--disable-builtin-mcps",
  "--no-custom-instructions",
  "--no-ask-user",
];

// GitHub Copilot CLI (https://docs.github.com/copilot/concepts/agents/about-copilot-cli):
// a headless run prints only the final assistant reply with
// '--output-format text --silent' (the JSONL event stream of
// '--output-format json' can exceed the stdout buffer on long runs).
// '--usage-output-file' writes final usage statistics (credits and tokens)
// as JSON, used for telemetry only. Authentication relies on the GitHub
// token already provided to the agent (GH_TOKEN).
export class CopilotCliClient extends BaseCliAgent {
  readonly name = "copilot-cli";
  readonly displayName = "Copilot";
  readonly authHint =
    "Ensure GH_TOKEN is set to a GitHub token with a Copilot subscription";

  private usageFileCounter = 0;

  protected cliCommand(): string {
    return this.config.COPILOT_CLI;
  }

  protected buildAuthCheckArgs(probePrompt: string): string[] {
    const defaultModel = this.defaultModel();
    return [
      ...this.buildBaseArgs(
        probePrompt,
        defaultModel.length > 0 ? defaultModel : null,
      ),
      ...LEAN_HELPER_FLAGS,
    ];
  }

  protected buildPromptArgs(prompt: string, model: string | null): string[] {
    return [
      ...this.buildBaseArgs(prompt, model),
      "--yolo",
      "--usage-output-file",
      this.buildUsageFile(),
    ];
  }

  protected buildStandalonePromptArgs(
    prompt: string,
    model: string | null,
  ): string[] {
    return [...this.buildPromptArgs(prompt, model), ...LEAN_HELPER_FLAGS];
  }

  private buildBaseArgs(prompt: string, model: string | null): string[] {
    const args = ["-p", prompt];
    if (model !== null) {
      args.push("--model", model);
    }
    args.push("--output-format", "text", "--silent");
    return args;
  }

  protected buildSessionArgs(
    mode: "new" | "resume" | "fork",
    id: string,
  ): string[] | null {
    if (mode === "new") return ["--session-id", id];
    if (mode === "resume") return ["--resume", id];
    return null;
  }

  private buildUsageFile(): string {
    this.usageFileCounter++;
    return path.join(
      os.tmpdir(),
      `copilot-usage-${process.pid}-${Date.now()}-${this.usageFileCounter}.json`,
    );
  }

  private usageFileOf(args?: string[]): string | null {
    if (!args) {
      return null;
    }
    const index = args.indexOf("--usage-output-file");
    return index !== -1 && index + 1 < args.length ? args[index + 1] : null;
  }

  protected async extractSessionUsage(
    _result: { stdout: string; stderr: string },
    args?: string[],
  ): Promise<CliUsageMetrics> {
    const usageFile = this.usageFileOf(args);
    if (usageFile === null) {
      return {};
    }
    try {
      const content: unknown = JSON.parse(await fse.readFile(usageFile, "utf8"));
      const totals = newUsageAccumulator();
      collectUsageFields(content, totals);
      const metrics: CliUsageMetrics = {};
      if (totals.hasCredits) metrics.credits = totals.credits;
      if (totals.hasInput) metrics.inputTokens = totals.inputTokens;
      if (totals.hasOutput) metrics.outputTokens = totals.outputTokens;
      if (totals.hasCacheRead) metrics.cacheReadTokens = totals.cacheReadTokens;
      if (totals.hasCacheWrite)
        metrics.cacheWriteTokens = totals.cacheWriteTokens;
      if (totals.hasTurns) metrics.turns = totals.turns;
      if (totals.hasInput || totals.hasCacheRead || totals.hasCacheWrite) {
        metrics.contextTokens =
          (totals.hasInput ? totals.inputTokens : 0) +
          (totals.hasCacheRead ? totals.cacheReadTokens : 0) +
          (totals.hasCacheWrite ? totals.cacheWriteTokens : 0);
      }
      return metrics;
    } catch {
      return {};
    }
  }

  protected async parseReply(
    result: { stdout: string; stderr: string },
  ): Promise<string | null> {
    const reply = result.stdout.trim();
    return reply.length > 0 ? reply : null;
  }

  // Removes the usage output file of the settled invocation: unique names
  // would otherwise accumulate in the temp directory.
  protected onInvocationSettled(args: string[]): void {
    const usageFile = this.usageFileOf(args);
    if (usageFile !== null) {
      fse.remove(usageFile).catch(() => undefined);
    }
  }

  protected extractUsage(): number | null {
    return null;
  }

  protected buildListModelArgs(): string[] | null {
    return null;
  }

  protected parseModelList(): string[] {
    return [];
  }

  protected usageLabel(): string {
    return "Copilot usage";
  }

  // Registers the skills directories with the Copilot CLI: unlike the other
  // CLIs it does not discover the agent image skills or the agent-config
  // repository on its own, so without this registration the model never
  // sees the skills. The core skills directory is always registered and the
  // synced directory joins it when a config repository is configured.
  // Best-effort: a failure is logged and the agent keeps running.
  public async prepare(): Promise<void> {
    const skillsDirs = [getCoreSkillsPath(this.config)];
    if (this.config.AGENT_CONFIG_REPOSITORY.trim().length > 0) {
      skillsDirs.push(getAgentSkillsPath(this.config));
    }
    for (const skillsDir of skillsDirs) {
      try {
        await runCli(this.cliCommand(), ["skill", "add", skillsDir], {
          timeout: SKILL_ADD_TIMEOUT_MS,
          windowsHide: true,
        });
        logger.info(`Copilot skills directory registered: ${skillsDir}`);
      } catch (error) {
        logger.warn(
          `Copilot skills directory registration failed (the skills stay usable through the task prompt): ${extractErrorDetail(error as ExecFileError)}`,
        );
      }
    }
  }
}

interface UsageAccumulator {
  credits: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  hasCredits: boolean;
  hasInput: boolean;
  hasOutput: boolean;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  hasTurns: boolean;
}

function newUsageAccumulator(): UsageAccumulator {
  return {
    credits: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 0,
    hasCredits: false,
    hasInput: false,
    hasOutput: false,
    hasCacheRead: false,
    hasCacheWrite: false,
    hasTurns: false,
  };
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const CREDIT_KEYS = new Set([
  "aicredits",
  "totalaicredits",
  "credits",
  "totalcredits",
  "creditsused",
  "totalcreditsused",
]);
const INPUT_TOKEN_KEYS = new Set([
  "inputtokens",
  "totalinputtokens",
  "prompttokens",
  "totalprompttokens",
]);
const OUTPUT_TOKEN_KEYS = new Set([
  "outputtokens",
  "totaloutputtokens",
  "completiontokens",
  "totalcompletiontokens",
]);
const CACHE_READ_KEYS = new Set([
  "cachereadtokens",
  "cachereadinputtokens",
  "cachedinputtokens",
  "cachedtokens",
]);
const CACHE_WRITE_KEYS = new Set([
  "cachewritetokens",
  "cachewriteinputtokens",
  "cachecreationinputtokens",
]);
const TURN_KEYS = new Set(["turns", "turncount"]);

// Recursively sums the documented credit and token fields of the usage JSON
// (tolerant to the file's shape and to missing fields).
function collectUsageFields(value: unknown, totals: UsageAccumulator): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectUsageFields(entry, totals);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizedKey(key);
    if (typeof entry === "number" && Number.isFinite(entry)) {
      if (CREDIT_KEYS.has(normalized)) {
        totals.credits += entry;
        totals.hasCredits = true;
      } else if (INPUT_TOKEN_KEYS.has(normalized)) {
        totals.inputTokens += entry;
        totals.hasInput = true;
      } else if (OUTPUT_TOKEN_KEYS.has(normalized)) {
        totals.outputTokens += entry;
        totals.hasOutput = true;
      } else if (CACHE_READ_KEYS.has(normalized)) {
        totals.cacheReadTokens += entry;
        totals.hasCacheRead = true;
      } else if (CACHE_WRITE_KEYS.has(normalized)) {
        totals.cacheWriteTokens += entry;
        totals.hasCacheWrite = true;
      } else if (TURN_KEYS.has(normalized)) {
        totals.turns += entry;
        totals.hasTurns = true;
      }
      continue;
    }
    collectUsageFields(entry, totals);
  }
}
