import { structuredPatch } from "diff";
import { z } from "zod";
import type {
  CommentRepliesMap,
  CommentReplyInput,
  CommentReplyLocation,
  CommentReplyMatch,
  PriorCommentItem,
  PriorCommentSite,
  PriorSessionContext,
  StructuredCommentReply,
} from "../shared/types.js";
import {
  resolveLexicalRelPath,
  type HistoryProvider,
} from "./history.js";

const MAX_PATTERN_LENGTH = 500;
const MAX_LOCATIONS_INPUT = 200;
const MAX_SITES_PER_COMMENT = 200;
const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024;
const CLUSTER_GAP_LINES = 3;
const SNAP_LINE_RADIUS = 5;
const QUOTE_SNAP_MIN_LEN = 4;
const ORIGINAL_LINE_TOLERANCE = 2;
const ORIGINAL_QUOTE_LINE_TOLERANCE = 20;
const MAX_QUOTE_SNIPPET_LEN = 200;

function isValidRegexPattern(pattern: string, caseSensitive: boolean): boolean {
  try {
    void new RegExp(pattern, caseSensitive ? "" : "i");
    return true;
  } catch {
    return false;
  }
}

export const CommentReplyMatchSchema = z
  .object({
    removed: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
    added: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    files: z.array(z.string().min(1)).max(100).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.removed && !val.added) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "match must specify at least one of 'removed' or 'added'",
      });
    }
    if (val.regex) {
      const cs = Boolean(val.caseSensitive);
      if (val.removed && !isValidRegexPattern(val.removed, cs)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["removed"],
          message: `Invalid regular expression in match.removed: ${val.removed}`,
        });
      }
      if (val.added && !isValidRegexPattern(val.added, cs)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["added"],
          message: `Invalid regular expression in match.added: ${val.added}`,
        });
      }
    }
  });

export const CommentReplyLocationSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  quote: z.string().max(1000).optional(),
  side: z.enum(["additions", "deletions"]).optional(),
});

export const StructuredCommentReplySchema = z.object({
  reply: z.string().min(1),
  match: CommentReplyMatchSchema.optional(),
  locations: z.array(CommentReplyLocationSchema).max(MAX_LOCATIONS_INPUT).optional(),
});

export const CommentReplyInputSchema = z.union([
  z.string(),
  StructuredCommentReplySchema,
]);

export const CommentRepliesSchema = z.record(z.string(), CommentReplyInputSchema);

export function getCommentReplyEntry(
  commentReplies: CommentRepliesMap | undefined,
  refId: string,
  id: string,
): CommentReplyInput | undefined {
  if (!commentReplies) return undefined;
  if (Object.prototype.hasOwnProperty.call(commentReplies, refId)) {
    const entry = commentReplies[refId];
    if (getCommentReplyText(entry)) return entry;
  }
  if (Object.prototype.hasOwnProperty.call(commentReplies, id)) {
    const entry = commentReplies[id];
    if (getCommentReplyText(entry)) return entry;
  }
  return undefined;
}

export function getCommentReplyText(input: CommentReplyInput | undefined): string {
  if (typeof input === "string") return input.trim();
  if (input && typeof input === "object" && typeof input.reply === "string") {
    return input.reply.trim();
  }
  return "";
}

function tryNormalizeRelPath(raw: string): string | null {
  try {
    return resolveLexicalRelPath(raw);
  } catch {
    return null;
  }
}

