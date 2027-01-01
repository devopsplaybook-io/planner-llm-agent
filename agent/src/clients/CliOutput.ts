// Parsing helpers for CLI JSON output. Adapters use them to extract the
// reply and the usage metric from the JSON envelopes or JSONL streams
// printed by the coding-agent CLIs.

// Parses a JSON object from the CLI output. The CLI may print extra lines
// around the JSON envelope, so also try the slice between the outermost
// braces. For JSONL output only the whole trimmed text is tried.
export function parseJsonEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed.includes("{")) {
    return null;
  }
  const candidates = [trimmed];
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

// First non-empty string field among the given names, also looking one
// level into a nested 'data' object (used by JSONL event shapes).
export function extractEnvelopeString(
  stdout: string,
  fields: string[],
): string | null {
  for (const envelope of jsonEnvelopeCandidates(stdout)) {
    for (const field of fields) {
      const value = envelope[field];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    const data = envelope.data;
    if (data !== null && typeof data === "object" && !Array.isArray(data)) {
      for (const field of fields) {
        const value = (data as Record<string, unknown>)[field];
        if (typeof value === "string" && value.trim().length > 0) {
          return value.trim();
        }
      }
    }
  }
  return null;
}

// Numeric field of the JSON envelope (usage metrics like total_credits or
// total_cost_usd).
export function extractEnvelopeNumber(
  stdout: string,
  field: string,
): number | null {
  const envelope = parseJsonEnvelope(stdout);
  if (envelope === null) {
    return null;
  }
  const value = envelope[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// JSON envelopes of the output: the whole text for a single envelope, or
// every line for a JSONL stream (the lines are returned in order).
function jsonEnvelopeCandidates(stdout: string): Record<string, unknown>[] {
  const envelope = parseJsonEnvelope(stdout);
  if (envelope !== null) {
    return [envelope];
  }
  const envelopes: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        envelopes.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip lines that are not JSON objects.
    }
  }
  return envelopes;
}

// Usage and context metrics reported by the CLI envelope (all optional:
// missing fields are ignored).
export interface CliUsageMetrics {
  credits?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
  turns?: number;
}

// Parses every JSON object of the output: the single envelope, or every
// JSONL line of a stream, in order.
export function jsonlEnvelopes(stdout: string): Record<string, unknown>[] {
  return jsonEnvelopeCandidates(stdout);
}

// Numeric field of a record among the given names (snake/camel aliases).
export function extractNumberField(
  record: Record<string, unknown>,
  fields: string[],
): number | undefined {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

// Nested object field of a record.
export function extractObjectField(
  record: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> | undefined {
  for (const field of fields) {
    const value = record[field];
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  }
  return undefined;
}

// Extracts the token usage of a CLI envelope's usage object, deriving the
// context size from the input and cache token fields when any is present.
export function extractUsageFromObject(
  usage: Record<string, unknown> | undefined,
): CliUsageMetrics {
  if (usage === undefined) {
    return {};
  }
  const inputTokens = extractNumberField(usage, ["input_tokens", "inputTokens"]);
  const outputTokens = extractNumberField(usage, [
    "output_tokens",
    "outputTokens",
  ]);
  const cacheReadTokens = extractNumberField(usage, [
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cacheReadTokens",
  ]);
  const cacheWriteTokens = extractNumberField(usage, [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_write_tokens",
    "cacheWriteTokens",
  ]);
  const metrics: CliUsageMetrics = {};
  if (inputTokens !== undefined) metrics.inputTokens = inputTokens;
  if (outputTokens !== undefined) metrics.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) metrics.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) metrics.cacheWriteTokens = cacheWriteTokens;
  const contextParts = [inputTokens, cacheReadTokens, cacheWriteTokens].filter(
    (value): value is number => value !== undefined,
  );
  if (contextParts.length > 0) {
    metrics.contextTokens = contextParts.reduce((sum, value) => sum + value, 0);
  }
  return metrics;
}
