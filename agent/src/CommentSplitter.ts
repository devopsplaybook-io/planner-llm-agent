// Planner stores comment bodies up to a hard character limit, enforced on the
// JavaScript string length (UTF-16 code units).
export const MAX_COMMENT_LENGTH = 50_000;

// A comment up to this size is always posted as a single unchanged comment.
// Above it the comment is split into ordered parts that are themselves at
// most this size: the headroom below MAX_COMMENT_LENGTH keeps room for the
// part headers and a trailing watermark, and guarantees that a part passed
// back to addTaskComment is never split again.
export const COMMENT_SPLIT_THRESHOLD = 48_000;

// Upper bound on the number of parts of a single comment: beyond it the
// comment is truncated with a notice instead of flooding the task.
export const MAX_COMMENT_PARTS = 100;

// Header prefix of every part: "(part 1/3)\n\n". The header reserve covers
// the longest header (part MAX/MAX) so part lengths are independent of the
// final part count.
export const COMMENT_PART_HEADER_RESERVE_LENGTH =
  `(part ${MAX_COMMENT_PARTS}/${MAX_COMMENT_PARTS})\n\n`.length;

// Trailing watermark carried by the comments-mode summary (and failure
// comment): the id of the newest comment the run actually consumed, or
// "none" when the brief had no comment. Kept intact at the end of the last
// part when a comment is split.
export const PROCESSED_COMMENTS_MARKER_NONE = "none";
export const PROCESSED_COMMENTS_MARKER_PREFIX = "<!-- agent:processed-comments=";
export const PROCESSED_COMMENTS_MARKER_SUFFIX = " -->";
// Anchored at the very end of the text: any content after the marker means
// it is not a watermark (a user quoting a summary never disables pickup).
export const PROCESSED_COMMENTS_MARKER_PATTERN =
  /<!-- agent:processed-comments=([^\s>]+) -->$/;

// Whether an error is a Planner HTTP 400: a validation rejection that will
// not succeed on retry (as opposed to a transient network or server error).
export function isPlannerValidationError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { name?: unknown; status?: unknown };
  return candidate.name === "PlannerRequestError" && candidate.status === 400;
}

// The trailing processed-comments marker of a text, including any whitespace
// after it, so that splitting stays lossless and the marker remains the very
// end of the last part. Empty when the text carries no watermark.
function extractTrailingMarker(text: string): string {
  const trimmed = text.trimEnd();
  const match = PROCESSED_COMMENTS_MARKER_PATTERN.exec(trimmed);
  if (match === null) {
    return "";
  }
  return text.slice(match.index);
}

// Moves a cut point back by one when it falls between a high and a low
// surrogate, so a part never contains a lone surrogate.
function safeCutPoint(text: string, start: number, cut: number): number {
  let adjusted = cut;
  if (adjusted > start && adjusted < text.length) {
    const before = text.charCodeAt(adjusted - 1);
    const after = text.charCodeAt(adjusted);
    if (
      before >= 0xd800 &&
      before <= 0xdbff &&
      after >= 0xdc00 &&
      after <= 0xdfff
    ) {
      adjusted--;
    }
  }
  return Math.max(adjusted, Math.min(text.length, start + 1));
}

// Cut point for the next chunk ending at most at maxEnd, preferring a
// paragraph break, then a line break, then a hard cut.
function findChunkCut(text: string, start: number, maxEnd: number): number {
  if (maxEnd >= text.length) {
    return text.length;
  }
  const window = text.slice(start, maxEnd);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph >= 0) {
    return safeCutPoint(text, start, start + paragraph + 2);
  }
  const line = window.lastIndexOf("\n");
  if (line >= 0) {
    return safeCutPoint(text, start, start + line + 1);
  }
  return safeCutPoint(text, start, maxEnd);
}

function splitPayload(payload: string, capacity: number): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < payload.length) {
    const maxEnd = Math.min(payload.length, offset + capacity);
    const cut = findChunkCut(payload, offset, maxEnd);
    chunks.push(payload.slice(offset, cut));
    offset = cut;
  }
  return chunks;
}

// Splits a comment into ordered parts each at most maxLength characters.
// A comment at or below the split threshold is returned as the single
// unchanged element of the array (byte-identical, no header). Longer
// comments are split at paragraph or line boundaries (hard cut only when a
// single line is too long), never inside a surrogate pair, without losing a
// single character: the concatenation of the parts without their
// "(part i/N)\n\n" headers and without the trailing watermark equals the
// original text exactly, and the watermark (when any) stays at the very end
// of the last part, which is the only part carrying it. The result is
// deterministic (same input, same parts), which retries rely on to detect
// already-posted parts. When the comment would need more than
// MAX_COMMENT_PARTS parts it is truncated with a notice instead.
export function splitCommentIntoParts(
  text: string,
  maxLength: number = MAX_COMMENT_LENGTH,
): string[] {
  const threshold = Math.min(COMMENT_SPLIT_THRESHOLD, maxLength);
  if (text.length <= threshold) {
    return [text];
  }
  const partLimit = Math.min(maxLength, threshold);
  const suffix = extractTrailingMarker(text);
  const body = text.slice(0, text.length - suffix.length);
  const capacity = partLimit - COMMENT_PART_HEADER_RESERVE_LENGTH - suffix.length;
  if (capacity <= 0) {
    return [truncateCommentToLimit(text, maxLength)];
  }
  const chunks = splitPayload(body, capacity);
  if (chunks.length > MAX_COMMENT_PARTS) {
    return [truncateCommentToLimit(text, maxLength)];
  }
  const count = chunks.length;
  return chunks.map(
    (chunk, index) =>
      `(part ${index + 1}/${count})\n\n${chunk}${index === count - 1 ? suffix : ""}`,
  );
}

// Last-resort guard: truncates a comment to at most maxLength characters
// with a clear notice pointing to the full task documentation, keeping a
// trailing processed-comments watermark intact at the very end.
export function truncateCommentToLimit(
  text: string,
  maxLength: number = MAX_COMMENT_LENGTH,
): string {
  if (text.length <= maxLength) {
    return text;
  }
  const suffix = extractTrailingMarker(text);
  const body = text.slice(0, text.length - suffix.length);
  const notice =
    `\n\n[... truncated: the Planner comment limit of ${maxLength} characters ` +
    "was exceeded; the full content is kept in the task documentation file ...]\n\n";
  const budget = maxLength - notice.length - suffix.length;
  if (budget <= 0) {
    return suffix.length > 0
      ? suffix.slice(-maxLength)
      : text.slice(0, maxLength);
  }
  const cut = safeCutPoint(body, 0, Math.min(body.length, budget));
  return `${body.slice(0, cut)}${notice}${suffix}`;
}
