import * as fse from "fs-extra";
import * as path from "path";
import type { AgentActionsConfig } from "../AgentActions";
import { getAgentConfigContentPath } from "../AgentConfigRepository";
import { writeJsonAtomic } from "../AtomicFile";
import { getCoreSkillsPath, listAvailableSkills, listCoreSkills } from "../CoreSkills";
import { AgentSessionMetrics } from "../AgentSessionMetrics";
import {
  Config,
  DEFAULT_TASK_TIMEOUT_SECONDS,
  MAX_DELAY_SECONDS,
  githubTokenEnvName,
} from "../Config";
import { CliAbortedError, ExecFileError, extractErrorDetail, isCliAbortError, runCli, RunCliOptions } from "../CliUtils";
import { OTelLogger, OTelTracer } from "../OTelContext";
import type { PlannerTask } from "../PlannerClient";
import { CliAgentClient, PromptOptions, TaskOptions } from "./CliAgent";

const logger = OTelLogger().createModuleLogger("cli-agent");

const AUTH_CHECK_TIMEOUT_MS = 120000;
const PROMPT_TIMEOUT_MS = 600000;
export const PROBE_PROMPT = "Reply with exactly: OK";

// A failed (or empty) model listing is cached this long before it is
// retried: a broken listing costs up to AUTH_CHECK_TIMEOUT_MS on every task
// start otherwise, while a transient failure still recovers automatically.
export const MODEL_LIST_FAILURE_TTL_MS = 5 * 60 * 1000;

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/**
 * Resolves the task timeout in seconds: the action timeout, then the actions
 * default timeout, then the global TASK_TIMEOUT, then the built-in default. A
 * value invalid for the timer (non-integer, non-positive or above
 * MAX_DELAY_SECONDS) is skipped so a hot-reloaded bad value falls back instead
 * of arming an immediate timeout.
 */
export function resolveTaskTimeoutSeconds(
  config: Config,
  agentActions?: AgentActionsConfig | null,
  action?: { timeout?: number | null } | null,
): number {
  const candidates = [
    action?.timeout,
    agentActions?.defaultTimeout,
    config.TASK_TIMEOUT,
  ];
  for (const candidate of candidates) {
    if (isValidTimeoutSeconds(candidate)) {
      return candidate;
    }
  }
  return DEFAULT_TASK_TIMEOUT_SECONDS;
}

function isValidTimeoutSeconds(
  value: number | null | undefined,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_DELAY_SECONDS
  );
}

function timeoutSecondsLabel(timeoutMs: number): number {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

// Raised when a CLI run is killed by its timeout or when the task timeout
// budget was already exhausted before the CLI was spawned.
export class CliTimeoutError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CliTimeoutError";
  }
}

export function isCliTimeoutError(error: unknown): error is CliTimeoutError {
  return error instanceof CliTimeoutError;
}

/**
 * CLI-agnostic implementation of a coding-agent client: task prompt
 * composition, model resolution, summary capture, footer building and usage
 * persistence. The concrete adapters only describe how their CLI is invoked
 * (command, arguments, output parsing).
 */
export abstract class BaseCliAgent implements CliAgentClient {
  protected config: Config;
  protected agentActions: AgentActionsConfig | null;
  // One session per task execution is recorded (metrics are disabled when
  // OpenTelemetry is not initialized).
  protected sessionMetrics = new AgentSessionMetrics();
  // Models available to the account, fetched once from the CLI and cached
  // for the lifetime of the client (undefined until the first fetch).
  private availableModels: string[] | undefined;
  // Until this time a failed listing is not retried; the cause was already
  // logged when it was recorded, so it stays visible at most once per TTL.
  private modelListFailureUntil: number | null = null;
  // Concurrent callers share one listing invocation instead of each paying
  // the CLI timeout.
  private modelListInFlight: Promise<string[] | null> | null = null;

  abstract readonly name: string;
  abstract readonly displayName: string;
  abstract readonly authHint: string;

