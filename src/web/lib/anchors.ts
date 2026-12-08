import type { CommentAnchor, CommentItem } from "../../shared/types.js";
import {
  computeLineContext,
  findBestQuoteSpan,
  reanchorSpanComment,
  reanchorWorkingLineComment,
  relocateLineAnchorInText,
} from "../../shared/lineAnchor.js";

export { relocateLineAnchorInText };

function splitLines(text: string): string[] {
  if (text.length === 0) return [""];
  return text.split(/\r\n|\n|\r/);
}

/**
 * Compute 1-based line number (and line start offsets) for a 0-based char offset.
 */
export function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* \r */) {
      if (text.charCodeAt(i + 1) === 10 /* \n */) {
        i++;
      }
      starts.push(i + 1);
    } else if (ch === 10 /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

export function clampSpan(text: string, from: number, to: number): { from: number; to: number } {
  const max = text.length;
  const clampedFrom = Math.max(0, Math.min(from, max));
  const clampedTo = Math.max(clampedFrom, Math.min(to, max));
  return { from: clampedFrom, to: clampedTo };
}

export function sliceStartSafe(str: string, maxChars: number): string {
  if (maxChars <= 0 || str.length === 0) return "";
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const lastCode = str.charCodeAt(end - 1);
  // Avoid cutting right after a high surrogate (0xD800..0xDBFF)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

export function sliceEndSafe(str: string, maxChars: number): string {
  if (maxChars <= 0 || str.length === 0) return "";
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const firstCode = str.charCodeAt(start);
  // Avoid cutting right before a low surrogate (0xDC00..0xDFFF)
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }
  return str.slice(start);
}

export function buildSpanAnchor(
  text: string,
  rawFrom: number,
  rawTo: number,
  fallbackQuote?: string,
): CommentAnchor {
  const { from, to } = clampSpan(text, rawFrom, rawTo);
  const lineStarts = computeLineStarts(text);
  const startLine = offsetToLine(lineStarts, from);
  const endOffsetForLine = to > from ? to - 1 : to;
  const endLine = Math.max(startLine, offsetToLine(lineStarts, endOffsetForLine));

  const lines = splitLines(text);
  const rawQuote = text.slice(from, to);
  const quote =
    rawQuote.length > 0
      ? rawQuote
      : fallbackQuote && fallbackQuote.length > 0
        ? fallbackQuote
        : lines[Math.min(lines.length - 1, Math.max(0, startLine - 1))] ?? "";

  const { contextBefore, contextAfter } = computeLineContext(lines, startLine, endLine);

  return {
    kind: "span",
    from,
    to,
    startLine,
    endLine,
    quote,
    contextBefore,
    contextAfter,
  };
}

export function buildLineAnchor(
  text: string,
  rawStartLine: number,
  rawEndLine: number,
  extra?: {
    side?: "additions" | "deletions";
    fromRev?: string;
    toRev?: string;
  },
): CommentAnchor {
  const lines = splitLines(text);
  const totalLines = lines.length;
  const minLine = Math.max(1, Math.min(rawStartLine, rawEndLine, totalLines));
  const maxLine = Math.max(minLine, Math.min(Math.max(rawStartLine, rawEndLine), totalLines));

  const quote = lines.slice(minLine - 1, maxLine).join("\n");
  const { contextBefore, contextAfter } = computeLineContext(lines, minLine, maxLine);

  return {
    kind: "line",
    startLine: minLine,
    endLine: maxLine,
    quote,
    contextBefore,
    contextAfter,
    side: extra?.side,
    fromRev: extra?.fromRev,
    toRev: extra?.toRev,
  };
}

export function resolveFinalCommentAnchors(
  comments: CommentItem[],
  getLatestContent: (filePath: string) => string | undefined,
): CommentItem[] {
  return comments.map((comment) => {
    const content = getLatestContent(comment.filePath);
    if (content == null) return comment;
    if (comment.anchor.kind === "line") {
      return reanchorWorkingLineComment(comment, content);
    }
    if (comment.anchor.kind === "span") {
      return reanchorSpanComment(comment, content);
    }
    return comment;
  });
}

export function findNearestQuoteSpan(
  text: string,
  quote: string,
  preferredFrom: number,
  contextBefore?: string,
  contextAfter?: string,
): { from: number; to: number } | null {
  return findBestQuoteSpan(text, quote, preferredFrom, contextBefore, contextAfter);
}

export function relocateSpanInText(
  text: string,
  anchor: CommentAnchor,
): { from: number; to: number } {
  const preferredFrom = anchor.from ?? 0;
  if (anchor.quote) {
    const found = findBestQuoteSpan(
      text,
      anchor.quote,
      preferredFrom,
      anchor.contextBefore,
      anchor.contextAfter,
    );
    if (found) return found;
  }
  return clampSpan(text, preferredFrom, anchor.to ?? preferredFrom);
}

export function detectLineEnding(text: string): "\r\n" | "\n" {
  let crlfCount = 0;
  let bareLfCount = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* \r */ && text.charCodeAt(i + 1) === 10 /* \n */) {
      crlfCount++;
      i++;
    } else if (ch === 10 /* \n */) {
      bareLfCount++;
    }
  }
  return crlfCount > 0 && crlfCount >= bareLfCount ? "\r\n" : "\n";
}

export function normalizeLineEndings(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replace(/\r\n|\r/g, "\n");
}

export function applyLineEnding(text: string, eol: "\r\n" | "\n"): string {
  if (eol === "\n") return text;
  return text.replace(/\n/g, "\r\n");
}

export function formatLineRange(anchor: CommentAnchor): string {
  return anchor.startLine === anchor.endLine
    ? `L${anchor.startLine}`
    : `L${anchor.startLine}–L${anchor.endLine}`;
}
