import type { PlannerTask } from "../PlannerClient";
import { OTelLogger } from "../OTelContext";

const logger = OTelLogger().createModuleLogger("cli-agent");

// Task execution options coming from the matching action of the agent
// actions configuration: the model is the action model or the actions
// default model, the instruction is prepended to the task information and
// the timeout is the total budget of the task run in seconds (action timeout,
// then actions default.timeout; missing values fall back to the global
// TASK_TIMEOUT configuration), shared by all CLI passes (primary, fallback
// and adjustment rounds). The deadlineMs is the absolute epoch deadline of
// that budget: each CLI call only gets the remaining time. The cwd is the
// per-task working directory (each task runs in its own directory so parallel
// tasks never share one). Aborting the signal kills the CLI execution (the
// whole process group): used by the per-task cancel (see the Agent
// status_abort handling).
export interface TaskOptions {
  model?: string;
  instruction?: string;
  timeoutSeconds?: number;
  deadlineMs?: number;
  cwd?: string;
  abortSignal?: AbortSignal;
  // Opt-in session continuity (action level, default false): the first run
  // starts a CLI session whose id is persisted per task, adjustment rounds
  // resume it, and a comments-mode follow-up resumes or forks it.
  sessionContinuity?: boolean;
  // Per-task state file persisting the CLI session id per agent.
  sessionStateFile?: string;
  // Continue the persisted session instead of starting a new one.
  resumeSession?: boolean;
  // Fork the persisted session on resume (adapters without fork ignore it).
  forkSession?: boolean;
}

// Kind of a CLI invocation, carried in the session metrics so helper calls
// and task runs are separable.
export type PromptKind =
  | "task"
  | "utility-eval"
  | "agent-note"
  | "auth-probe"
  | "prompt";

// Options of a standalone prompt: the model overrides the actions default
// model and the timeout bounds the CLI call.
export interface PromptOptions {
  model?: string;
  timeoutMs?: number;
  kind?: PromptKind;
  // Context logged with the usage lines so concurrent prompts (agent note,
  // utility-model evaluations) stay distinguishable in the logs.
  purpose?: string;
}

/**
 * A coding-agent CLI able to execute the tasks assigned by Planner. Every
 * supported CLI (Qoder, Claude Code, Copilot CLI, Codex, Gemini CLI)
 * implements this interface; the shared behavior lives in BaseCliAgent.
 */
export interface CliAgentClient {
  // Registry name of the CLI (e.g. "qoder", "claude-code").
  readonly name: string;
  // Human-readable name used in logs and error messages.
  readonly displayName: string;
  // Guidance displayed when the startup authentication check fails.
  readonly authHint: string;
  // Optional startup preparation (e.g. registering the synced skills
  // directory with the CLI), run before the authentication checks.
  prepare?(): Promise<void>;
  checkAuthentication(): Promise<void>;
  performTask(
    task: PlannerTask,
    notesFile: string,
    options?: TaskOptions,
  ): Promise<string>;
  runPrompt(prompt: string, options?: PromptOptions): Promise<string>;
  // Models available to the account, or null when the CLI cannot list them
  // (model validation is then skipped).
  listModels(): Promise<string[] | null>;
  // The usage metric of the last run (credits, cost, ...), or null when the
  // CLI does not report one.
  readUsage(): Promise<number | null>;
  // Human-readable usage fact for the agent note.
  usageSummary(): Promise<string>;
}

// Runs the optional preparation of a CLI agent (startup, or first use when
// an action introduced the CLI at runtime); a failure is logged and must
// not stop the agent.
export async function prepareCliAgent(
  cliAgent: CliAgentClient,
): Promise<void> {
  try {
    await cliAgent.prepare?.();
  } catch (error) {
    logger.warn(
      `${cliAgent.displayName} preparation failed (continuing): ${(error as Error).message}`,
    );
  }
}