  // The constructor stays public: the abstract class cannot be
  // instantiated directly and the adapters re-expose it.
  constructor(config: Config, agentActions?: AgentActionsConfig | null) {
    this.config = config;
    this.agentActions = agentActions ?? null;
  }

  // The CLI command invoked for every request.
  protected abstract cliCommand(): string;

  // Arguments of the startup authentication probe (the probe prompt is
  // provided by the caller so every adapter checks the same thing).
  protected abstract buildAuthCheckArgs(probePrompt: string): string[];

  // Arguments of a headless prompt with the resolved model (null runs the
  // CLI with its own default model).
  protected abstract buildPromptArgs(
    prompt: string,
    model: string | null,
  ): string[];

  // Asynchronous reply extraction from the CLI output; null when no reply can
  // be parsed (the caller falls back to the raw stdout). The exact arguments
  // of the invocation are provided so adapters that receive the reply through
  // a file (Codex '--output-last-message') can locate it — the file name is
  // unique per invocation, so it must not be shared through instance state
  // across concurrent runs.
  protected abstract parseReply(
    result: { stdout: string; stderr: string },
    args?: string[],
  ): Promise<string | null>;

  // Called once per CLI invocation when it settles (success or failure):
  // adapters can clean up per-invocation resources (e.g. the reply file of
  // the current run).
  protected onInvocationSettled(_args: string[]): void {}

  // Usage metric reported by this run (credits balance, cost, ...); null
  // when the CLI does not report one.
  protected abstract extractUsage(stdout: string): number | null;

  // Label of the usage metric in logs and in the task footer.
  protected abstract usageLabel(): string;

  // Arguments listing the models available to the account, or null when
  // the CLI has no model listing (validation is then skipped).
  protected abstract buildListModelArgs(): string[] | null;

  // Parses the model listing output into model names.
  protected abstract parseModelList(stdout: string): string[];

  // File persisting the usage metric between runs.
  protected usageFilePath(): string {
    return path.join(this.config.DATA_DIR, `${this.name}-usage.json`);
  }

  public async readUsage(): Promise<number | null> {
    try {
      const content = await fse.readJson(this.usageFilePath());
      const usage = content?.usage;
      return typeof usage === "number" && Number.isFinite(usage)
        ? usage
        : null;
    } catch {
      return null;
    }
  }

  protected async writeUsage(usage: number): Promise<void> {
    try {
      // Atomic write (temp file + rename) under the per-path lock: a
      // concurrent reader never sees a half-written JSON file.
      await writeJsonAtomic(this.usageFilePath(), { usage });
    } catch {
      // Non-fatal: the usage display is best-effort.
    }
  }

  public async usageSummary(): Promise<string> {
    const usage = await this.readUsage();
    return usage !== null
      ? `${this.usageLabel()}: ${this.formatUsage(usage)}`
      : `${this.usageLabel()} not reported by the CLI`;
  }

  protected formatUsage(usage: number): string {
    return usage.toFixed(2);
  }

  // The actions default.model is the only configurable default model; an
  // empty string means the CLI default model is used.
  protected defaultModel(): string {
    return this.agentActions?.defaultModel ?? "";
  }

  public async checkAuthentication(): Promise<void> {
    const span = OTelTracer().startSpan(`${this.name}-client.check-authentication`);
    // Apply the default model to the probe too, so a misconfigured model
    // fails fast at startup instead of on the first task.
    const args = this.buildAuthCheckArgs(PROBE_PROMPT);
    try {
      const result = await this.runAgentCli(args, {
        timeout: AUTH_CHECK_TIMEOUT_MS,
        windowsHide: true,
        killProcessGroup: true,
      }, "authentication check");
      // A zero exit code is not enough: verify that the probe actually
      // produced a reply so an empty-output CLI fails visibly at startup.
      const reply = (await this.parseReply(result, args)) ?? result.stdout;
      if (!reply.includes("OK")) {
        throw new Error(
          `${this.displayName} authentication probe did not return the expected reply. CLI output:\n${formatCliOutput(result)}`,
        );
      }
      // Capture the usage metric reported by the probe so the first task
      // can display the "before" value.
      const usage = this.extractUsage(result.stdout);
      if (usage !== null) {
        await this.writeUsage(usage);
        logger.info(
          `${this.usageLabel()} at startup: ${this.formatUsage(usage)}`,
        );
      }
    } finally {
      this.onInvocationSettled(args);
      span.end();
    }
  }

