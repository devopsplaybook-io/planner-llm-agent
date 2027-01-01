import * as fs from "fs-extra";
import * as path from "path";
import { validateAgentConfigFolder } from "./AgentConfigRepository";

// Maximum value of a seconds-based delay: Node clamps setTimeout/setInterval
// delays above 2^31-1 ms (about 24.8 days) to about 1 ms, which would turn a
// timer into a hot loop. The value is the millisecond maximum in seconds.
export const MAX_DELAY_SECONDS = 2147483;

// Built-in task timeout, also the fallback for an invalid hot-reloaded value.
export const DEFAULT_TASK_TIMEOUT_SECONDS = 3600;

// Attachments larger than this are skipped (0 disables the cap).
export const DEFAULT_TASK_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

// Workspace hygiene defaults (see WorkspaceCleanup.ts and the README
// "Workspace hygiene" section): stale temporary clones under TMP_DIR and
// comment-mode working directories older than 24 hours, or comment-mode
// working directories above 512 MiB, are pruned by an hourly sweep; 0
// disables each limit (the sweep itself is disabled by
// WORKSPACE_CLEANUP_INTERVAL=0).
export const DEFAULT_TMP_DIR_MAX_AGE_HOURS = 24;
export const DEFAULT_TASK_WORK_DIR_MAX_AGE_HOURS = 24;
export const DEFAULT_TASK_WORK_DIR_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_WORKSPACE_CLEANUP_INTERVAL = 3600;
export const MAX_WORKSPACE_MAX_AGE_HOURS = 8760;

// Defaults of the two reloadable timers, also the fallback for an invalid
// hot-reloaded interval.
export const DEFAULT_AGENT_NOTE_INTERVAL = 86400;
export const DEFAULT_AGENT_CONFIG_SYNC_INTERVAL = 300;

// Reference data (agent user and project catalog) cache lifetime: a project
// added or renamed becomes visible within this delay, while the per-poll
// reference calls stay rare.
export const DEFAULT_PLANNER_REFERENCE_TTL_SECONDS = 300;

// Done tasks older than this many days are omitted from the assigned-task
// poll (0 disables the filter); non-Done tasks are always returned.
export const DEFAULT_TASK_DONE_SINCE_DAYS = 7;

// Status that satisfies a task dependency: status names are project-defined,
// so it is configurable and validated against the project catalogs.
export const DEFAULT_DEPENDENCY_SATISFIED_STATUS = "Done";

