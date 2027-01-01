// Keeps the test suite hermetic: the ambient environment variables of the
// runtime environment (the agent container defines many of them) must never
// influence the tests. Generic integration/config variables are cleared by the
// shared helper; agent-specific variables are cleared here as well. Suites
// whose beforeEach restores a snapshot of the ambient environment call
// clearConfigEnvironment() again afterwards.
const {
  clearConfigEnvironment: clearSharedConfigEnvironment,
} = require("@devopsplaybook.io/common-utils/test-environment");

const ENV_VARIABLE_PREFIXES = [
  "AGENT_",
  "TASK_",
  "PLANNER_",
  "QODER_",
  "CLAUDE_",
  "COPILOT_",
  "CODEX_",
  "GEMINI_",
  "GITHUB_",
  "KUBERNETES_WEB_TOKEN_",
  "OTEL_",
];

const ENV_VARIABLE_NAMES = [
  "TMP_DIR",
  "TMP_DIR_MAX_AGE_HOURS",
  "WORKSPACE_CLEANUP_INTERVAL",
  "DEV_MODE",
  "CORE_SKILLS_PATH",
  "GNUPGHOME",
  "GIT_TERMINAL_PROMPT",
];

export function clearConfigEnvironment(): void {
  clearSharedConfigEnvironment();
  for (const key of Object.keys(process.env)) {
    if (
      ENV_VARIABLE_NAMES.includes(key) ||
      ENV_VARIABLE_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      delete process.env[key];
    }
  }
}

clearConfigEnvironment();

beforeEach(() => {
  clearConfigEnvironment();
});
