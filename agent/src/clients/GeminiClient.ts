import {
  CliUsageMetrics,
  extractEnvelopeString,
  extractNumberField,
  extractObjectField,
  parseJsonEnvelope,
} from "./CliOutput";
import { BaseCliAgent } from "./BaseCliAgent";

// Gemini CLI (https://google-gemini.github.io/gemini-cli/docs/cli/headless.html):
// a headless run prints a JSON envelope whose 'response' field carries the
// reply. Authentication uses GEMINI_API_KEY or the OAuth login; the usage
// metric is not reported by the CLI.
export class GeminiClient extends BaseCliAgent {
  readonly name = "gemini-cli";
  readonly displayName = "Gemini";
  readonly authHint =
    "Ensure GEMINI_API_KEY is set or that the OAuth login is complete (gemini)";

  protected cliCommand(): string {
    return this.config.GEMINI_CLI;
  }

  protected buildAuthCheckArgs(probePrompt: string): string[] {
    const args = ["-p", probePrompt];
    const defaultModel = this.defaultModel();
    if (defaultModel.length > 0) {
      args.push("--model", defaultModel);
    }
    args.push("--output-format", "json");
    return args;
  }

  protected buildPromptArgs(prompt: string, model: string | null): string[] {
    const args = ["-p", prompt];
    if (model !== null) {
      args.push("--model", model);
    }
    args.push("--output-format", "json", "--approval-mode", "yolo");
    return args;
  }

  // Gemini CLI offers no tool/system-prompt restriction flags: helper
  // prompts keep the same invocation (documented no-op).

  protected buildSessionArgs(
    mode: "new" | "resume" | "fork",
    id: string,
  ): string[] | null {
    if (mode === "new") return ["--session-id", id];
    if (mode === "resume") return ["--resume", id];
    return null;
  }

  protected extractSessionId(stdout: string): string | null {
    return extractEnvelopeString(stdout, ["session_id", "sessionId"]);
  }

  protected async extractSessionUsage(
    result: { stdout: string; stderr: string },
  ): Promise<CliUsageMetrics> {
    try {
      const envelope = parseJsonEnvelope(result.stdout);
      if (envelope === null) return {};
      const stats = extractObjectField(envelope, ["stats"]);
      if (stats === undefined) return {};
      const models = extractObjectField(stats, ["models"]);
      if (models === undefined) return {};
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasInput = false;
      let hasOutput = false;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      for (const entry of Object.values(models)) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const tokens = extractObjectField(
          entry as Record<string, unknown>,
          ["tokens"],
        );
        if (tokens === undefined) continue;
        const prompt = extractNumberField(tokens, ["prompt", "promptTokens", "input"]);
        if (prompt !== undefined) { inputTokens += prompt; hasInput = true; }
        const cached = extractNumberField(tokens, ["cached", "cachedTokens"]);
        if (cached !== undefined) { cacheReadTokens += cached; hasCacheRead = true; }
        const candidates = extractNumberField(tokens, ["candidates", "candidate", "output"]);
        if (candidates !== undefined) { outputTokens += candidates; hasOutput = true; }
        const thought = extractNumberField(tokens, ["thoughts", "thought"]);
        if (thought !== undefined) { outputTokens += thought; hasOutput = true; }
      }
      const metrics: CliUsageMetrics = {};
      if (hasInput) metrics.inputTokens = inputTokens;
      if (hasOutput) metrics.outputTokens = outputTokens;
      if (hasCacheRead) metrics.cacheReadTokens = cacheReadTokens;
      if (hasCacheWrite) metrics.cacheWriteTokens = cacheWriteTokens;
      if (hasInput || hasCacheRead || hasCacheWrite) {
        metrics.contextTokens =
          (hasInput ? inputTokens : 0) +
          (hasCacheRead ? cacheReadTokens : 0) +
          (hasCacheWrite ? cacheWriteTokens : 0);
      }
      return metrics;
    } catch {
      return {};
    }
  }

  protected async parseReply(
    result: { stdout: string; stderr: string },
  ): Promise<string | null> {
    return extractEnvelopeString(result.stdout, ["response", "result"]);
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
    return "Gemini usage";
  }
}