// Startup warning emitted when PLANNER_URL uses plain HTTP: the API key and
// every Planner request then travel in cleartext.
export const PLAIN_HTTP_WARNING =
  "PLANNER_URL uses plain HTTP: the Planner API key is sent in cleartext; " +
  "use HTTPS unless Planner is reached over a trusted in-cluster or local network.";

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export class Config {
  public CONFIG_FILE: string;
  public DATA_DIR: string;
  public TMP_DIR: string;
  public DEV_MODE: boolean;

  public SERVICE_ID: string;
  public VERSION: string;

  // Agent
  public AGENT_NAME: string;
  public AGENT_ACTIONS_FILE: string;
  public PLANNER_URL: string;
  public PLANNER_API_KEY: string;
  // Lifetime in seconds of the Planner reference data cache (the agent user
  // and the visible project catalog).
  public PLANNER_REFERENCE_TTL: number;
  public TASK_POLLING_INTERVAL: number;
  public TASK_POLLING_MAX_INTERVAL: number;
  // Days of Done tasks kept in the assigned-task poll; 0 disables the filter
  // (Done tasks older than the cutoff are omitted, non-Done always kept).
  public TASK_DONE_SINCE_DAYS: number;
  public TASK_STATUS_CLEANUP: string;
  // Status name that satisfies a task dependency (a dependency whose status
  // is not this one still blocks the dependent task).
  public TASK_DEPENDENCY_SATISFIED_STATUS: string;
  public TASK_MAX_PARALLEL: number;
  public TASK_TIMEOUT: number;
  public TASK_SMART_SCHEDULING: boolean;
  public TASK_CONFLICT_MODE: string;
  public TASK_ADJUSTMENT_MAX_ROUNDS: number;
  // Periodic "still working" comment on tasks running longer than this
  // many seconds; 0 disables the progress comments.
  public TASK_PROGRESS_COMMENT_INTERVAL: number;
  // Maximum size of one task attachment downloaded from Planner, in bytes;
  // 0 disables the cap (see the README).
  public TASK_ATTACHMENT_MAX_BYTES: number;
  // Workspace hygiene: age limit of stale temporary clones under TMP_DIR
  // and of comment-mode task work directories, size cap of those work
  // directories, and interval of the pruning sweep (seconds); 0 disables
  // each limit (see WorkspaceCleanup.ts).
  public TMP_DIR_MAX_AGE_HOURS: number;
  public TASK_WORK_DIR_MAX_AGE_HOURS: number;
  public TASK_WORK_DIR_MAX_BYTES: number;
  public WORKSPACE_CLEANUP_INTERVAL: number;
  // Agent-managed task labels: a transient running label and the model/CLI
  // provenance labels accumulated across runs (see README).
  public TASK_LABELS: boolean;
  public TASK_RUNNING_LABEL: string;
  public TASK_MODEL_LABEL_PREFIX: string;
  public TASK_CLI_LABEL_PREFIX: string;
  // Legacy one-line "started working" comment, off by default: the running
  // label replaces it; enable the fallback for deployments relying on it.
  public AGENT_START_COMMENT: boolean;
  public AGENT_UTILITY_MODEL: string;
  public AGENT_EVALUATION_TIMEOUT: number;
  public AGENT_NOTE_PROJECT: string;
  public AGENT_NOTE_INTERVAL: number;

  // CLI agent
  public AGENT_CLI: string;
  public AGENT_AUTH_CHECK: string;
  // Qoder CLI
  public QODER_CLI: string;
  // Per-CLI command overrides
  public CLAUDE_CLI: string;
  public COPILOT_CLI: string;
  public CODEX_CLI: string;
  public GEMINI_CLI: string;

  // Git and GitHub integration
  public GIT_USER_NAME: string;
  public GIT_USER_EMAIL: string;
  public GITHUB_TOKEN: string;
  public GITHUB_TOKENS: string;
  public GIT_SSH_PRIVATE_KEY: string;
  public GIT_SSH_SIGNING: string;
  public GIT_GPG_PRIVATE_KEY: string;
  public GIT_GPG_KEY_ID: string;
  public GIT_GPG_PASSPHRASE: string;

  // Agent config repository
  public AGENT_CONFIG_REPOSITORY: string;
  public AGENT_CONFIG_BRANCH: string;
  public AGENT_CONFIG_FOLDER: string;
  public AGENT_CONFIG_SYNC_INTERVAL: number;
  // Core skills shipped with the agent image (empty resolves to the skills
  // directory sitting next to the compiled code)
  public CORE_SKILLS_PATH: string;

  // OpenTelemetry
  public OPENTELEMETRY_COLLECTOR_HTTP_TRACES: string;
  public OPENTELEMETRY_COLLECTOR_HTTP_METRICS: string;
  public OPENTELEMETRY_COLLECTOR_HTTP_LOGS: string;
  public OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: string;

  constructor() {
    this.DATA_DIR = process.env.DATA_DIR || "/data";
    this.TMP_DIR = process.env.TMP_DIR || "/tmp";
    this.DEV_MODE = process.env.DEV_MODE === "true";

    this.CONFIG_FILE =
      process.env.CONFIG_FILE || path.join(__dirname, "../config.json");

    this.SERVICE_ID = "planner-llm-agent";
    this.VERSION = "1";
    try {
      const pkg = fs.readJsonSync(path.resolve(__dirname, "../package.json"));
      if (pkg?.version) {
        this.VERSION = pkg.version;
      }
    } catch {
      // Keep default version when package.json is not available
    }

    this.AGENT_NAME = "planner-llm-agent";
    this.AGENT_ACTIONS_FILE = "/etc/planner/llm-agent.yaml";
    this.PLANNER_URL = "http://localhost:8080";
    this.PLANNER_API_KEY = "";
    this.PLANNER_REFERENCE_TTL = DEFAULT_PLANNER_REFERENCE_TTL_SECONDS;
    this.TASK_POLLING_INTERVAL = 60;
    // Adaptive polling ceiling: the polling interval doubles after every
    // consecutive idle poll, up to this many seconds.
    this.TASK_POLLING_MAX_INTERVAL = 300;
    this.TASK_DONE_SINCE_DAYS = DEFAULT_TASK_DONE_SINCE_DAYS;
    this.TASK_STATUS_CLEANUP = "Done";
    this.TASK_DEPENDENCY_SATISFIED_STATUS = DEFAULT_DEPENDENCY_SATISFIED_STATUS;
    this.TASK_MAX_PARALLEL = 1;
    this.TASK_TIMEOUT = DEFAULT_TASK_TIMEOUT_SECONDS;
    this.TASK_SMART_SCHEDULING = true;
    this.TASK_CONFLICT_MODE = "repo";
    // Bound of the adjustment passes re-running the CLI when new comments
    // arrived on a task while a step ran (0 = detection only).
    this.TASK_ADJUSTMENT_MAX_ROUNDS = 2;
    // Progress heartbeats are opt-in: 0 posts no periodic comment.
    this.TASK_PROGRESS_COMMENT_INTERVAL = 0;
    this.TASK_ATTACHMENT_MAX_BYTES = DEFAULT_TASK_ATTACHMENT_MAX_BYTES;
    this.TMP_DIR_MAX_AGE_HOURS = DEFAULT_TMP_DIR_MAX_AGE_HOURS;
    this.TASK_WORK_DIR_MAX_AGE_HOURS = DEFAULT_TASK_WORK_DIR_MAX_AGE_HOURS;
    this.TASK_WORK_DIR_MAX_BYTES = DEFAULT_TASK_WORK_DIR_MAX_BYTES;
    this.WORKSPACE_CLEANUP_INTERVAL = DEFAULT_WORKSPACE_CLEANUP_INTERVAL;
    this.TASK_LABELS = true;
    this.TASK_RUNNING_LABEL = "agent:running";
    this.TASK_MODEL_LABEL_PREFIX = "model:";
    // The CLI provenance label is opt-in: with a single CLI configured it
    // would add a constant label to every task (e.g. 'agent:qoder').
    this.TASK_CLI_LABEL_PREFIX = "";
    this.AGENT_START_COMMENT = false;
    this.AGENT_UTILITY_MODEL = "";
    // Bound of one scheduling round's utility-model evaluations (seconds).
    this.AGENT_EVALUATION_TIMEOUT = 30;
    this.AGENT_NOTE_PROJECT = "";
    this.AGENT_NOTE_INTERVAL = DEFAULT_AGENT_NOTE_INTERVAL;

    this.AGENT_CLI = "qoder";
    this.AGENT_AUTH_CHECK = "true";
    this.QODER_CLI = "qoder";
    this.CLAUDE_CLI = "claude";
    this.COPILOT_CLI = "copilot";
    this.CODEX_CLI = "codex";
    this.GEMINI_CLI = "gemini";

    this.GIT_USER_NAME = "planner-llm-agent";
    this.GIT_USER_EMAIL = "planner-llm-agent@users.noreply.github.com";
    this.GITHUB_TOKEN = "";
    this.GITHUB_TOKENS = "";
    this.GIT_SSH_PRIVATE_KEY = "";
    this.GIT_SSH_SIGNING = "false";
    this.GIT_GPG_PRIVATE_KEY = "";
    this.GIT_GPG_KEY_ID = "";
    this.GIT_GPG_PASSPHRASE = "";

    this.AGENT_CONFIG_REPOSITORY = "";
    this.AGENT_CONFIG_BRANCH = "main";
    this.AGENT_CONFIG_FOLDER = "";
    this.AGENT_CONFIG_SYNC_INTERVAL = DEFAULT_AGENT_CONFIG_SYNC_INTERVAL;
    this.CORE_SKILLS_PATH = "";

    this.OPENTELEMETRY_COLLECTOR_HTTP_TRACES = "";
    this.OPENTELEMETRY_COLLECTOR_HTTP_METRICS = "";
    this.OPENTELEMETRY_COLLECTOR_HTTP_LOGS = "";
    this.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER = "";
  }

  // Single-flight reload: a config change arriving while a reload is in
  // flight requests exactly one more pass that re-reads the file, and every
  // caller shares the same promise. A slow read therefore can never apply a
  // stale snapshot after a newer one, and a caller (the file watcher) only
  // resolves after the final pass, so the timers are re-armed with the
  // newest configuration.
  private reloadInFlight: Promise<void> | null = null;
  private reloadPending = false;

  public reload(): Promise<void> {
    if (this.reloadInFlight !== null) {
      this.reloadPending = true;
      return this.reloadInFlight;
    }
    this.reloadInFlight = (async () => {
      try {
        do {
          this.reloadPending = false;
          await this.reloadOnce();
        } while (this.reloadPending);
      } finally {
        this.reloadInFlight = null;
      }
    })();
    return this.reloadInFlight;
  }

  private async reloadOnce(): Promise<void> {
    let config: Record<string, unknown> = {};
    if (await fs.pathExists(this.CONFIG_FILE)) {
      config = await fs.readJson(this.CONFIG_FILE);
    }

    this.DATA_DIR = (config.DATA_DIR as string) || this.DATA_DIR;
    this.TMP_DIR = (config.TMP_DIR as string) || this.TMP_DIR;
    if (config.DEV_MODE !== undefined) {
      this.DEV_MODE = config.DEV_MODE === true;
    }

    if (config.AGENT_NAME) {
      this.AGENT_NAME = config.AGENT_NAME as string;
    }
    if (config.AGENT_ACTIONS_FILE) {
      this.AGENT_ACTIONS_FILE = config.AGENT_ACTIONS_FILE as string;
    }
    if (config.PLANNER_URL) {
      this.PLANNER_URL = config.PLANNER_URL as string;
    }
    if (config.PLANNER_API_KEY) {
      this.PLANNER_API_KEY = config.PLANNER_API_KEY as string;
    }
    if (config.PLANNER_REFERENCE_TTL !== undefined) {
      this.PLANNER_REFERENCE_TTL = config.PLANNER_REFERENCE_TTL as number;
    }
    if (config.TASK_POLLING_INTERVAL) {
      this.TASK_POLLING_INTERVAL = config.TASK_POLLING_INTERVAL as number;
    }
    if (config.TASK_POLLING_MAX_INTERVAL) {
      this.TASK_POLLING_MAX_INTERVAL =
        config.TASK_POLLING_MAX_INTERVAL as number;
    }
    // Explicit 0 disables the Done-task filter: it is a valid configured
    // value.
    if (config.TASK_DONE_SINCE_DAYS !== undefined) {
      this.TASK_DONE_SINCE_DAYS = config.TASK_DONE_SINCE_DAYS as number;
    }
    if (config.TASK_STATUS_CLEANUP) {
      this.TASK_STATUS_CLEANUP = config.TASK_STATUS_CLEANUP as string;
    }
    if (config.TASK_DEPENDENCY_SATISFIED_STATUS) {
      this.TASK_DEPENDENCY_SATISFIED_STATUS = (
        config.TASK_DEPENDENCY_SATISFIED_STATUS as string
      ).trim();
    }
    if (config.TASK_MAX_PARALLEL) {
      this.TASK_MAX_PARALLEL = config.TASK_MAX_PARALLEL as number;
    }
    if (config.TASK_TIMEOUT) {
      this.TASK_TIMEOUT = config.TASK_TIMEOUT as number;
    }
    if (config.TASK_SMART_SCHEDULING !== undefined) {
      this.TASK_SMART_SCHEDULING = config.TASK_SMART_SCHEDULING === true;
    }
    if (config.TASK_CONFLICT_MODE) {
      this.TASK_CONFLICT_MODE = config.TASK_CONFLICT_MODE as string;
    }
    // The kill switch (0) is a valid configured value.
    if (config.TASK_ADJUSTMENT_MAX_ROUNDS !== undefined) {
      this.TASK_ADJUSTMENT_MAX_ROUNDS =
        config.TASK_ADJUSTMENT_MAX_ROUNDS as number;
    }
    if (config.TASK_PROGRESS_COMMENT_INTERVAL !== undefined) {
      this.TASK_PROGRESS_COMMENT_INTERVAL =
        config.TASK_PROGRESS_COMMENT_INTERVAL as number;
    }
    // 0 disables the cap: it is a valid configured value.
    if (config.TASK_ATTACHMENT_MAX_BYTES !== undefined) {
      this.TASK_ATTACHMENT_MAX_BYTES =
        config.TASK_ATTACHMENT_MAX_BYTES as number;
    }
    // Workspace hygiene: an explicit 0 disables each limit/sweep.
    if (config.TMP_DIR_MAX_AGE_HOURS !== undefined) {
      this.TMP_DIR_MAX_AGE_HOURS = config.TMP_DIR_MAX_AGE_HOURS as number;
    }
    if (config.TASK_WORK_DIR_MAX_AGE_HOURS !== undefined) {
      this.TASK_WORK_DIR_MAX_AGE_HOURS =
        config.TASK_WORK_DIR_MAX_AGE_HOURS as number;
    }
    if (config.TASK_WORK_DIR_MAX_BYTES !== undefined) {
      this.TASK_WORK_DIR_MAX_BYTES = config.TASK_WORK_DIR_MAX_BYTES as number;
    }
    if (config.WORKSPACE_CLEANUP_INTERVAL !== undefined) {
      this.WORKSPACE_CLEANUP_INTERVAL =
        config.WORKSPACE_CLEANUP_INTERVAL as number;
    }
    if (config.TASK_LABELS !== undefined) {
      this.TASK_LABELS = config.TASK_LABELS === true;
    }
    // The empty value disables a label: it is a valid configured value.
    if (config.TASK_RUNNING_LABEL !== undefined) {
      this.TASK_RUNNING_LABEL = (config.TASK_RUNNING_LABEL ?? "") as string;
    }
    if (config.TASK_MODEL_LABEL_PREFIX !== undefined) {
      this.TASK_MODEL_LABEL_PREFIX = (
        config.TASK_MODEL_LABEL_PREFIX ?? ""
      ) as string;
    }
    if (config.TASK_CLI_LABEL_PREFIX !== undefined) {
      this.TASK_CLI_LABEL_PREFIX = (
        config.TASK_CLI_LABEL_PREFIX ?? ""
      ) as string;
    }
    if (config.AGENT_START_COMMENT !== undefined) {
      this.AGENT_START_COMMENT = config.AGENT_START_COMMENT === true;
    }
    if (config.AGENT_UTILITY_MODEL !== undefined) {
      this.AGENT_UTILITY_MODEL = (config.AGENT_UTILITY_MODEL ?? "") as string;
    }
    if (config.AGENT_EVALUATION_TIMEOUT) {
      this.AGENT_EVALUATION_TIMEOUT =
        config.AGENT_EVALUATION_TIMEOUT as number;
    }
    if (config.AGENT_NOTE_PROJECT) {
      this.AGENT_NOTE_PROJECT = config.AGENT_NOTE_PROJECT as string;
    }
    // Explicit 0 disables the scheduled note update: it is a valid value.
    if (config.AGENT_NOTE_INTERVAL !== undefined) {
      this.AGENT_NOTE_INTERVAL = config.AGENT_NOTE_INTERVAL as number;
    }
    if (config.AGENT_CLI) {
      this.AGENT_CLI = config.AGENT_CLI as string;
    }
    if (config.AGENT_AUTH_CHECK) {
      this.AGENT_AUTH_CHECK = config.AGENT_AUTH_CHECK as string;
    }
    if (config.QODER_CLI) {
      this.QODER_CLI = config.QODER_CLI as string;
    }
    if (config.CLAUDE_CLI) {
      this.CLAUDE_CLI = config.CLAUDE_CLI as string;
    }
    if (config.COPILOT_CLI) {
      this.COPILOT_CLI = config.COPILOT_CLI as string;
    }
    if (config.CODEX_CLI) {
      this.CODEX_CLI = config.CODEX_CLI as string;
    }
    if (config.GEMINI_CLI) {
      this.GEMINI_CLI = config.GEMINI_CLI as string;
    }
    if (config.GIT_USER_NAME) {
      this.GIT_USER_NAME = config.GIT_USER_NAME as string;
    }
    if (config.GIT_USER_EMAIL) {
      this.GIT_USER_EMAIL = config.GIT_USER_EMAIL as string;
    }
    if (config.GITHUB_TOKEN) {
      this.GITHUB_TOKEN = config.GITHUB_TOKEN as string;
    }
    if (config.GITHUB_TOKENS) {
      this.GITHUB_TOKENS = config.GITHUB_TOKENS as string;
    }
    if (config.GIT_SSH_PRIVATE_KEY) {
      this.GIT_SSH_PRIVATE_KEY = config.GIT_SSH_PRIVATE_KEY as string;
    }
    if (config.GIT_SSH_SIGNING) {
      this.GIT_SSH_SIGNING = config.GIT_SSH_SIGNING as string;
    }
    if (config.GIT_GPG_PRIVATE_KEY) {
      this.GIT_GPG_PRIVATE_KEY = config.GIT_GPG_PRIVATE_KEY as string;
    }
    if (config.GIT_GPG_KEY_ID) {
      this.GIT_GPG_KEY_ID = config.GIT_GPG_KEY_ID as string;
    }
    if (config.GIT_GPG_PASSPHRASE) {
      this.GIT_GPG_PASSPHRASE = config.GIT_GPG_PASSPHRASE as string;
    }

    if (config.AGENT_CONFIG_REPOSITORY) {
      this.AGENT_CONFIG_REPOSITORY = config.AGENT_CONFIG_REPOSITORY as string;
    }
    if (config.AGENT_CONFIG_BRANCH) {
      this.AGENT_CONFIG_BRANCH = config.AGENT_CONFIG_BRANCH as string;
    }
    if (config.AGENT_CONFIG_FOLDER) {
      this.AGENT_CONFIG_FOLDER = config.AGENT_CONFIG_FOLDER as string;
    }
    // Explicit 0 disables the periodic config-repository refresh.
    if (config.AGENT_CONFIG_SYNC_INTERVAL !== undefined) {
      this.AGENT_CONFIG_SYNC_INTERVAL =
        config.AGENT_CONFIG_SYNC_INTERVAL as number;
    }
    if (config.CORE_SKILLS_PATH !== undefined) {
      this.CORE_SKILLS_PATH = (config.CORE_SKILLS_PATH ?? "") as string;
    }

    if (config.OPENTELEMETRY_COLLECTOR_HTTP_TRACES) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_TRACES =
        config.OPENTELEMETRY_COLLECTOR_HTTP_TRACES as string;
    }
    if (config.OPENTELEMETRY_COLLECTOR_HTTP_METRICS) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_METRICS =
        config.OPENTELEMETRY_COLLECTOR_HTTP_METRICS as string;
    }
    if (config.OPENTELEMETRY_COLLECTOR_HTTP_LOGS) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_LOGS =
        config.OPENTELEMETRY_COLLECTOR_HTTP_LOGS as string;
    }
    if (config.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER) {
      this.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER =
        config.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER as string;
    }

    if (process.env.DATA_DIR) {
      this.DATA_DIR = process.env.DATA_DIR;
    }
    if (process.env.TMP_DIR) {
      this.TMP_DIR = process.env.TMP_DIR;
    }
    if (process.env.DEV_MODE) {
      this.DEV_MODE = process.env.DEV_MODE === "true";
    }
    if (process.env.AGENT_NAME) {
      this.AGENT_NAME = process.env.AGENT_NAME;
    }
    if (process.env.AGENT_ACTIONS_FILE) {
      this.AGENT_ACTIONS_FILE = process.env.AGENT_ACTIONS_FILE;
    }
    if (process.env.PLANNER_URL) {
      this.PLANNER_URL = process.env.PLANNER_URL;
    }
    if (process.env.PLANNER_API_KEY) {
      this.PLANNER_API_KEY = process.env.PLANNER_API_KEY;
    }
    if (process.env.PLANNER_REFERENCE_TTL) {
      this.PLANNER_REFERENCE_TTL = parseInt(process.env.PLANNER_REFERENCE_TTL);
    }
    if (process.env.TASK_POLLING_INTERVAL) {
      this.TASK_POLLING_INTERVAL = parseInt(process.env.TASK_POLLING_INTERVAL);
    }
    if (process.env.TASK_POLLING_MAX_INTERVAL) {
      this.TASK_POLLING_MAX_INTERVAL = parseInt(
        process.env.TASK_POLLING_MAX_INTERVAL,
      );
    }
    if (process.env.TASK_DONE_SINCE_DAYS !== undefined) {
      this.TASK_DONE_SINCE_DAYS = parseInt(process.env.TASK_DONE_SINCE_DAYS);
    }
    if (process.env.TASK_STATUS_CLEANUP) {
      this.TASK_STATUS_CLEANUP = process.env.TASK_STATUS_CLEANUP;
    }
    if (process.env.TASK_DEPENDENCY_SATISFIED_STATUS) {
      this.TASK_DEPENDENCY_SATISFIED_STATUS =
        process.env.TASK_DEPENDENCY_SATISFIED_STATUS.trim();
    }
    if (process.env.TASK_MAX_PARALLEL) {
      this.TASK_MAX_PARALLEL = parseFloat(process.env.TASK_MAX_PARALLEL);
    }
    if (process.env.TASK_TIMEOUT) {
      this.TASK_TIMEOUT = parseInt(process.env.TASK_TIMEOUT);
    }
    if (process.env.TASK_SMART_SCHEDULING !== undefined) {
      this.TASK_SMART_SCHEDULING = parseBooleanFlag(
        process.env.TASK_SMART_SCHEDULING,
        this.TASK_SMART_SCHEDULING,
      );
    }
    if (process.env.TASK_CONFLICT_MODE) {
      this.TASK_CONFLICT_MODE = process.env.TASK_CONFLICT_MODE;
    }
    if (process.env.TASK_ADJUSTMENT_MAX_ROUNDS) {
      this.TASK_ADJUSTMENT_MAX_ROUNDS = parseInt(
        process.env.TASK_ADJUSTMENT_MAX_ROUNDS,
      );
    }
    if (process.env.TASK_PROGRESS_COMMENT_INTERVAL) {
      this.TASK_PROGRESS_COMMENT_INTERVAL = parseInt(
        process.env.TASK_PROGRESS_COMMENT_INTERVAL,
      );
    }
    if (process.env.TASK_ATTACHMENT_MAX_BYTES) {
      this.TASK_ATTACHMENT_MAX_BYTES = parseInt(
        process.env.TASK_ATTACHMENT_MAX_BYTES,
        10,
      );
    }
    if (process.env.TMP_DIR_MAX_AGE_HOURS !== undefined) {
      this.TMP_DIR_MAX_AGE_HOURS = parseInt(
        process.env.TMP_DIR_MAX_AGE_HOURS,
        10,
      );
    }
    if (process.env.TASK_WORK_DIR_MAX_AGE_HOURS !== undefined) {
      this.TASK_WORK_DIR_MAX_AGE_HOURS = parseInt(
        process.env.TASK_WORK_DIR_MAX_AGE_HOURS,
        10,
      );
    }
    if (process.env.TASK_WORK_DIR_MAX_BYTES !== undefined) {
      this.TASK_WORK_DIR_MAX_BYTES = parseInt(
        process.env.TASK_WORK_DIR_MAX_BYTES,
        10,
      );
    }
    if (process.env.WORKSPACE_CLEANUP_INTERVAL !== undefined) {
      this.WORKSPACE_CLEANUP_INTERVAL = parseInt(
        process.env.WORKSPACE_CLEANUP_INTERVAL,
        10,
      );
    }
    if (process.env.TASK_LABELS !== undefined) {
      this.TASK_LABELS = parseBooleanFlag(
        process.env.TASK_LABELS,
        this.TASK_LABELS,
      );
    }
    if (process.env.TASK_RUNNING_LABEL !== undefined) {
      this.TASK_RUNNING_LABEL = process.env.TASK_RUNNING_LABEL;
    }
    if (process.env.TASK_MODEL_LABEL_PREFIX !== undefined) {
      this.TASK_MODEL_LABEL_PREFIX = process.env.TASK_MODEL_LABEL_PREFIX;
    }
    if (process.env.TASK_CLI_LABEL_PREFIX !== undefined) {
      this.TASK_CLI_LABEL_PREFIX = process.env.TASK_CLI_LABEL_PREFIX;
    }
    if (process.env.AGENT_START_COMMENT !== undefined) {
      this.AGENT_START_COMMENT = parseBooleanFlag(
        process.env.AGENT_START_COMMENT,
        this.AGENT_START_COMMENT,
      );
    }
    if (process.env.AGENT_UTILITY_MODEL !== undefined) {
      this.AGENT_UTILITY_MODEL = process.env.AGENT_UTILITY_MODEL ?? "";
    }
    if (process.env.AGENT_EVALUATION_TIMEOUT) {
      this.AGENT_EVALUATION_TIMEOUT = parseInt(
        process.env.AGENT_EVALUATION_TIMEOUT,
      );
    }
    if (process.env.AGENT_NOTE_PROJECT) {
      this.AGENT_NOTE_PROJECT = process.env.AGENT_NOTE_PROJECT;
    }
    if (process.env.AGENT_NOTE_INTERVAL) {
      this.AGENT_NOTE_INTERVAL = parseInt(process.env.AGENT_NOTE_INTERVAL);
    }
    if (process.env.AGENT_CLI) {
      this.AGENT_CLI = process.env.AGENT_CLI;
    }
    if (process.env.AGENT_AUTH_CHECK) {
      this.AGENT_AUTH_CHECK = process.env.AGENT_AUTH_CHECK;
    }
    if (process.env.QODER_CLI) {
      this.QODER_CLI = process.env.QODER_CLI;
    }
    if (process.env.CLAUDE_CLI) {
      this.CLAUDE_CLI = process.env.CLAUDE_CLI;
    }
    if (process.env.COPILOT_CLI) {
      this.COPILOT_CLI = process.env.COPILOT_CLI;
    }
    if (process.env.CODEX_CLI) {
      this.CODEX_CLI = process.env.CODEX_CLI;
    }
    if (process.env.GEMINI_CLI) {
      this.GEMINI_CLI = process.env.GEMINI_CLI;
    }
    if (process.env.GIT_USER_NAME) {
      this.GIT_USER_NAME = process.env.GIT_USER_NAME;
    }
    if (process.env.GIT_USER_EMAIL) {
      this.GIT_USER_EMAIL = process.env.GIT_USER_EMAIL;
    }
    if (process.env.GITHUB_TOKEN) {
      this.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
    }
    if (process.env.GITHUB_TOKENS) {
      this.GITHUB_TOKENS = process.env.GITHUB_TOKENS;
    }
    if (process.env.GIT_SSH_PRIVATE_KEY) {
      this.GIT_SSH_PRIVATE_KEY = process.env.GIT_SSH_PRIVATE_KEY;
    }
    if (process.env.GIT_SSH_SIGNING) {
      this.GIT_SSH_SIGNING = process.env.GIT_SSH_SIGNING;
    }
    if (process.env.GIT_GPG_PRIVATE_KEY) {
      this.GIT_GPG_PRIVATE_KEY = process.env.GIT_GPG_PRIVATE_KEY;
    }
    if (process.env.GIT_GPG_KEY_ID) {
      this.GIT_GPG_KEY_ID = process.env.GIT_GPG_KEY_ID;
    }
    if (process.env.GIT_GPG_PASSPHRASE) {
      this.GIT_GPG_PASSPHRASE = process.env.GIT_GPG_PASSPHRASE;
    }
    if (process.env.AGENT_CONFIG_REPOSITORY) {
      this.AGENT_CONFIG_REPOSITORY = process.env.AGENT_CONFIG_REPOSITORY;
    }
    if (process.env.AGENT_CONFIG_BRANCH) {
      this.AGENT_CONFIG_BRANCH = process.env.AGENT_CONFIG_BRANCH;
    }
    if (process.env.AGENT_CONFIG_FOLDER) {
      this.AGENT_CONFIG_FOLDER = process.env.AGENT_CONFIG_FOLDER;
    }
    if (process.env.AGENT_CONFIG_SYNC_INTERVAL) {
      this.AGENT_CONFIG_SYNC_INTERVAL = parseInt(
        process.env.AGENT_CONFIG_SYNC_INTERVAL,
      );
    }
    if (process.env.CORE_SKILLS_PATH !== undefined) {
      this.CORE_SKILLS_PATH = process.env.CORE_SKILLS_PATH ?? "";
    }
    if (process.env.OPENTELEMETRY_COLLECTOR_HTTP_TRACES) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_TRACES =
        process.env.OPENTELEMETRY_COLLECTOR_HTTP_TRACES;
    }
    if (process.env.OPENTELEMETRY_COLLECTOR_HTTP_METRICS) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_METRICS =
        process.env.OPENTELEMETRY_COLLECTOR_HTTP_METRICS;
    }
    if (process.env.OPENTELEMETRY_COLLECTOR_HTTP_LOGS) {
      this.OPENTELEMETRY_COLLECTOR_HTTP_LOGS =
        process.env.OPENTELEMETRY_COLLECTOR_HTTP_LOGS;
    }
    if (process.env.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER) {
      this.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER =
        process.env.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER;
    }
  }

  /**
   * The GitHub organization tokens parsed from GITHUB_TOKENS; malformed
   * entries are skipped (validation reports them).
   */
  public githubTokenEntries(): GithubTokenEntry[] {
    return parseGithubTokens(this.GITHUB_TOKENS);
  }

  public validate(): string[] {
    const errors: string[] = [];

    if (!this.AGENT_NAME || this.AGENT_NAME.trim().length === 0) {
      errors.push("AGENT_NAME is required");
    }

    if (!this.PLANNER_URL || this.PLANNER_URL.trim().length === 0) {
      errors.push("PLANNER_URL is required");
    } else if (!isValidHttpUrl(this.PLANNER_URL)) {
      errors.push(
        `PLANNER_URL must be a valid http(s) URL (current value: '${this.PLANNER_URL}')`,
      );
    }

    if (!this.PLANNER_API_KEY || this.PLANNER_API_KEY.trim().length === 0) {
      errors.push("PLANNER_API_KEY is required");
    }

    if (
      !Number.isInteger(this.TASK_POLLING_INTERVAL) ||
      this.TASK_POLLING_INTERVAL <= 0 ||
      this.TASK_POLLING_INTERVAL > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `TASK_POLLING_INTERVAL must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.TASK_POLLING_INTERVAL}')`,
      );
    }

    if (
      !Number.isInteger(this.PLANNER_REFERENCE_TTL) ||
      this.PLANNER_REFERENCE_TTL <= 0 ||
      this.PLANNER_REFERENCE_TTL > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `PLANNER_REFERENCE_TTL must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.PLANNER_REFERENCE_TTL}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_DONE_SINCE_DAYS) ||
      this.TASK_DONE_SINCE_DAYS < 0 ||
      this.TASK_DONE_SINCE_DAYS > 3650
    ) {
      errors.push(
        `TASK_DONE_SINCE_DAYS must be a non-negative integer of at most 3650 days (0 disables the filter) (current value: '${this.TASK_DONE_SINCE_DAYS}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_POLLING_MAX_INTERVAL) ||
      this.TASK_POLLING_MAX_INTERVAL <= 0 ||
      this.TASK_POLLING_MAX_INTERVAL > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `TASK_POLLING_MAX_INTERVAL must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.TASK_POLLING_MAX_INTERVAL}')`,
      );
    }

    if (
      !Number.isFinite(this.TASK_MAX_PARALLEL) ||
      this.TASK_MAX_PARALLEL <= 0
    ) {
      errors.push(
        `TASK_MAX_PARALLEL must be a positive number (current value: '${this.TASK_MAX_PARALLEL}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_TIMEOUT) ||
      this.TASK_TIMEOUT <= 0 ||
      this.TASK_TIMEOUT > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `TASK_TIMEOUT must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.TASK_TIMEOUT}')`,
      );
    }

    if (
      !Number.isInteger(this.AGENT_EVALUATION_TIMEOUT) ||
      this.AGENT_EVALUATION_TIMEOUT <= 0 ||
      this.AGENT_EVALUATION_TIMEOUT > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `AGENT_EVALUATION_TIMEOUT must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.AGENT_EVALUATION_TIMEOUT}')`,
      );
    }

    if (!TASK_CONFLICT_MODES.includes(this.TASK_CONFLICT_MODE as ConflictMode)) {
      errors.push(
        `TASK_CONFLICT_MODE must be one of ${TASK_CONFLICT_MODES.join(", ")} (current value: '${this.TASK_CONFLICT_MODE}')`,
      );
    }

    if (this.TASK_DEPENDENCY_SATISFIED_STATUS.trim().length === 0) {
      errors.push("TASK_DEPENDENCY_SATISFIED_STATUS must not be empty");
    }

    if (
      !Number.isInteger(this.TASK_ADJUSTMENT_MAX_ROUNDS) ||
      this.TASK_ADJUSTMENT_MAX_ROUNDS < 0
    ) {
      errors.push(
        `TASK_ADJUSTMENT_MAX_ROUNDS must be a non-negative integer (current value: '${this.TASK_ADJUSTMENT_MAX_ROUNDS}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_PROGRESS_COMMENT_INTERVAL) ||
      this.TASK_PROGRESS_COMMENT_INTERVAL < 0 ||
      this.TASK_PROGRESS_COMMENT_INTERVAL > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `TASK_PROGRESS_COMMENT_INTERVAL must be a non-negative integer of at most ${MAX_DELAY_SECONDS} seconds (current value: '${this.TASK_PROGRESS_COMMENT_INTERVAL}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_ATTACHMENT_MAX_BYTES) ||
      this.TASK_ATTACHMENT_MAX_BYTES < 0
    ) {
      errors.push(
        `TASK_ATTACHMENT_MAX_BYTES must be a non-negative integer (0 disables the cap) (current value: '${this.TASK_ATTACHMENT_MAX_BYTES}')`,
      );
    }

    if (
      !Number.isInteger(this.TMP_DIR_MAX_AGE_HOURS) ||
      this.TMP_DIR_MAX_AGE_HOURS < 0 ||
      this.TMP_DIR_MAX_AGE_HOURS > MAX_WORKSPACE_MAX_AGE_HOURS
    ) {
      errors.push(
        `TMP_DIR_MAX_AGE_HOURS must be a non-negative integer of at most ${MAX_WORKSPACE_MAX_AGE_HOURS} hours (0 disables the temporary-directory pruning) (current value: '${this.TMP_DIR_MAX_AGE_HOURS}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_WORK_DIR_MAX_AGE_HOURS) ||
      this.TASK_WORK_DIR_MAX_AGE_HOURS < 0 ||
      this.TASK_WORK_DIR_MAX_AGE_HOURS > MAX_WORKSPACE_MAX_AGE_HOURS
    ) {
      errors.push(
        `TASK_WORK_DIR_MAX_AGE_HOURS must be a non-negative integer of at most ${MAX_WORKSPACE_MAX_AGE_HOURS} hours (0 disables the age pruning) (current value: '${this.TASK_WORK_DIR_MAX_AGE_HOURS}')`,
      );
    }

    if (
      !Number.isInteger(this.TASK_WORK_DIR_MAX_BYTES) ||
      this.TASK_WORK_DIR_MAX_BYTES < 0
    ) {
      errors.push(
        `TASK_WORK_DIR_MAX_BYTES must be a non-negative integer (0 disables the size cap) (current value: '${this.TASK_WORK_DIR_MAX_BYTES}')`,
      );
    }

    if (
      !Number.isInteger(this.WORKSPACE_CLEANUP_INTERVAL) ||
      this.WORKSPACE_CLEANUP_INTERVAL < 0 ||
      this.WORKSPACE_CLEANUP_INTERVAL > MAX_DELAY_SECONDS
    ) {
      errors.push(
        `WORKSPACE_CLEANUP_INTERVAL must be a non-negative integer of at most ${MAX_DELAY_SECONDS} seconds (0 disables the periodic sweep) (current value: '${this.WORKSPACE_CLEANUP_INTERVAL}')`,
      );
    }

    // Agent-managed label names: the Planner stores names up to 100
    // characters and the labels filter uses the comma as separator. An
    // empty value disables the label/prefix, so only set values are checked.
    const labelSettings: [string, string][] = [
      ["TASK_RUNNING_LABEL", this.TASK_RUNNING_LABEL],
      ["TASK_MODEL_LABEL_PREFIX", this.TASK_MODEL_LABEL_PREFIX],
      ["TASK_CLI_LABEL_PREFIX", this.TASK_CLI_LABEL_PREFIX],
    ];
    for (const [name, value] of labelSettings) {
      if (value.length === 0) {
        continue;
      }
      if (value.includes(",")) {
        errors.push(
          `${name} must not contain a comma (current value: '${value}')`,
        );
      } else if (value.length > 100) {
        errors.push(
          `${name} must be at most 100 characters (current value: '${value}')`,
        );
      } else if (value !== value.trim()) {
        errors.push(
          `${name} must not start or end with whitespace (current value: '${value}')`,
        );
      }
    }

    // The git identity and the signing key id are written into ~/.gitconfig;
    // control characters (newlines in particular) could inject lines there
    // and into ~/.ssh/allowed_signers. The messages never echo the value.
    for (const name of ["GIT_USER_NAME", "GIT_USER_EMAIL"] as const) {
      if (hasControlCharacters(this[name])) {
        errors.push(`${name} must not contain control characters or newlines`);
      }
    }
    if (
      this.GIT_GPG_KEY_ID.length > 0 &&
      hasControlCharacters(this.GIT_GPG_KEY_ID)
    ) {
      errors.push(
        "GIT_GPG_KEY_ID must not contain control characters or newlines",
      );
    }

    // The organization tokens are optional; when set, every entry must be a
    // well-formed 'organization=token' pair so that a misconfiguration fails
    // fast at startup instead of surfacing inside a task.
    if (this.GITHUB_TOKENS.trim().length > 0) {
      const seen = new Set<string>();
      for (const part of this.GITHUB_TOKENS.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const separator = trimmed.indexOf("=");
        if (separator <= 0) {
          errors.push(
            `GITHUB_TOKENS entry '${trimmed}' must be in the format 'organization=token'`,
          );
          continue;
        }
        const organization = trimmed.slice(0, separator).trim();
        const token = trimmed.slice(separator + 1).trim();
        if (!isValidGithubOrganization(organization)) {
          errors.push(
            `GITHUB_TOKENS organization '${organization}' is not a valid GitHub organization name (alphanumeric characters and hyphens only)`,
          );
          continue;
        }
        if (token.length === 0) {
          errors.push(
            `GITHUB_TOKENS token must not be empty for organization '${organization}'`,
          );
          continue;
        }
        if (/[\s"'\\]/.test(token)) {
          errors.push(
            `GITHUB_TOKENS token for organization '${organization}' contains unsupported characters (whitespace, quotes or backslashes)`,
          );
          continue;
        }
        const key = organization.toLowerCase();
        if (seen.has(key)) {
          errors.push(
            `GITHUB_TOKENS contains a duplicate organization '${organization}'`,
          );
          continue;
        }
        seen.add(key);
      }
    }

    if (this.AGENT_CONFIG_REPOSITORY.trim().length > 0) {
      if (this.AGENT_CONFIG_BRANCH.trim().length === 0) {
        errors.push(
          "AGENT_CONFIG_BRANCH must not be empty when AGENT_CONFIG_REPOSITORY is set",
        );
      }
      if (
        !Number.isInteger(this.AGENT_CONFIG_SYNC_INTERVAL) ||
        this.AGENT_CONFIG_SYNC_INTERVAL < 0 ||
        this.AGENT_CONFIG_SYNC_INTERVAL > MAX_DELAY_SECONDS
      ) {
        errors.push(
          `AGENT_CONFIG_SYNC_INTERVAL must be a non-negative integer of at most ${MAX_DELAY_SECONDS} seconds (0 disables the periodic refresh) (current value: '${this.AGENT_CONFIG_SYNC_INTERVAL}')`,
        );
      }
    }

    // A hot-reloaded value escaping the synced repository must fail
    // validation explicitly instead of silently writing outside it (the
    // normalizer fails safe to the repository root for such values).
    if (
      this.AGENT_CONFIG_FOLDER.trim().length > 0 &&
      validateAgentConfigFolder(this.AGENT_CONFIG_FOLDER) !== null
    ) {
      errors.push(
        `AGENT_CONFIG_FOLDER must be a relative path without '..' or empty segments (current value: '${this.AGENT_CONFIG_FOLDER}')`,
      );
    }

    // The agent note is enabled by setting AGENT_NOTE_PROJECT (the interval
    // then defaults to a daily update); without a project the feature stays
    // disabled and no configuration error is raised.
    if (this.AGENT_NOTE_PROJECT.trim().length > 0) {
      if (
        !Number.isInteger(this.AGENT_NOTE_INTERVAL) ||
        this.AGENT_NOTE_INTERVAL < 0 ||
        this.AGENT_NOTE_INTERVAL > MAX_DELAY_SECONDS
      ) {
        errors.push(
          `AGENT_NOTE_INTERVAL must be a positive integer of at most ${MAX_DELAY_SECONDS} seconds or 0 to disable (current value: '${this.AGENT_NOTE_INTERVAL}')`,
        );
      }
    }

    if (
      !CLI_AGENT_NAMES.includes(
        this.AGENT_CLI.trim().toLowerCase() as CliAgentName,
      )
    ) {
      errors.push(
        `AGENT_CLI '${this.AGENT_CLI}' is not supported (supported CLIs: ${CLI_AGENT_NAMES.join(", ")})`,
      );
    }

    return errors;
  }

  /**
   * Warning to log once at startup when PLANNER_URL uses plain HTTP, or null
   * when it uses HTTPS (or is not a parsable URL, which validate() reports).
   */
  public plainHttpWarning(): string | null {
    try {
      return new URL(this.PLANNER_URL).protocol === "http:"
        ? PLAIN_HTTP_WARNING
        : null;
    } catch {
      return null;
    }
  }
}

// The coding-agent CLIs supported by the agent (AGENT_CLI values).
export const CLI_AGENT_NAMES = [
  "qoder",
  "claude-code",
  "copilot-cli",
  "codex",
  "gemini-cli",
] as const;

export type CliAgentName = (typeof CLI_AGENT_NAMES)[number];

// How automatic conflict keys are derived for smart scheduling (see the
// Scheduler module): 'repo' extracts repository slugs from the task
// description and comments, 'project' additionally serializes the tasks of
// the same Planner project, 'none' only honors explicit agent-lock keys.
export const TASK_CONFLICT_MODES = ["repo", "project", "none"] as const;

export type ConflictMode = (typeof TASK_CONFLICT_MODES)[number];

// Parses a boolean environment flag accepting 'true'/'1' and 'false'/'0';
// any other value keeps the current one.
export function parseBooleanFlag(value: string, current: boolean): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  return current;
}

export interface GithubTokenEntry {
  organization: string;
  token: string;
}

/**
 * Parses the GITHUB_TOKENS value: a comma-separated list of
 * 'organization=token' entries. Malformed entries are skipped; the
 * configuration validation reports them.
 */
export function parseGithubTokens(value: string): GithubTokenEntry[] {
  const entries: GithubTokenEntry[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const organization = trimmed.slice(0, separator).trim();
    const token = trimmed.slice(separator + 1).trim();
    if (organization.length === 0 || token.length === 0) {
      continue;
    }
    entries.push({ organization, token });
  }
  return entries;
}

/**
 * Environment variable name exposing the dedicated token of a GitHub
 * organization to the agent and its task processes (e.g. the organization
 * 'my-org' is exposed as GH_TOKEN_MY_ORG). The organization names accepted
 * by validate() cannot contain underscores, so the mapping is unambiguous.
 */
export function githubTokenEnvName(organization: string): string {
  return `GH_TOKEN_${organization.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/**
 * GitHub organization names accepted in GITHUB_TOKENS. GitHub organization
 * names are alphanumeric with hyphens; the strict charset also keeps the
 * GH_TOKEN_<ORG> mapping unambiguous (no underscores or dots).
 */
export const GITHUB_ORGANIZATION_PATTERN = /^[A-Za-z0-9-]+$/;

export function isValidGithubOrganization(value: string): boolean {
  return GITHUB_ORGANIZATION_PATTERN.test(value);
}

/**
 * Hot-reloaded workspace hygiene values are not re-validated (validate()
 * runs at startup only): invalid values fall back to the built-in default
 * (0 stays a valid "disabled" value).
 */
export function resolveHours(value: unknown, fallbackHours: number): number {
  return Number.isInteger(value) &&
    (value as number) >= 0 &&
    (value as number) <= MAX_WORKSPACE_MAX_AGE_HOURS
    ? (value as number)
    : fallbackHours;
}

export function resolveBytes(value: unknown, fallbackBytes: number): number {
  return Number.isInteger(value) && (value as number) >= 0
    ? (value as number)
    : fallbackBytes;
}

export function resolveInterval(
  value: unknown,
  fallbackSeconds: number,
): number {
  return Number.isInteger(value) &&
    (value as number) >= 0 &&
    (value as number) <= MAX_DELAY_SECONDS
    ? (value as number)
    : fallbackSeconds;
}

/**
 * Detects control characters (including CR/LF), which would break out of the
 * single-line values written into ~/.gitconfig and ~/.ssh/allowed_signers.
 */
export function hasControlCharacters(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- detecting them is the point
  return /[\u0000-\u001F\u007F]/.test(value);
}
