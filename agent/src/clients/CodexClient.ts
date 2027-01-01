import * as fse from "fs-extra";
import * as os from "os";
import * as path from "path";
import {
  CliUsageMetrics,
  extractNumberField,
  extractObjectField,
  jsonlEnvelopes,
} from "./CliOutput";
import { BaseCliAgent } from "./BaseCliAgent";

// OpenAI Codex CLI (https://developers.openai.com/codex): 'codex exec' runs
// a non-interactive execution with full access and no approvals, and
// '--output-last-message' writes the final reply to a file. '--json' emits
// a JSONL event stream (thread.started, item.completed, turn.completed with
// token usage). Authentication uses OPENAI_API_KEY or the ChatGPT login
// (codex login). Codex offers no system-prompt/tool-restriction flags:
// standalone prompts add '--ephemeral' to skip persisted session files.
export class CodexClient extends BaseCliAgent {
  readonly name = "codex";
  readonly displayName = "Codex";
  readonly authHint =
    "Ensure OPENAI_API_KEY is set or that the ChatGPT authentication is complete (codex login)";

  // Counter making the reply file name unique per invocation: concurrent
  // invocations starting within the same millisecond must never share one
  // (the shared mutable file name was a race that could return the reply
  // of another run).
  private replyFileCounter = 0;

  protected cliCommand(): string {
    return this.config.CODEX_CLI;
  }

  protected buildAuthCheckArgs(probePrompt: string): string[] {
    return this.buildExecArgs(probePrompt, null, {
      captureLastMessage: false,
      ephemeral: true,
      json: false,
    });
  }

  protected buildPromptArgs(prompt: string, model: string | null): string[] {
    return this.buildExecArgs(prompt, model, {
      captureLastMessage: true,
      ephemeral: false,
      json: true,
    });
  }

  protected buildStandalonePromptArgs(
    prompt: string,
    model: string | null,
  ): string[] {
    return this.buildExecArgs(prompt, model, {
      captureLastMessage: true,
      ephemeral: true,
      json: true,
    });
  }

  protected buildSessionArgs(
    mode: "new" | "resume" | "fork",
    id: string,
  ): string[] | null {
    if (mode === "resume") return ["resume", id];
    if (mode === "fork") return ["fork", id];
    // Codex picks the new thread id itself: no flag exists to force one.
    return null;
  }

  protected buildPromptInvocation(
    prompt: string,
    model: string | null,
    session?: { mode: "new" | "resume" | "fork"; id: string },
  ): string[] {
    const options = {
      captureLastMessage: true,
      ephemeral: false,
      json: true,
    };
    if (session === undefined || session.mode === "new") {
      return this.buildExecArgs(prompt, model, options);
    }
    const prefix =
      session.mode === "fork"
        ? ["exec", "fork", session.id]
        : ["exec", "resume", session.id];
    return this.buildExecArgs(prompt, model, options, prefix);
  }

  private buildExecArgs(
    prompt: string,
    model: string | null,
    options: { captureLastMessage: boolean; ephemeral: boolean; json: boolean },
    prefix: string[] = ["exec"],
  ): string[] {
    const args = [...prefix];
    if (model !== null) {
      args.push("-m", model);
    }
    args.push(
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "never",
      // The task working directory is not a Git repository: skip the check
      // so the CLI does not refuse to run.
      "--skip-git-repo-check",
    );
    if (options.json) {
      args.push("--json");
    }
    if (options.ephemeral) {
      args.push("--ephemeral");
    }
    if (options.captureLastMessage) {
      args.push("--output-last-message", this.buildReplyFile());
    }
    args.push(prompt);
    return args;
  }

  private buildReplyFile(): string {
    this.replyFileCounter++;
    return path.join(
      os.tmpdir(),
      `codex-last-message-${process.pid}-${Date.now()}-${this.replyFileCounter}.txt`,
    );
  }

  // The reply file of the current invocation is located from the invocation
  // arguments (never from instance state, which concurrent runs would race
  // on).
  private replyFileOf(args?: string[]): string | null {
    if (!args) {
      return null;
    }
    const index = args.indexOf("--output-last-message");
    return index !== -1 && index + 1 < args.length ? args[index + 1] : null;
  }