function sanitizeMatch(match: CommentReplyMatch | undefined): CommentReplyMatch | undefined {
  if (!match) return undefined;
  const removed = match.removed || undefined;
  const added = match.added || undefined;
  if (!removed && !added) return undefined;
  const regex = Boolean(match.regex);
  const caseSensitive = Boolean(match.caseSensitive);
  if (regex) {
    if (removed && !isValidRegexPattern(removed, caseSensitive)) return undefined;
    if (added && !isValidRegexPattern(added, caseSensitive)) return undefined;
  }
  const files = match.files
    ? Array.from(
        new Set(
          match.files
            .map((f) => tryNormalizeRelPath(f))
            .filter((f): f is string => f !== null),
        ),
      )
    : undefined;
  return {
    ...(removed ? { removed } : {}),
    ...(added ? { added } : {}),
    ...(regex ? { regex: true } : {}),
    ...(caseSensitive ? { caseSensitive: true } : {}),
    ...(files && files.length > 0 ? { files } : {}),
  };
}

function sanitizeLocations(
  locations: CommentReplyLocation[] | undefined,
): CommentReplyLocation[] | undefined {
  if (!locations || locations.length === 0) return undefined;
  const cleaned: CommentReplyLocation[] = [];
  for (const loc of locations.slice(0, MAX_LOCATIONS_INPUT)) {
    const file = tryNormalizeRelPath(loc.file);
    if (!file) continue;
    const line = Math.max(1, Math.floor(loc.line));
    const endLine =
      loc.endLine !== undefined ? Math.max(line, Math.floor(loc.endLine)) : undefined;
    const quote = loc.quote?.trim() ? loc.quote.trim() : undefined;
    cleaned.push({
      file,
      line,
      ...(endLine !== undefined && endLine !== line ? { endLine } : {}),
      ...(quote ? { quote } : {}),
      ...(loc.side ? { side: loc.side } : {}),
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function sanitizeCommentReplies(
  replies: CommentRepliesMap | undefined,
): CommentRepliesMap | undefined {
  if (!replies) return undefined;
  const cleaned: CommentRepliesMap = {};
  for (const [k, v] of Object.entries(replies)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === "string") {
      const text = v.trim();
      if (text) cleaned[key] = text;
    } else if (v && typeof v === "object") {
      const text = typeof v.reply === "string" ? v.reply.trim() : "";
      if (!text) continue;
      const match = sanitizeMatch(v.match);
      const locations = sanitizeLocations(v.locations);
      if (match || locations) {
        const entry: StructuredCommentReply = {
          reply: text,
          ...(match ? { match } : {}),
          ...(locations ? { locations } : {}),
        };
        cleaned[key] = entry;
      } else {
        cleaned[key] = text;
      }
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function hasStructuredSiteSpecs(
  commentReplies: CommentRepliesMap | undefined,
): boolean {
  if (!commentReplies) return false;
  for (const entry of Object.values(commentReplies)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      (entry.match !== undefined ||
        (Array.isArray(entry.locations) && entry.locations.length > 0))
    ) {
      return true;
    }
  }
  return false;
}

interface IndexedLine {
  lineNum: number;
  text: string;
}

interface DiffChangeBlock {
  filePath: string;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  removed: IndexedLine[];
  added: IndexedLine[];
}

interface CandidateSite {
  filePath: string;
  startLine: number;
  endLine: number;
  quote?: string;
  side?: "additions" | "deletions";
  /** Original-file line span from the diff hunk (used for accurate dedup against the prior anchor). */
  oldStartLine?: number;
  oldEndLine?: number;
  /** Matched removed/added line text for quote-based dedup against the prior anchor. */
  hunkTexts?: string[];
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function clipSnippet(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_QUOTE_SNIPPET_LEN
    ? trimmed.slice(0, MAX_QUOTE_SNIPPET_LEN)
    : trimmed;
}

function computeFileDiffBlocks(
  filePath: string,
  oldText: string,
  newText: string,
): DiffChangeBlock[] {
  const patch = structuredPatch(
    filePath,
    filePath,
    normalizeNewlines(oldText),
    normalizeNewlines(newText),
    "",
    "",
    { context: 0 },
  );

  const blocks: DiffChangeBlock[] = [];
  for (const hunk of patch.hunks) {
    const removed: IndexedLine[] = [];
    const added: IndexedLine[] = [];
    let curOld = hunk.oldStart;
    let curNew = hunk.newStart;

    for (const rawLine of hunk.lines) {
      if (rawLine.startsWith("\\")) continue;
      if (rawLine.startsWith("-")) {
        removed.push({ lineNum: curOld, text: rawLine.slice(1) });
        curOld += 1;
      } else if (rawLine.startsWith("+")) {
        added.push({ lineNum: curNew, text: rawLine.slice(1) });
        curNew += 1;
      } else {
        curOld += 1;
        curNew += 1;
      }
    }

    if (removed.length === 0 && added.length === 0) continue;

    const oldStart = removed.length > 0 ? removed[0]!.lineNum : Math.max(1, hunk.oldStart);
    const oldEnd =
      removed.length > 0 ? removed[removed.length - 1]!.lineNum : oldStart;
    const newStart = added.length > 0 ? added[0]!.lineNum : Math.max(1, hunk.newStart);
    const newEnd = added.length > 0 ? added[added.length - 1]!.lineNum : newStart;

    blocks.push({
      filePath,
      oldStart,
      oldEnd,
      newStart,
      newEnd,
      removed,
      added,
    });
  }

  return blocks;
}

function buildLineMatchCounter(
  pattern: string,
  regex: boolean,
  caseSensitive: boolean,
): ((line: string) => number) | null {
  if (regex) {
    try {
      const flags = caseSensitive ? "g" : "gi";
      const re = new RegExp(pattern, flags);
      return (line: string) => {
        re.lastIndex = 0;
        let count = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          count += 1;
          if (m[0].length === 0) {
            re.lastIndex += 1;
          }
          if (count > 1000) break;
        }
        return count;
      };
    } catch {
      return null;
    }
  }
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  return (line: string) => {
    const haystack = caseSensitive ? line : line.toLowerCase();
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needle.length;
    }
    return count;
  };
}

function fileMatchesFilter(filePath: string, files: string[] | undefined): boolean {
  if (!files || files.length === 0) return true;
  return files.some((f) => filePath === f || filePath.startsWith(`${f}/`));
}

interface MatchedRow {
  targetLine: number;
  side: "additions" | "deletions";
  quote?: string;
  oldLine?: number;
  hunkTexts: string[];
}

function clusterMatchedRows(filePath: string, rows: MatchedRow[]): CandidateSite[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort((a, b) => a.targetLine - b.targetLine);
  const sites: CandidateSite[] = [];

  let group = [sorted[0]!];
  const flush = () => {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const oldLines = group
      .map((r) => r.oldLine)
      .filter((n): n is number => n !== undefined);
    const allTexts: string[] = [];
    for (const r of group) {
      for (const t of r.hunkTexts) {
        if (t) allTexts.push(t);
      }
    }
    sites.push({
      filePath,
      startLine: first.targetLine,
      endLine: last.targetLine,
      quote: first.quote,
      side: first.side,
      ...(oldLines.length > 0
        ? {
            oldStartLine: Math.min(...oldLines),
            oldEndLine: Math.max(...oldLines),
          }
        : {}),
      hunkTexts: allTexts,
    });
  };

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const prev = group[group.length - 1]!;
    if (next.targetLine - prev.targetLine <= CLUSTER_GAP_LINES && next.side === prev.side) {
      group.push(next);
    } else {
      flush();
      group = [next];
    }
  }
  flush();
  return sites;
}

function expandMatchSites(
  match: CommentReplyMatch,
  blocksByFile: ReadonlyMap<string, DiffChangeBlock[]>,
): CandidateSite[] {
  const regex = Boolean(match.regex);
  const caseSensitive = Boolean(match.caseSensitive);
  const countRemoved = match.removed
    ? buildLineMatchCounter(match.removed, regex, caseSensitive)
    : null;
  const countAdded = match.added
    ? buildLineMatchCounter(match.added, regex, caseSensitive)
    : null;

  if (match.removed && !countRemoved) return [];
  if (match.added && !countAdded) return [];
  if (!countRemoved && !countAdded) return [];

  const sites: CandidateSite[] = [];

  for (const [filePath, blocks] of blocksByFile) {
    if (!fileMatchesFilter(filePath, match.files)) continue;

    const matchedRows: MatchedRow[] = [];

    for (const block of blocks) {
      // Check net removal / addition across the block so untouched occurrences
      // on a line edited for an unrelated typo don't create false positives.
      const totalRemovedInOld = countRemoved
        ? block.removed.reduce((sum, l) => sum + countRemoved(l.text), 0)
        : 0;
      const totalRemovedInNew = countRemoved
        ? block.added.reduce((sum, l) => sum + countRemoved(l.text), 0)
        : 0;
      const netRemoved = countRemoved ? totalRemovedInOld > totalRemovedInNew : false;

      const totalAddedInOld = countAdded
        ? block.removed.reduce((sum, l) => sum + countAdded(l.text), 0)
        : 0;
      const totalAddedInNew = countAdded
        ? block.added.reduce((sum, l) => sum + countAdded(l.text), 0)
        : 0;
      const netAdded = countAdded ? totalAddedInNew > totalAddedInOld : false;

      if (countRemoved && countAdded) {
        if (!netRemoved || !netAdded) continue;
        const removedTexts = block.removed
          .filter((l) => countRemoved(l.text) > 0)
          .map((l) => l.text);
        const matchedAdded = block.added
          .map((line, idx) => ({ line, idx }))
          .filter(({ line }) => countAdded(line.text) > 0);
        for (const { line, idx } of matchedAdded) {
          const pairedOld =
            block.removed[Math.min(idx, block.removed.length - 1)]?.lineNum ??
            block.oldStart;
          matchedRows.push({
            targetLine: line.lineNum,
            side: "additions",
            quote: clipSnippet(line.text),
            oldLine: pairedOld,
            hunkTexts: [line.text, ...removedTexts],
          });
        }
      } else if (countRemoved) {
        if (!netRemoved) continue;
        const matchedRemoved = block.removed
          .map((line, idx) => ({ line, idx }))
          .filter(({ line, idx }) => {
            const oldCount = countRemoved(line.text);
            if (oldCount === 0) return false;
            // When 1:1 paired in a multi-line block, skip lines where the pattern stayed unchanged
            if (block.removed.length === block.added.length) {
              const paired = block.added[idx];
              if (paired && countRemoved(paired.text) >= oldCount) return false;
            }
            return true;
          });
        const effectiveRemoved =
          matchedRemoved.length > 0
            ? matchedRemoved
            : block.removed
                .map((line, idx) => ({ line, idx }))
                .filter(({ line }) => countRemoved(line.text) > 0);

        for (const { line, idx } of effectiveRemoved) {
          if (idx < block.added.length) {
            const pairedAdded = block.added[idx]!;
            matchedRows.push({
              targetLine: pairedAdded.lineNum,
              side: "additions",
              quote: clipSnippet(pairedAdded.text),
              oldLine: line.lineNum,
              hunkTexts: [line.text, pairedAdded.text],
            });
          } else {
            matchedRows.push({
              targetLine: line.lineNum,
              side: "deletions",
              quote: clipSnippet(line.text),
              oldLine: line.lineNum,
              hunkTexts: [line.text],
            });
          }
        }
      } else if (countAdded) {
        if (!netAdded) continue;
        const matchedAdded = block.added
          .map((line, idx) => ({ line, idx }))
          .filter(({ line, idx }) => {
            const newCount = countAdded(line.text);
            if (newCount === 0) return false;
            if (block.removed.length === block.added.length) {
              const paired = block.removed[idx];
              if (paired && countAdded(paired.text) >= newCount) return false;
            }
            return true;
          });
        const effectiveAdded =
          matchedAdded.length > 0
            ? matchedAdded
            : block.added
                .map((line, idx) => ({ line, idx }))
                .filter(({ line }) => countAdded(line.text) > 0);

        for (const { line, idx } of effectiveAdded) {
          const pairedOld =
            block.removed.length > 0
              ? block.removed[Math.min(idx, block.removed.length - 1)]?.lineNum
              : undefined;
          matchedRows.push({
            targetLine: line.lineNum,
            side: "additions",
            quote: clipSnippet(line.text),
            oldLine: pairedOld,
            hunkTexts: [
              line.text,
              ...(block.removed.length > 0 ? block.removed.map((r) => r.text) : []),
            ],
          });
        }
      }
    }

    sites.push(...clusterMatchedRows(filePath, matchedRows));
  }

  return sites;
}

function snapExplicitLocation(
  loc: CommentReplyLocation,
  blocksByFile: ReadonlyMap<string, DiffChangeBlock[]>,
): CandidateSite | null {
  const filePath = tryNormalizeRelPath(loc.file);
  if (!filePath) return null;

  const startLine = Math.max(1, Math.floor(loc.line));
  const endLine = Math.max(startLine, Math.floor(loc.endLine ?? startLine));
  const preferredSide = loc.side ?? "additions";
  const rawQuote = loc.quote?.trim();
  const quoteFirstLine = rawQuote?.split(/\r?\n/)[0]?.trim() || "";
  const blocks = blocksByFile.get(filePath);

  if (blocks && blocks.length > 0) {
    // 1. Try snapping via quote text inside diff blocks (handles line drift cleanly)
    if (quoteFirstLine.length >= QUOTE_SNAP_MIN_LEN) {
      let bestMatch: {
        line: IndexedLine;
        side: "additions" | "deletions";
        block: DiffChangeBlock;
        dist: number;
      } | null = null;

      for (const block of blocks) {
        const candidates: Array<{
          lines: IndexedLine[];
          side: "additions" | "deletions";
        }> =
          preferredSide === "deletions"
            ? [
                { lines: block.removed, side: "deletions" },
                { lines: block.added, side: "additions" },
              ]
            : [
                { lines: block.added, side: "additions" },
                { lines: block.removed, side: "deletions" },
              ];

        for (const group of candidates) {
          for (const entry of group.lines) {
            if (!entry.text.includes(quoteFirstLine)) continue;
            const sidePenalty = group.side === preferredSide ? 0 : 1000;
            const dist = Math.abs(entry.lineNum - startLine) + sidePenalty;
            if (!bestMatch || dist < bestMatch.dist) {
              bestMatch = { line: entry, side: group.side, block, dist };
            }
          }
        }
      }

      if (bestMatch) {
        const span = endLine - startLine;
        return {
          filePath,
          startLine: bestMatch.line.lineNum,
          endLine: bestMatch.line.lineNum + span,
          quote: clipSnippet(rawQuote ?? bestMatch.line.text),
          side: bestMatch.side,
          oldStartLine: bestMatch.block.oldStart,
          oldEndLine: bestMatch.block.oldEnd,
          hunkTexts: [
            ...bestMatch.block.removed.map((r) => r.text),
            ...bestMatch.block.added.map((a) => a.text),
          ],
        };
      }
    }

    // 2. Otherwise snap to the nearest diff hunk within SNAP_LINE_RADIUS
    let nearest: {
      block: DiffChangeBlock;
      lineNum: number;
      side: "additions" | "deletions";
      text?: string;
      dist: number;
    } | null = null;

    for (const block of blocks) {
      const useDeletions =
        preferredSide === "deletions"
          ? block.removed.length > 0
          : block.added.length === 0;
      const side: "additions" | "deletions" = useDeletions ? "deletions" : "additions";
      const lines = useDeletions ? block.removed : block.added;
      if (lines.length === 0) continue;

      const blockStart = lines[0]!.lineNum;
      const blockEnd = lines[lines.length - 1]!.lineNum;
      const dist =
        startLine < blockStart
          ? blockStart - startLine
          : startLine > blockEnd
            ? startLine - blockEnd
            : 0;
      if (dist <= SNAP_LINE_RADIUS && (!nearest || dist < nearest.dist)) {
        const clampedLine = Math.min(Math.max(startLine, blockStart), blockEnd);
        const exactEntry =
          lines.find((l) => l.lineNum === clampedLine) ?? lines[0]!;
        nearest = {
          block,
          lineNum: exactEntry.lineNum,
          side,
          text: exactEntry.text,
          dist,
        };
      }
    }

    if (nearest) {
      return {
        filePath,
        startLine: nearest.lineNum,
        endLine: Math.max(nearest.lineNum, endLine),
        quote: clipSnippet(rawQuote ?? nearest.text ?? ""),
        side: nearest.side,
        oldStartLine: nearest.block.oldStart,
        oldEndLine: nearest.block.oldEnd,
        hunkTexts: [
          ...nearest.block.removed.map((r) => r.text),
          ...nearest.block.added.map((a) => a.text),
        ],
      };
    }
  }

  // 3. Fallback: keep the caller's exact location (even on an unchanged line)
  return {
    filePath,
    startLine,
    endLine,
    ...(rawQuote ? { quote: clipSnippet(rawQuote) } : {}),
    ...(loc.side ? { side: loc.side } : {}),
  };
}

function rangesNear(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  tolerance: number,
): boolean {
  return aStart <= bEnd + tolerance && bStart <= aEnd + tolerance;
}

function isSameAsOriginalAnchor(
  site: CandidateSite,
  comment: PriorCommentItem,
): boolean {
  if (site.filePath !== comment.filePath) return false;
  const origStart = comment.anchor.startLine;
  const origEnd = comment.anchor.endLine;

  if (
    site.oldStartLine !== undefined &&
    site.oldEndLine !== undefined &&
    rangesNear(
      site.oldStartLine,
      site.oldEndLine,
      origStart,
      origEnd,
      ORIGINAL_LINE_TOLERANCE,
    )
  ) {
    return true;
  }

  if (
    rangesNear(
      site.startLine,
      site.endLine,
      origStart,
      origEnd,
      ORIGINAL_LINE_TOLERANCE,
    )
  ) {
    return true;
  }

  const origQuote = comment.anchor.quote?.trim().split(/\r?\n/)[0]?.trim() || "";
  if (origQuote.length >= 8 && site.hunkTexts && site.hunkTexts.length > 0) {
    const quoteInHunk = site.hunkTexts.some((t) => t.includes(origQuote));
    if (
      quoteInHunk &&
      rangesNear(
        site.oldStartLine ?? site.startLine,
        site.oldEndLine ?? site.endLine,
        origStart,
        origEnd,
        ORIGINAL_QUOTE_LINE_TOLERANCE,
      )
    ) {
      return true;
    }
  }

  return false;
}

function mergeAndOrderExtraSites(
  comment: PriorCommentItem,
  candidates: CandidateSite[],
): PriorCommentSite[] {
  const filtered = candidates.filter((c) => !isSameAsOriginalAnchor(c, comment));
  if (filtered.length === 0) return [];

  // Sort: same file as original comment first, then other files alphabetically, then by line
  filtered.sort((a, b) => {
    const aSame = a.filePath === comment.filePath ? 0 : 1;
    const bSame = b.filePath === comment.filePath ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;
    if (a.filePath !== b.filePath) return a.filePath.localeCompare(b.filePath);
    return a.startLine - b.startLine;
  });

  // Deduplicate overlapping/adjacent sites in the same file
  const merged: PriorCommentSite[] = [];
  for (const cand of filtered) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.filePath === cand.filePath &&
      rangesNear(prev.startLine, prev.endLine, cand.startLine, cand.endLine, 2)
    ) {
      prev.startLine = Math.min(prev.startLine, cand.startLine);
      prev.endLine = Math.max(prev.endLine, cand.endLine);
      if (!prev.quote && cand.quote) prev.quote = cand.quote;
      continue;
    }

    merged.push({
      filePath: cand.filePath,
      startLine: cand.startLine,
      endLine: cand.endLine,
      ...(cand.quote ? { quote: cand.quote } : {}),
      ...(cand.side ? { side: cand.side } : {}),
    });

    if (merged.length >= MAX_SITES_PER_COMMENT - 1) break;
  }

  return merged;
}

async function buildDiffBlocksByFile(
  history: HistoryProvider,
  fromRev: string,
  toRev: string,
): Promise<Map<string, DiffChangeBlock[]>> {
  const result = new Map<string, DiffChangeBlock[]>();
  const changedFiles = await history.listChangedFiles(fromRev, toRev);

  for (const entry of changedFiles) {
    if (entry.status === "unchanged") continue;
    const oldPath = entry.oldPath ?? entry.path;

    const [oldRes, newRes] = await Promise.all([
      history.readFileStatusAtRevision(oldPath, fromRev).catch(() => ({ kind: "missing" as const })),
      history.readFileStatusAtRevision(entry.path, toRev).catch(() => ({ kind: "missing" as const })),
    ]);

    if (
      oldRes.kind === "binary" ||
      newRes.kind === "binary" ||
      oldRes.kind === "directory" ||
      newRes.kind === "directory"
    ) {
      continue;
    }

    const oldText = oldRes.kind === "text" ? oldRes.content : "";
    const newText = newRes.kind === "text" ? newRes.content : "";
    if (oldText === newText) continue;
    if (
      Buffer.byteLength(oldText, "utf8") > MAX_DIFF_FILE_BYTES ||
      Buffer.byteLength(newText, "utf8") > MAX_DIFF_FILE_BYTES
    ) {
      continue;
    }

    const blocks = computeFileDiffBlocks(entry.path, oldText, newText);
    if (blocks.length > 0) {
      result.set(entry.path, blocks);
    }
  }

  return result;
}

/**
 * Enriches `priorSession.comments` in place with `appliedSites` whenever a
 * comment reply specifies `match` and/or `locations` that resolve to at least
 * one additional edit site beyond the comment's original anchor.
 */
export async function resolvePriorCommentSites(
  priorSession: PriorSessionContext,
  commentReplies: CommentRepliesMap | undefined,
  history: HistoryProvider,
  toRev: string,
): Promise<void> {
  if (!hasStructuredSiteSpecs(commentReplies) || priorSession.comments.length === 0) {
    return;
  }

  const blocksByFile = await buildDiffBlocksByFile(
    history,
    priorSession.snapshotRev,
    toRev,
  );

  for (const comment of priorSession.comments) {
    const entry = getCommentReplyEntry(commentReplies, comment.refId, comment.id);
    if (!entry || typeof entry === "string") continue;
    if (!entry.match && (!entry.locations || entry.locations.length === 0)) continue;

    const candidates: CandidateSite[] = [];

    if (entry.match) {
      candidates.push(...expandMatchSites(entry.match, blocksByFile));
    }

    if (entry.locations && entry.locations.length > 0) {
      for (const loc of entry.locations) {
        const snapped = snapExplicitLocation(loc, blocksByFile);
        if (snapped) candidates.push(snapped);
      }
    }

    const extraSites = mergeAndOrderExtraSites(comment, candidates);
    if (extraSites.length === 0) continue;

    const originalSite: PriorCommentSite = {
      filePath: comment.filePath,
      startLine: comment.anchor.startLine,
      endLine: comment.anchor.endLine,
      ...(comment.anchor.quote ? { quote: comment.anchor.quote } : {}),
      ...(comment.anchor.side ? { side: comment.anchor.side } : {}),
      isOriginal: true,
    };

    comment.appliedSites = [originalSite, ...extraSites];
  }
}