  public async performTask(
    task: PlannerTask,
    notesFile: string,
    options?: TaskOptions,
  ): Promise<string> {
    const span = OTelTracer().startSpan(`${this.name}-client.perform-task`);
    span.setAttribute("agent", this.name);
    // Every task runs in its own working directory (provided by the caller)
    // so parallel tasks never share one and cannot collide on the
    // filesystem; the notes file directory is the fallback.
    const workingDir = options?.cwd ?? path.dirname(notesFile);
    const summaryFile = getSummaryFile(notesFile);
    // The arguments identify the per-invocation resources (reply file):
    // they are kept for the settled cleanup below.
    let args: string[] | null = null;
    // Outcome of the CLI stage, set on the root and cli-run spans: a
    // preparation failure (before the CLI runs) stays 'error'.
    let outcome: "success" | "timeout" | "error" | "aborted" | null = null;
    let sessionModel = "auto";
    try {
      // Stage 1: prepare the prompt, the model and the usage baseline.
      const prepareSpan = OTelTracer().startSpan(
        `${this.name}-client.perform-task.prepare`,
        span,
      );
      let model: { model: string; source: string } | null = null;
      let promptArgs: string[] = [];
      let usageBefore: number | null = null;
      try {
        // Remove any summary file left over from a previous run so only the
        // output of this run is picked up.
        try {
          await fse.remove(summaryFile);
        } catch {
          // Non-fatal: the CLI overwrites the file anyway.
        }
        const prompt = await this.buildTaskPrompt(notesFile, workingDir, options);
        // The model of the matching action or the actions default model; the
        // task description still takes priority over both.
        model = resolveModel(task, options?.model?.trim() ?? "");
        if (model !== null) {
          logger.info(
            `${this.displayName} model: ${model.model} (from ${model.source})`,
          );
          await this.warnIfModelInvalid(model.model);
        }
        promptArgs = this.buildPromptArgs(prompt, model?.model ?? null);
        args = promptArgs;
        usageBefore = await this.readUsage();
        logger.info(
          `${this.usageLabel()} before task: ${formatUsageValue(usageBefore)}`,
        );
      } catch (error) {
        prepareSpan.recordException(error as Error);
        throw error;
      } finally {
        prepareSpan.end();
      }
      // Stage 2: run the CLI within the remaining task budget (the resolved
      // timeout, capped by the shared task deadline). The session metrics
      // time the CLI process itself and are recorded for failures (timeout,
      // CLI error) as well.
      sessionModel = model?.model ?? "auto";
      const sessionStartedAt = Date.now();
      const configuredMs = this.taskTimeoutSeconds(options) * 1000;
      const effectiveMs =
        options?.deadlineMs !== undefined
          ? Math.min(configuredMs, options.deadlineMs - Date.now())
          : configuredMs;
      const cliRunSpan = OTelTracer().startSpan(
        `${this.name}-client.perform-task.cli-run`,
        span,
      );
      for (const stageSpan of [span, cliRunSpan]) {
        stageSpan.setAttribute("agent", this.name);
        stageSpan.setAttribute("model", sessionModel);
        stageSpan.setAttribute("timeout_seconds", Math.max(0, effectiveMs) / 1000);
      }
      let result: { stdout: string; stderr: string };
      try {
        if (effectiveMs <= 0) {
          throw new CliTimeoutError(
            `${this.displayName} task execution timed out after ${timeoutSecondsLabel(effectiveMs)} seconds`,
            { cause: new Error("task timeout budget exhausted") },
          );
        }
        result = await this.runAgentCli(
          promptArgs,
          {
            timeout: effectiveMs,
            windowsHide: true,
            cwd: workingDir,
            maxBuffer: MAX_BUFFER_BYTES,
            killProcessGroup: true,
            abortSignal: options?.abortSignal,
          },
          "task execution",
        );
        outcome = "success";
        cliRunSpan.setAttribute("outcome", "success");
        span.setAttribute("outcome", "success");
        this.sessionMetrics.record({
          agent: this.name,
          model: sessionModel,
          durationMs: Date.now() - sessionStartedAt,
          status: "success",
        });
      } catch (error) {
        outcome = isCliAbortError(error)
          ? "aborted"
          : isCliTimeoutError(error)
            ? "timeout"
            : "error";
        cliRunSpan.setAttribute("outcome", outcome);
        span.setAttribute("outcome", outcome);
        cliRunSpan.recordException(error as Error);
        this.sessionMetrics.record({
          agent: this.name,
          model: sessionModel,
          durationMs: Date.now() - sessionStartedAt,
          status: isCliTimeoutError(error) ? "timeout" : "error",
        });
        throw error;
      } finally {
        cliRunSpan.end();
      }
      // Stage 3: collect the reply, the usage and the footer.
      const collectSpan = OTelTracer().startSpan(
        `${this.name}-client.perform-task.collect-reply`,
        span,
      );
      try {
        const usageAfter = this.extractUsage(result.stdout);
        if (usageAfter !== null) {
          await this.writeUsage(usageAfter);
        }
        logger.info(
          `${this.usageLabel()} after task: ${formatUsageValue(usageAfter)}`,
        );
        // Prefer the summary file the CLI was asked to write, then the parsed
        // reply, then the raw stdout as a last resort.
        let summary = "";
        let source = "";
        try {
          if (await fse.pathExists(summaryFile)) {
            summary = (await fse.readFile(summaryFile, "utf8")).trim();
            await fse.remove(summaryFile);
            source = "summary file";
          }
        } catch {
          // Fall back to the CLI output when the file cannot be read.
        }
        if (summary.length === 0) {
          const reply = await this.parseReply(result, args ?? undefined);
          if (reply !== null && reply.length > 0) {
            summary = reply;
            source = "cli reply";
          } else {
            summary = result.stdout.trim();
            source = summary.length > 0 ? "stdout" : "";
          }
        }
        if (summary.length === 0) {
          logger.error(
            `${this.displayName} produced no summary (stdout: ${result.stdout.length} chars, stderr: ${result.stderr.length} chars)`,
          );
          if (result.stdout.trim().length > 0) {
            logger.error(
              `${this.displayName} stdout: ${result.stdout.trim().slice(0, 500)}`,
            );
          }
          if (result.stderr.trim().length > 0) {
            logger.error(
              `${this.displayName} stderr: ${result.stderr.trim().slice(0, 500)}`,
            );
          }
          const emptyFooter = this.buildFooter(
            model,
            usageBefore,
            usageAfter,
            Date.now() - sessionStartedAt,
          );
          const noOutputMessage = `Task executed (no output returned by ${this.displayName})`;
          return emptyFooter.length > 0
            ? `${noOutputMessage}\n\n${emptyFooter}`
            : noOutputMessage;
        }
        logger.info(
          `${this.displayName} summary captured from ${source} (${summary.length} chars)`,
        );
        const footer = this.buildFooter(
          model,
          usageBefore,
          usageAfter,
          Date.now() - sessionStartedAt,
        );
        return footer.length > 0 ? `${summary}\n\n${footer}` : summary;
      } catch (error) {
        collectSpan.recordException(error as Error);
        throw error;
      } finally {
        collectSpan.end();
      }
    } catch (error) {
      if (outcome === "success") {
        span.setAttribute("outcome", "error");
      }
      throw error;
    } finally {
      if (outcome === null) {
        span.setAttribute("outcome", "error");
      }
      if (args !== null) {
        this.onInvocationSettled(args);
      }
      span.end();
    }
  }

