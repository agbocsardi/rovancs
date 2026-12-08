import type { CommentAnchor, CommentItem } from "./types.js";

export const ANCHOR_CONTEXT_MAX_CHARS = 160;

function normalizeLineEndings(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replace(/\r\n|\r/g, "\n");
}

function sliceStartSafe(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const lastCode = str.charCodeAt(end - 1);
  // Avoid cutting right after a high surrogate (0xD800..0xDBFF)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function sliceEndSafe(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const firstCode = str.charCodeAt(start);
  // Avoid cutting right before a low surrogate (0xDC00..0xDFFF)
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }
  return str.slice(start);
}

function trimContextBefore(
  lines: string[],
  maxChars = ANCHOR_CONTEXT_MAX_CHARS,
): string | undefined {
  const joined = lines.join("\n").trim();
  if (!joined) return undefined;
  if (joined.length <= maxChars) return joined;
  return sliceEndSafe(joined, maxChars);
}

function trimContextAfter(
  lines: string[],
  maxChars = ANCHOR_CONTEXT_MAX_CHARS,
): string | undefined {
  const joined = lines.join("\n").trim();
  if (!joined) return undefined;
  if (joined.length <= maxChars) return joined;
  return sliceStartSafe(joined, maxChars);
}

/**
 * Single source of truth for surrounding-line anchor context (`contextBefore` / `contextAfter`),
 * shared by both anchor builders (`buildSpanAnchor` / `buildLineAnchor`) and relocation matchers.
 */
export function computeLineContext(
  lines: string[],
  startLine: number,
  endLine: number,
): { contextBefore?: string; contextAfter?: string } {
  const beforeLines = lines.slice(Math.max(0, startLine - 3), Math.max(0, startLine - 1));
  const afterLines = lines.slice(endLine, Math.min(lines.length, endLine + 2));
  return {
    contextBefore: trimContextBefore(beforeLines),
    contextAfter: trimContextAfter(afterLines),
  };
}

function contextScore(
  expectedBefore: string | undefined,
  expectedAfter: string | undefined,
  candBefore: string | undefined,
  candAfter: string | undefined,
): number {
  let score = 0;
  if (expectedBefore && candBefore) {
    if (candBefore === expectedBefore) {
      score += 2;
    } else {
      const strip = expectedBefore.replace(/^…/, "");
      const expLastLine = strip.split("\n").pop()?.trim() ?? "";
      const candLastLine = candBefore.split("\n").pop()?.trim() ?? "";
      if (
        (strip.length >= 4 && (candBefore.endsWith(strip) || strip.endsWith(candBefore))) ||
        (expLastLine.length >= 2 && expLastLine === candLastLine)
      ) {
        score += 1;
      }
    }
  }
  if (expectedAfter && candAfter) {
    if (candAfter === expectedAfter) {
      score += 2;
    } else {
      const strip = expectedAfter.replace(/…$/, "");
      const expFirstLine = strip.split("\n")[0]?.trim() ?? "";
      const candFirstLine = candAfter.split("\n")[0]?.trim() ?? "";
      if (
        (strip.length >= 4 && (candAfter.startsWith(strip) || strip.startsWith(candAfter))) ||
        (expFirstLine.length >= 2 && expFirstLine === candFirstLine)
      ) {
        score += 1;
      }
    }
  }
  return score;
}

function computeLineStartsLocal(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineLocal(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

/**
 * Relocates a whole-line review anchor inside `text`, matching full line equality
 * (so a line quote like `"alpha"` never matches inside `"alphaZ"`).
 * Prefers candidates whose surrounding `contextBefore`/`contextAfter` match the saved anchor,
 * breaking ties by nearest line distance to `anchor.startLine`.
 */
export function relocateLineAnchorInText(
  text: string,
  anchor: CommentAnchor,
): { startLine: number; endLine: number } | null {
  if (!anchor.quote) {
    return {
      startLine: Math.max(1, anchor.startLine),
      endLine: Math.max(Math.max(1, anchor.startLine), anchor.endLine),
    };
  }
  const lines = normalizeLineEndings(text).split("\n");
  const quoteLines = normalizeLineEndings(anchor.quote).split("\n");
  const count = quoteLines.length;
  if (count === 0 || count > lines.length) {
    return null;
  }

  const matchesAt = (idx: number): boolean => {
    for (let i = 0; i < count; i++) {
      if (lines[idx + i] !== quoteLines[i]) return false;
    }
    return true;
  };

  const hasSavedContext = Boolean(anchor.contextBefore || anchor.contextAfter);
  const preferredIdx = Math.max(0, Math.min(anchor.startLine - 1, lines.length - count));

  // Fast path: exact line match when no context disambiguation is needed
  if (!hasSavedContext && matchesAt(preferredIdx)) {
    return { startLine: preferredIdx + 1, endLine: preferredIdx + count };
  }

  let bestIdx = -1;
  let bestScore = -1;
  let bestDist = Infinity;
  for (let idx = 0; idx <= lines.length - count; idx++) {
    if (!matchesAt(idx)) continue;
    const candCtx = hasSavedContext
      ? computeLineContext(lines, idx + 1, idx + count)
      : {};
    const score = hasSavedContext
      ? contextScore(
          anchor.contextBefore,
          anchor.contextAfter,
          candCtx.contextBefore,
          candCtx.contextAfter,
        )
      : 0;
    const dist = Math.abs(idx - (anchor.startLine - 1));
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      bestScore = score;
      bestDist = dist;
      bestIdx = idx;
    }
  }

  if (bestIdx < 0) return null;
  return { startLine: bestIdx + 1, endLine: bestIdx + count };
}

/**
 * Finds the best match for `quote` in `text`, preferring occurrences whose
 * surrounding line context (`contextBefore`/`contextAfter`, matching `buildSpanAnchor`)
 * matches the saved anchor, breaking ties by nearest offset.
 */
export function findBestQuoteSpan(
  text: string,
  quote: string,
  preferredFrom: number,
  expectedContextBefore?: string,
  expectedContextAfter?: string,
): { from: number; to: number } | null {
  if (!quote) return null;
  const hasSavedContext = Boolean(expectedContextBefore || expectedContextAfter);
  const lineStarts = hasSavedContext ? computeLineStartsLocal(text) : null;
  const lines = hasSavedContext ? text.split("\n") : null;
  let bestIndex = -1;
  let bestScore = -1;
  let bestDistance = Infinity;
  let searchFrom = 0;
  while (searchFrom <= text.length) {
    const idx = text.indexOf(quote, searchFrom);
    if (idx === -1) break;
    let score = 0;
    if (hasSavedContext && lineStarts && lines) {
      const candStartLine = offsetToLineLocal(lineStarts, idx);
      const candEndOffset = quote.length > 0 ? idx + quote.length - 1 : idx;
      const candEndLine = Math.max(
        candStartLine,
        offsetToLineLocal(lineStarts, candEndOffset),
      );
      const candCtx = computeLineContext(lines, candStartLine, candEndLine);
      score = contextScore(
        expectedContextBefore,
        expectedContextAfter,
        candCtx.contextBefore,
        candCtx.contextAfter,
      );
    }
    const distance = Math.abs(idx - preferredFrom);
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
      bestDistance = distance;
      bestIndex = idx;
    }
    searchFrom = idx + 1;
  }
  if (bestIndex === -1) return null;
  return { from: bestIndex, to: bestIndex + quote.length };
}