  protected async parseReply(
    result: { stdout: string; stderr: string },
    args?: string[],
  ): Promise<string | null> {
    const replyFile = this.replyFileOf(args);
    if (replyFile !== null) {
      try {
        const reply = (await fse.readFile(replyFile, "utf8")).trim();
        if (reply.length > 0) {
          return reply;
        }
      } catch {
        // Fall back to the raw output when the file is missing or unreadable.
      }
    }
    const jsonlReply = extractCodexJsonlReply(result.stdout);
    if (jsonlReply !== null) {
      return jsonlReply;
    }
    const trimmed = result.stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  protected extractSessionId(stdout: string): string | null {
    for (const event of jsonlEnvelopes(stdout)) {
      if (event.type !== "thread.started") continue;
      const direct = extractNumberOrString(event, ["thread_id", "threadId", "session_id", "sessionId"]);
      if (direct !== null) return direct;
      const data = extractObjectField(event, ["data"]);
      if (data !== undefined) {
        const nested = extractNumberOrString(data, [
          "thread_id",
          "threadId",
          "session_id",
          "sessionId",
        ]);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  protected async extractSessionUsage(
    result: { stdout: string; stderr: string },
  ): Promise<CliUsageMetrics> {
    try {
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasInput = false;
      let hasOutput = false;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      let contextTokens: number | undefined;
      let turns = 0;
      for (const event of jsonlEnvelopes(result.stdout)) {
        if (event.type !== "turn.completed") continue;
        turns++;
        const data = extractObjectField(event, ["data"]);
        const usage =
          extractObjectField(event, ["usage"]) ??
          (data !== undefined ? extractObjectField(data, ["usage"]) : undefined);
        if (usage === undefined) continue;
        const input = extractNumberField(usage, ["input_tokens", "inputTokens"]);
        if (input !== undefined) {
          inputTokens += input;
          hasInput = true;
          contextTokens = input;
        }
        const cached = extractNumberField(usage, [
          "cached_input_tokens",
          "cachedInputTokens",
          "cache_read_input_tokens",
          "cacheReadInputTokens",
        ]);
        if (cached !== undefined) {
          cacheReadTokens += cached;
          hasCacheRead = true;
        }
        const cacheWrite = extractNumberField(usage, [
          "cache_write_input_tokens",
          "cacheWriteInputTokens",
          "cache_creation_input_tokens",
          "cacheCreationInputTokens",
        ]);
        if (cacheWrite !== undefined) {
          cacheWriteTokens += cacheWrite;
          hasCacheWrite = true;
        }
        const output = extractNumberField(usage, [
          "output_tokens",
          "outputTokens",
        ]);
        if (output !== undefined) {
          outputTokens += output;
          hasOutput = true;
        }
      }
      const metrics: CliUsageMetrics = {};
      if (hasInput) metrics.inputTokens = inputTokens;
      if (hasOutput) metrics.outputTokens = outputTokens;
      if (hasCacheRead) metrics.cacheReadTokens = cacheReadTokens;
      if (hasCacheWrite) metrics.cacheWriteTokens = cacheWriteTokens;
      if (contextTokens !== undefined) metrics.contextTokens = contextTokens;
      if (turns > 0) metrics.turns = turns;
      return metrics;
    } catch {
      return {};
    }
  }

  // Removes the reply file of the settled invocation: per-invocation names
  // would otherwise accumulate in the temp directory.
  protected onInvocationSettled(args: string[]): void {
    const replyFile = this.replyFileOf(args);
    if (replyFile !== null) {
      fse.remove(replyFile).catch(() => undefined);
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
    return "Codex usage";
  }
}

function extractNumberOrString(
  record: Record<string, unknown>,
  fields: string[],
): string | null {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

// Fallback reply extraction from the Codex JSONL stream: the text of the
// last completed agent message.
function extractCodexJsonlReply(stdout: string): string | null {
  let reply: string | null = null;
  for (const event of jsonlEnvelopes(stdout)) {
    const type = typeof event.type === "string" ? event.type : "";
    const item = extractObjectField(event, ["item"]);
    if (
      item !== undefined &&
      item.type === "agent_message" &&
      typeof item.text === "string" &&
      item.text.trim().length > 0
    ) {
      reply = item.text;
      continue;
    }
    if (
      type === "agent_message" &&
      typeof event.text === "string" &&
      event.text.trim().length > 0
    ) {
      reply = event.text;
    }
  }
  return reply !== null ? reply.trim() : null;
}