  // Run a standalone prompt through the CLI and return the reply text.
  // Used for content generation outside of task execution (agent note,
  // utility-model evaluations, ...). The model defaults to the actions
  // default model and the timeout to the prompt timeout.
  public async runPrompt(
    prompt: string,
    options?: PromptOptions,
  ): Promise<string> {
    const span = OTelTracer().startSpan(`${this.name}-client.run-prompt`);
    const model = options?.model?.trim() || this.defaultModel();
    const args = this.buildPromptArgs(
      prompt,
      model.length > 0 ? model : null,
    );
    const timeoutMs = options?.timeoutMs ?? PROMPT_TIMEOUT_MS;
    // Concurrent prompts share one usage log: the purpose keeps the
    // interleaved lines distinguishable (agent note, utility-model
    // evaluations, ...).
    const purpose = options?.purpose?.trim() ?? "";
    const purposeSuffix = purpose.length > 0 ? ` (${purpose})` : "";
    try {
      const usageBefore = await this.readUsage();
      logger.info(
        `${this.usageLabel()} before prompt${purposeSuffix}: ${formatUsageValue(usageBefore)}`,
      );
      const result = await this.runAgentCli(args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        killProcessGroup: true,
      }, "prompt");
      const usageAfter = this.extractUsage(result.stdout);
      if (usageAfter !== null) {
        await this.writeUsage(usageAfter);
      }
      logger.info(
        `${this.usageLabel()} after prompt${purposeSuffix}: ${formatUsageValue(usageAfter)}`,
      );
      const reply = await this.parseReply(result, args);
      if (reply !== null && reply.length > 0) {
        return reply;
      }
      return result.stdout.trim();
    } finally {
      this.onInvocationSettled(args);
      span.end();
    }
  }

  // The task timeout in seconds: the per-action timeout resolved by the
  // caller, then the actions default timeout, then TASK_TIMEOUT, then the
  // built-in default. A hot-reloaded value above the timer maximum would
  // overflow the millisecond delay (Node clamps it to about 1 ms), so it
  // falls back instead of arming an immediate timeout.
  private taskTimeoutSeconds(options?: TaskOptions): number {
    return resolveTaskTimeoutSeconds(this.config, this.agentActions, {
      timeout: options?.timeoutSeconds,
    });
  }

  // The models available to the account, listed once by the CLI and cached
  // for the lifetime of the client. A failed or empty listing is cached for
  // MODEL_LIST_FAILURE_TTL_MS before it is retried, so a broken listing
  // cannot add its full timeout to every task start. Returns null when the
  // list cannot be obtained or the CLI has no listing: the model validation
  // is best-effort and is then skipped.
  public async listModels(): Promise<string[] | null> {
    if (this.availableModels !== undefined) {
      return this.availableModels;
    }
    const args = this.buildListModelArgs();
    if (args === null) {
      return null;
    }
    if (
      this.modelListFailureUntil !== null &&
      Date.now() < this.modelListFailureUntil
    ) {
      // The failure was logged when it was recorded.
      return null;
    }
    if (this.modelListInFlight !== null) {
      return this.modelListInFlight;
    }
    this.modelListInFlight = this.fetchAvailableModels(args).finally(() => {
      this.modelListInFlight = null;
    });
    return this.modelListInFlight;
  }

  private async fetchAvailableModels(
    args: string[],
  ): Promise<string[] | null> {
    try {
      const result = await runCli(this.cliCommand(), args, {
        timeout: AUTH_CHECK_TIMEOUT_MS,
        windowsHide: true,
        killProcessGroup: true,
      });
      const models = this.parseModelList(result.stdout);
      if (models.length === 0) {
        this.recordModelListFailure("the CLI returned no models");
        return null;
      }
      this.availableModels = models;
      this.modelListFailureUntil = null;
      return models;
    } catch (error) {
      this.recordModelListFailure((error as Error).message);
      return null;
    }
  }

  private recordModelListFailure(reason: string): void {
    this.modelListFailureUntil = Date.now() + MODEL_LIST_FAILURE_TTL_MS;
    logger.warn(
      `${this.displayName} model listing failed (${reason}): the model check is skipped for ${Math.round(
        MODEL_LIST_FAILURE_TTL_MS / 60000,
      )} minutes`,
    );
  }

  // When a task starts, the resolved model is checked against the models
  // available to the account: a typo in the configuration would otherwise
  // only surface as an obscure CLI failure during the task. The task still
  // runs: the CLI remains the authority on what it can execute.
  private async warnIfModelInvalid(model: string): Promise<void> {
    const models = await this.listModels();
    if (models === null) {
      return;
    }
    const known = models.some(
      (entry) => entry.toLowerCase() === model.toLowerCase(),
    );
    if (!known) {
      logger.warn(
        `Task model '${model}' is not available to this ${this.displayName} account (available models: ${models.join(", ")})`,
      );
    }
  }

  private async runAgentCli(
    args: string[],
    options: RunCliOptions,
    action: string,
  ): Promise<{ stdout: string; stderr: string }> {
    try {
      return await runCli(this.cliCommand(), args, options);
    } catch (error) {
      // A user-requested abort keeps its dedicated error type: the caller
      // (Agent) tells an abort apart from a timeout or a CLI failure.
      if (isCliAbortError(error)) {
        throw new CliAbortedError(`${this.displayName} ${action} aborted`);
      }
      const execError = error as ExecFileError;
      if (execError.code === "ENOENT") {
        throw new Error(
          `${this.displayName} CLI '${this.cliCommand()}' not found in PATH`,
          { cause: error },
        );
      }
      if (execError.killed) {
        throw new CliTimeoutError(
          `${this.displayName} ${action} timed out after ${timeoutSecondsLabel(options.timeout ?? 0)} seconds`,
          { cause: error },
        );
      }
      throw new Error(
        `${this.displayName} ${action} failed:\n${extractErrorDetail(execError)}`,
        { cause: error },
      );
    }
  }

  // The footer appended to every task comment displays the model used, the
  // usage metric before and after the task execution and the elapsed
  // duration of the run.
  protected buildFooter(
    model: { model: string; source: string } | null,
    usageBefore: number | null,
    usageAfter: number | null,
    durationMs: number | null = null,
  ): string {
    const usage = this.usageFooter(usageBefore, usageAfter);
    if (model === null && usage === null && durationMs === null) {
      return "";
    }
    const parts = [`Model: ${model !== null ? model.model : "auto"}`];
    if (usage !== null) {
      parts.push(usage);
    }
    if (durationMs !== null) {
      parts.push(`Duration: ${formatDuration(durationMs)}`);
    }
    return `---\n${parts.join(" · ")}`;
  }

  protected usageFooter(
    usageBefore: number | null,
    usageAfter: number | null,
  ): string | null {
    if (usageBefore === null && usageAfter === null) {
      return null;
    }
    return `${this.usageLabel()}: ${formatUsageValue(usageBefore)} -> ${formatUsageValue(usageAfter)}`;
  }

  private async buildTaskPrompt(
    notesFile: string,
    workingDir: string,
    options?: TaskOptions,
  ): Promise<string> {
    const summaryFile = getSummaryFile(notesFile);
    const promptLines = [
      "You are an autonomous agent working on an assigned task.",
    ];
    const instruction = options?.instruction?.trim();
    if (instruction) {
      // The instruction comes on top of the task information: it refines
      // how the task documented in the notes file must be executed.
      promptLines.push(
        "Instructions for this task (apply them on top of the task information):",
        instruction,
      );
    }
    promptLines.push(
      `Task documentation file: ${notesFile}`,
      "Read the documentation file first: it contains the task description and all comments.",
      `Working directory: ${workingDir} (this task runs in its own working directory; create all task files there — other tasks may run in parallel in their own directories).`,
      "Git and the GitHub CLI (gh) are already configured with authentication for Git and GitHub operations.",
    );
    const githubTokenEntries = this.config.githubTokenEntries();
    if (githubTokenEntries.length > 0) {
      promptLines.push(
        "The default GH_TOKEN does not necessarily have the rights for every GitHub organization.",
        'Dedicated tokens are available per organization: for gh operations on repositories of an organization listed below, prefix the command with its token variable, e.g. GH_TOKEN="$GH_TOKEN_MY_ORG" gh pr create.',
        `Organizations and token variables: ${githubTokenEntries
          .map(
            (entry) =>
              `${entry.organization} -> ${githubTokenEnvName(entry.organization)}`,
          )
          .join(", ")}.`,
      );
    }
    if (this.config.AGENT_CONFIG_REPOSITORY.trim().length > 0) {
      promptLines.push(
        `Agent configuration (skills, configuration files and other resources) is synced locally at: ${getAgentConfigContentPath(this.config)}. Use it whenever it is relevant to the task.`,
      );
    }
    // The core skills ship with the agent image and are available even when
    // no agent config repository is configured.
    if ((await listCoreSkills(this.config)).length > 0) {
      promptLines.push(
        `Core skills (shipped with the agent image) are available at: ${getCoreSkillsPath(this.config)}.`,
      );
    }
    // Listing the skills makes them visible to every CLI, including the
    // ones that do not discover the synced repository or the image skills
    // on their own.
    const skills = await listAvailableSkills(this.config);
    if (skills.length > 0) {
      promptLines.push(
        `Available skills (read the SKILL.md of the relevant one before starting): ${skills
          .map((skill) => `'${skill.name} — ${skill.description}'`)
          .join("; ")}.`,
      );
    }
    promptLines.push(
      "1. Perform the task described in the documentation file.",
      '2. Keep the "Agent Notes" section of the documentation file updated as one concise, rolling structured state (goal, progress, decisions, open items) of a few KB at most: replace outdated content instead of appending a new section on every run.',
      `3. Write a concise summary (a few sentences — not a copy of the Agent Notes) of what has been done to the file: ${summaryFile}. The summary will be posted as a comment on the task.`,
      "4. Nothing of this session survives after it ends: never state or imply that something will be checked, watched, merged or finished later or in the background. If a follow-up check or action would be needed after this run, do not promise it — instead comment on the task a suggestion to create a follow-up Planner task for it (the planner-tasks skill explains how).",
    );
    return promptLines.join("\n");
  }
}

