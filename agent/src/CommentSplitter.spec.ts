import {
  COMMENT_SPLIT_THRESHOLD,
  MAX_COMMENT_LENGTH,
  PROCESSED_COMMENTS_MARKER_NONE,
  isPlannerValidationError,
  splitCommentIntoParts,
  truncateCommentToLimit,
} from "./CommentSplitter";

const PART_HEADER = /^\(part (\d+)\/(\d+)\)\n\n/;
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// Strips the "(part i/N)\n\n" header of every part and joins them back.
function stripHeadersAndJoin(parts: string[]): string {
  return parts.map((part) => part.replace(PART_HEADER, "")).join("");
}

function buildLongSummary(totalChars: number): string {
  const lines: string[] = [];
  let length = 0;
  let index = 0;
  while (length < totalChars) {
    const paragraph = `Paragraph ${index}: ${"lorem ipsum dolor sit amet ".repeat(4)}\n\n`;
    lines.push(paragraph);
    length += paragraph.length;
    index++;
  }
  return lines.join("").slice(0, totalChars);
}

describe("CommentSplitter", () => {
  describe("splitCommentIntoParts", () => {
    it("returns a short comment as the single unchanged element", () => {
      const text = "All done";
      expect(splitCommentIntoParts(text)).toEqual([text]);
      const twentyKb = "x".repeat(20_000);
      expect(splitCommentIntoParts(twentyKb)).toEqual([twentyKb]);
    });

    it("keeps a comment exactly at the split threshold unchanged", () => {
      const atThreshold = "a".repeat(COMMENT_SPLIT_THRESHOLD);
      const single = splitCommentIntoParts(atThreshold);
      expect(single).toHaveLength(1);
      expect(single[0]).toBe(atThreshold);
    });

    it("splits a comment just above the split threshold into two parts", () => {
      const text = "a".repeat(COMMENT_SPLIT_THRESHOLD + 1);
      const parts = splitCommentIntoParts(text);
      expect(parts).toHaveLength(2);
      expect(parts[0]).toMatch(/^\(part 1\/2\)\n\n/);
      expect(parts[1]).toMatch(/^\(part 2\/2\)\n\n/);
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
        expect(part.length).toBeLessThanOrEqual(COMMENT_SPLIT_THRESHOLD);
      }
      expect(stripHeadersAndJoin(parts)).toBe(text);
    });

    it("splits a long summary into ordered lossless parts below the Planner limit", () => {
      const text = buildLongSummary(120_000);
      const parts = splitCommentIntoParts(text);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.length).toBeLessThanOrEqual(100);
      parts.forEach((part, index) => {
        const match = PART_HEADER.exec(part);
        expect(match).not.toBeNull();
        expect(Number(match![1])).toBe(index + 1);
        expect(Number(match![2])).toBe(parts.length);
        expect(part.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
        expect(part.length).toBeLessThanOrEqual(COMMENT_SPLIT_THRESHOLD);
      });
      expect(stripHeadersAndJoin(parts)).toBe(text);
    });

    it("prefers paragraph boundaries, then line boundaries, and is deterministic", () => {
      const paragraphs = Array.from(
        { length: 280 },
        (_, index) => `Paragraph ${index}: ${"word ".repeat(60)}\n\n`,
      ).join("");
      expect(paragraphs.length).toBeGreaterThan(COMMENT_SPLIT_THRESHOLD);
      const parts = splitCommentIntoParts(paragraphs);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts.slice(0, -1)) {
        expect(part.endsWith("\n\n")).toBe(true);
      }
      expect(splitCommentIntoParts(paragraphs)).toEqual(parts);

      // A single long paragraph with lines splits at a line boundary.
      const lines = Array.from(
        { length: 3000 },
        (_, index) => `line ${index} ${"x".repeat(30)}`,
      ).join("\n");
      expect(lines).not.toContain("\n\n");
      expect(lines.length).toBeGreaterThan(COMMENT_SPLIT_THRESHOLD);
      const lineParts = splitCommentIntoParts(lines);
      expect(lineParts.length).toBeGreaterThan(1);
      for (const part of lineParts.slice(0, -1)) {
        expect(part.endsWith("\n")).toBe(true);
      }
      expect(stripHeadersAndJoin(lineParts)).toBe(lines);
    });

    it("never splits a surrogate pair (emoji safety)", () => {
      const emoji = "😀".repeat(20);
      // With a small maxLength the capacity is odd: a raw hard cut would land
      // between the two code units of a surrogate pair.
      const parts = splitCommentIntoParts(emoji, 25);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(25);
        const body = part.replace(PART_HEADER, "");
        expect(LONE_SURROGATE.test(body)).toBe(false);
      }
      expect(stripHeadersAndJoin(parts)).toBe(emoji);

      // Default limit with a long emoji-only text (no boundaries at all).
      const longEmoji = "😀".repeat(30_000);
      expect(longEmoji.length).toBeGreaterThan(COMMENT_SPLIT_THRESHOLD);
      const longParts = splitCommentIntoParts(longEmoji);
      for (const part of longParts) {
        expect(part.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
        expect(LONE_SURROGATE.test(part.replace(PART_HEADER, ""))).toBe(false);
      }
      expect(stripHeadersAndJoin(longParts)).toBe(longEmoji);
    });

    it("keeps the processed-comments watermark intact at the end of the last part only", () => {
      const body = buildLongSummary(60_000).trimEnd();
      const marker = `<!-- agent:processed-comments=${PROCESSED_COMMENTS_MARKER_NONE} -->`;
      const text = `${body}\n\n${marker}`;
      const parts = splitCommentIntoParts(text);
      expect(parts.length).toBeGreaterThan(1);
      for (let index = 0; index < parts.length - 1; index++) {
        expect(parts[index]).not.toContain("agent:processed-comments=");
      }
      const last = parts[parts.length - 1];
      expect(last.endsWith(marker)).toBe(true);
      expect(last.split("agent:processed-comments=").length).toBe(2);
      expect(stripHeadersAndJoin(parts)).toBe(text);
    });

    it("falls back to truncation when more than 100 parts would be needed", () => {
      const huge = "a".repeat(5_000_000);
      const parts = splitCommentIntoParts(huge);
      expect(parts).toHaveLength(1);
      expect(parts[0].length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
      expect(parts[0]).toContain("truncated");
      expect(parts[0]).toContain("task documentation file");
    });
  });

  describe("truncateCommentToLimit", () => {
    it("returns a short comment unchanged", () => {
      expect(truncateCommentToLimit("short", 100)).toBe("short");
    });

    it("truncates with a notice pointing to the task documentation", () => {
      const text = "a".repeat(500);
      const truncated = truncateCommentToLimit(text, 300);
      expect(truncated.length).toBeLessThanOrEqual(300);
      expect(truncated).toContain("the Planner comment limit of 300 characters");
      expect(truncated).toContain("the full content is kept in the task documentation file");
      expect(truncated.startsWith("aaa")).toBe(true);
    });

    it("preserves the trailing watermark marker last", () => {
      const marker = "<!-- agent:processed-comments=c-42 -->";
      const text = `${"a".repeat(500)}\n\n${marker}`;
      const truncated = truncateCommentToLimit(text, 300);
      expect(truncated.length).toBeLessThanOrEqual(300);
      expect(truncated.endsWith(marker)).toBe(true);
      expect(truncated).toContain("truncated");
    });
  });

  describe("isPlannerValidationError", () => {
    it("matches a PlannerRequestError with status 400 only", () => {
      const validation = Object.assign(new Error("bad request"), {
        name: "PlannerRequestError",
        status: 400,
      });
      const server = Object.assign(new Error("boom"), {
        name: "PlannerRequestError",
        status: 500,
      });
      expect(isPlannerValidationError(validation)).toBe(true);
      expect(isPlannerValidationError(server)).toBe(false);
      expect(isPlannerValidationError(new Error("bad request"))).toBe(false);
      expect(isPlannerValidationError(null)).toBe(false);
    });
  });
});