/**
 * Returns true if a line-anchored comment is tied to the `working` tree endpoint.
 */
export function isWorkingTreeLineComment(comment: CommentItem): boolean {
  if (comment.anchor.kind !== "line") return false;
  return (
    (comment.anchor.side !== "deletions" && comment.anchor.toRev === "working") ||
    (comment.anchor.side === "deletions" && comment.anchor.fromRev === "working")
  );
}

/**
 * Re-anchors a working-tree line comment against `text` if its lines shifted,
 * preserving the original anchor unchanged when no whole-line match exists.
 */
export function reanchorWorkingLineComment(
  comment: CommentItem,
  text: string,
): CommentItem {
  if (!isWorkingTreeLineComment(comment)) return comment;
  const relocated = relocateLineAnchorInText(text, comment.anchor);
  if (!relocated) return comment;
  if (
    relocated.startLine === comment.anchor.startLine &&
    relocated.endLine === comment.anchor.endLine
  ) {
    return comment;
  }
  const lines = normalizeLineEndings(text).split("\n");
  const minLine = relocated.startLine;
  const maxLine = relocated.endLine;
  const quote = lines.slice(minLine - 1, maxLine).join("\n");
  const { contextBefore, contextAfter } = computeLineContext(lines, minLine, maxLine);
  return {
    ...comment,
    anchor: {
      ...comment.anchor,
      startLine: minLine,
      endLine: maxLine,
      quote,
      contextBefore,
      contextAfter,
    },
  };
}

/**
 * Re-anchors a span comment against `text` using exact quote + surrounding-line context
 * disambiguation (matching `buildSpanAnchor`), preserving the original anchor unchanged
 * when the quote is no longer present.
 */
export function reanchorSpanComment(
  comment: CommentItem,
  text: string,
): CommentItem {
  if (comment.anchor.kind !== "span") return comment;
  if (comment.anchor.from == null || comment.anchor.to == null) return comment;
  const normalizedText = normalizeLineEndings(text);
  const normalizedQuote = comment.anchor.quote
    ? normalizeLineEndings(comment.anchor.quote)
    : "";

  let targetFrom = Math.max(0, Math.min(comment.anchor.from, normalizedText.length));
  let targetTo = Math.max(targetFrom, Math.min(comment.anchor.to, normalizedText.length));

  if (normalizedQuote) {
    const best = findBestQuoteSpan(
      normalizedText,
      normalizedQuote,
      targetFrom,
      comment.anchor.contextBefore,
      comment.anchor.contextAfter,
    );
    if (!best) {
      // Preserve original quote/context rather than overwriting with unrelated text
      return comment;
    }
    targetFrom = best.from;
    targetTo = best.to;
  }

  const lineStarts = computeLineStartsLocal(normalizedText);
  const startLine = offsetToLineLocal(lineStarts, targetFrom);
  const endOffset = targetTo > targetFrom ? targetTo - 1 : targetFrom;
  const endLine = Math.max(startLine, offsetToLineLocal(lineStarts, endOffset));
  const lines = normalizedText.split("\n");
  const quote =
    targetTo > targetFrom
      ? normalizedText.slice(targetFrom, targetTo)
      : comment.anchor.quote;
  const { contextBefore, contextAfter } = computeLineContext(lines, startLine, endLine);

  if (
    comment.anchor.from === targetFrom &&
    comment.anchor.to === targetTo &&
    comment.anchor.startLine === startLine &&
    comment.anchor.endLine === endLine &&
    comment.anchor.quote === quote &&
    comment.anchor.contextBefore === contextBefore &&
    comment.anchor.contextAfter === contextAfter
  ) {
    return comment;
  }

  return {
    ...comment,
    anchor: {
      ...comment.anchor,
      from: targetFrom,
      to: targetTo,
      startLine,
      endLine,
      quote,
      contextBefore,
      contextAfter,
    },
  };
}