function getSummaryFile(notesFile: string): string {
  if (notesFile.endsWith("-Agent.md")) {
    return `${notesFile.slice(0, -"-Agent.md".length)}-Agent-Summary.md`;
  }
  return `${notesFile}-Summary.md`;
}

// The model is resolved with the task description taking priority over the
// configured default: a task can request a specific model with an
// 'agent-model: <model>' line in its description (the legacy
// 'qoder-model:' line is still accepted). Exported so the Agent can fill
// the running-task metadata with the model that will be used.
export function resolveModel(
  task: PlannerTask,
  defaultModel: string,
): { model: string; source: string } | null {
  const fromTask = extractTaskModel(task.description);
  if (fromTask !== null) {
    return { model: fromTask, source: "task description" };
  }
  const trimmed = defaultModel.trim();
  if (trimmed.length > 0) {
    return { model: trimmed, source: "default" };
  }
  return null;
}

export function extractTaskModel(description: string): string | null {
  const generic = description.match(/^\s*agent-model:\s*(\S+)/im);
  if (generic) {
    return generic[1];
  }
  const legacy = description.match(/^\s*qoder-model:\s*(\S+)/im);
  return legacy ? legacy[1] : null;
}

function formatUsageValue(usage: number | null): string {
  return usage !== null ? usage.toFixed(2) : "unknown";
}

// Compact elapsed-time rendering for the report footer (23m, 1h05m).
function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function formatCliOutput(result: { stdout: string; stderr: string }): string {
  const parts: string[] = [];
  if (result.stdout.trim().length > 0) {
    parts.push(`stdout: ${result.stdout.trim().slice(0, 500)}`);
  }
  if (result.stderr.trim().length > 0) {
    parts.push(`stderr: ${result.stderr.trim().slice(0, 500)}`);
  }
  return parts.length > 0 ? parts.join("\n") : "(no output)";
}
