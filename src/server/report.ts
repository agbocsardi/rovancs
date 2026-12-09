import { createTwoFilesPatch, structuredPatch } from "diff";
import type {
  CommentItem,
  FileDiffSummary,
  FinishPayload,
  SessionFinishAction,
  SessionResult,
} from "../shared/types.js";

export interface BuildReportInput {
  workspaceRoot: string;
  baselines: Map<string, string>;
  payload: FinishPayload;
  writtenPaths: Set<string>;
  snapshotId?: string;
  pausedDraftId?: string;
  pausedCommentCount?: number;
  pausedVerifiedCount?: number;
  revertedFileCount?: number;
  skippedRevertCount?: number;
}

export interface NumberedComment {
  refId: string;
  comment: CommentItem;
}

/**
 * Assigns deterministic sequential reference IDs (`c1`, `c2`, ...) to comments
 * matching the grouped-by-file, line-sorted order rendered in the report.
 */
export function assignCommentRefIds(
  comments: CommentItem[],
): Array<{ refId: string; comment: CommentItem }> {
  const byFile = new Map<string, CommentItem[]>();
  for (const c of comments) {
    const list = byFile.get(c.filePath) ?? [];
    list.push(c);
    byFile.set(c.filePath, list);
  }

  const numbered: Array<{ refId: string; comment: CommentItem }> = [];
  let index = 0;
  for (const items of byFile.values()) {
    const sorted = [...items].sort((a, b) => {
      if (a.anchor.startLine !== b.anchor.startLine) {
        return a.anchor.startLine - b.anchor.startLine;
      }
      return (a.anchor.from ?? 0) - (b.anchor.from ?? 0);
    });
    for (const comment of sorted) {
      index += 1;
      numbered.push({ refId: `c${index}`, comment });
    }
  }
  return numbered;
}

const REPORT_DIFF_CONTEXT_LINES = 1;
const MAX_REPORT_QUOTE_CHARS = 320;
const QUOTE_HEAD_CHARS = 150;
const QUOTE_TAIL_CHARS = 120;
const SHORT_QUOTE_CONTEXT_THRESHOLD = 48;
const REPORT_CONTEXT_MAX_CHARS = 60;

function countDiffChanges(
  filePath: string,
  oldContent: string,
  newContent: string,
): { patch: string; additions: number; deletions: number } {
  const patch = createTwoFilesPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    oldContent,
    newContent,
    "before",
    "after",
    { context: REPORT_DIFF_CONTEXT_LINES },
  );

  const structured = structuredPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    oldContent,
    newContent,
    "before",
    "after",
    { context: REPORT_DIFF_CONTEXT_LINES },
  );

  let additions = 0;
  let deletions = 0;
  for (const hunk of structured.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
    }
  }

  return { patch, additions, deletions };
}

function stripPatchHeaders(patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length) {
    const line = lines[start];
    if (
      line.startsWith("===") ||
      line.startsWith("Index: ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      start++;
      continue;
    }
    break;
  }
  const stripped = lines.slice(start).join("\n").trimEnd();
  return stripped || patch.trimEnd();
}

function sliceStartSafe(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function sliceEndSafe(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const firstCode = str.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) start += 1;
  return str.slice(start);
}

function compactReportQuote(quote: string): string {
  const trimmed = quote.trimEnd();
  if (trimmed.length <= MAX_REPORT_QUOTE_CHARS) return trimmed;
  const head = sliceStartSafe(trimmed, QUOTE_HEAD_CHARS).trimEnd();
  const tail = sliceEndSafe(trimmed, QUOTE_TAIL_CHARS).trimStart();
  const separator = trimmed.includes("\n") ? "\n…\n" : " … ";
  return `${head}${separator}${tail}`;
}

function shouldIncludeAnchorContext(item: CommentItem, quote: string): boolean {
  if (quote.length < SHORT_QUOTE_CONTEXT_THRESHOLD) return true;
  if (item.anchor.side === "deletions") return true;
  if (item.anchor.toRev && item.anchor.toRev !== "working") return true;
  return false;
}

function compactContextSnippet(text: string, fromEnd: boolean): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= REPORT_CONTEXT_MAX_CHARS) return singleLine;
  return fromEnd
    ? `…${sliceEndSafe(singleLine, REPORT_CONTEXT_MAX_CHARS - 1).trimStart()}`
    : `${sliceStartSafe(singleLine, REPORT_CONTEXT_MAX_CHARS - 1).trimEnd()}…`;
}

function formatLineRange(startLine: number, endLine: number): string {
  if (endLine <= startLine) {
    return `L${startLine}`;
  }
  return `L${startLine}–L${endLine}`;
}

function formatRevisionBadge(revId: string): string {
  if (revId === "working" || revId === "staged" || revId === "EMPTY") {
    return revId;
  }
  if (revId.startsWith("snapshot:")) {
    const snapId = revId.slice("snapshot:".length);
    return `snapshot:${snapId.slice(0, 6)}`;
  }
  return revId.length > 10 ? revId.slice(0, 7) : revId;
}

function formatAnchorMeta(comment: CommentItem): string {
  const { anchor } = comment;
  const parts: string[] = [formatLineRange(anchor.startLine, anchor.endLine)];

  const diffMeta: string[] = [];
  if (anchor.side) {
    diffMeta.push(anchor.side);
  }
  if (anchor.fromRev || anchor.toRev) {
    const fromLabel = anchor.fromRev ? formatRevisionBadge(anchor.fromRev) : "?";
    const toLabel = anchor.toRev ? formatRevisionBadge(anchor.toRev) : "?";
    diffMeta.push(`${fromLabel}..${toLabel}`);
  }
  if (diffMeta.length > 0) {
    parts.push(`[${diffMeta.join(", ")}]`);
  }

  return parts.join(" ");
}

function formatBlockquote(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return lines.map((line) => `> ${line}`).join("\n");
}

function formatInlineCode(text: string): string {
  const singleLine = text.replace(/\r?\n/g, " ");
  let maxBackticks = 0;
  const matches = singleLine.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const delimiter = "`".repeat(maxBackticks + 1);
  const needsPadding =
    singleLine.startsWith("`") ||
    singleLine.endsWith("`") ||
    (singleLine.startsWith(" ") && singleLine.endsWith(" ") && singleLine.trim().length > 0);
  return needsPadding
    ? `${delimiter} ${singleLine} ${delimiter}`
    : `${delimiter}${singleLine}${delimiter}`;
}

function indentMultiline(text: string, prefix = "  "): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `${prefix}${line}` : ""))
    .join("\n");
}

function chooseFence(content: string, lang: string): string {
  let maxBackticks = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const fence = "`".repeat(maxBackticks + 1);
  return `${fence}${lang}\n${content.endsWith("\n") ? content : `${content}\n`}${fence}`;
}

export function formatSessionReport(input: {
  action: SessionFinishAction;
  workspaceRoot: string;
  generalNote?: string;
  editedFiles: FileDiffSummary[];
  comments: CommentItem[];
  snapshotId?: string;
  pausedDraftId?: string;
  pausedCommentCount?: number;
  pausedVerifiedCount?: number;
}): string {
  const {
    action,
    workspaceRoot,
    generalNote,
    editedFiles,
    comments,
    snapshotId,
    pausedDraftId,
    pausedCommentCount,
    pausedVerifiedCount,
  } = input;
  const lines: string[] = [];

  const statusLabel =
    action === "finish"
      ? "Finished"
      : action === "save_only"
        ? "Saved (No Agent Action Needed)"
        : action === "pause"
          ? "Paused"
          : "Cancelled";
  lines.push(`# Rovancs Session ${statusLabel}`);
  const metaParts = [`Workspace: ${formatInlineCode(workspaceRoot)}`];
  if (snapshotId && action !== "cancel" && action !== "pause") {
    metaParts.push(`Session: ${formatInlineCode(snapshotId)}`);
  }
  lines.push(metaParts.join(" | "));

  if (action === "pause") {
    const draftParts: string[] = [];
    const savedComments = pausedCommentCount ?? comments.length;
    if (savedComments > 0) {
      draftParts.push(`${savedComments} draft comment${savedComments === 1 ? "" : "s"}`);
    }
    if ((pausedVerifiedCount ?? 0) > 0) {
      draftParts.push(`${pausedVerifiedCount} prior verified`);
    }
    if (generalNote?.trim()) {
      draftParts.push("general note");
    }
    if (pausedDraftId) {
      lines.push(
        `Draft: ${formatInlineCode(pausedDraftId)}${draftParts.length > 0 ? ` (${draftParts.join(", ")})` : ""}`,
      );
    }
    lines.push(
      "_Paused. Manual edits written to disk; do not make follow-up edits. Resume later with `resume: true`._",
    );
    if (editedFiles.length > 0) {
      lines.push("");
      lines.push("## File Edits (already written to disk)");
      for (const file of editedFiles) {
        const writeTag = file.written ? "written" : "not written";
        lines.push(
          `- ${formatInlineCode(file.path)} (+${file.additions}/-${file.deletions}, ${writeTag})`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (action === "cancel") {
    lines.push("_Cancelled; no follow-up edits needed._");
    if (editedFiles.length > 0) {
      lines.push("");
      lines.push("## File Edits (discarded on cancel)");
      for (const file of editedFiles) {
        lines.push(
          `- ${formatInlineCode(file.path)} (+${file.additions}/-${file.deletions})`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (action === "save_only") {
    lines.push(
      "_User saved their own edits and closed without requesting agent edits. Do not make follow-up edits._",
    );
    if (editedFiles.length > 0) {
      const anyWritten = editedFiles.some((f) => f.written);
      lines.push("");
      lines.push(
        anyWritten
          ? "## File Edits (already written to disk)"
          : "## File Edits (not written to disk — --no-write)",
      );
      for (const file of editedFiles) {
        const writeTag = file.written ? "written" : "not written";
        lines.push(
          `- ${formatInlineCode(file.path)} (+${file.additions}/-${file.deletions}, ${writeTag})`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  const trimmedNote = generalNote?.trim();
  if (trimmedNote) {
    lines.push("");
    lines.push("## General Note");
    lines.push(trimmedNote);
  }

  if (editedFiles.length > 0) {
    const anyWritten = editedFiles.some((f) => f.written);
    lines.push("");
    lines.push(
      anyWritten
        ? "## File Edits (already written to disk)"
        : "## File Edits (not written to disk — --no-write)",
    );
    for (const file of editedFiles) {
      const writeTag = file.written ? "written" : "not written";
      lines.push(
        `- ${formatInlineCode(file.path)} (+${file.additions}/-${file.deletions}, ${writeTag})`,
      );
    }
    for (const file of editedFiles) {
      lines.push("");
      lines.push(`### ${formatInlineCode(file.path)}`);
      lines.push(chooseFence(stripPatchHeaders(file.patch), "diff"));
    }
  }

  if (comments.length > 0) {
    lines.push("");
    lines.push("## Anchored Comments");
    const numbered = assignCommentRefIds(comments);
    const byFile = new Map<string, Array<{ refId: string; comment: CommentItem }>>();
    for (const entry of numbered) {
      const list = byFile.get(entry.comment.filePath) ?? [];
      list.push(entry);
      byFile.set(entry.comment.filePath, list);
    }

    for (const [filePath, items] of byFile.entries()) {
      lines.push("");
      lines.push(`### ${formatInlineCode(filePath)}`);

      for (const { refId, comment: item } of items) {
        const meta = formatAnchorMeta(item);
        lines.push(`- **[${refId}]** ${formatInlineCode(meta)}`);
        const rawQuote = item.anchor.quote.trimEnd();
        const quote = compactReportQuote(rawQuote);
        const includeContext = shouldIncludeAnchorContext(item, rawQuote);
        const ctxBefore = includeContext ? item.anchor.contextBefore?.trim() : undefined;
        const ctxAfter = includeContext ? item.anchor.contextAfter?.trim() : undefined;

        if (quote) {
          lines.push(formatBlockquote(quote));
        }
        if (ctxBefore || ctxAfter) {
          const ctxParts: string[] = [];
          if (ctxBefore) {
            ctxParts.push(`before: ${formatInlineCode(compactContextSnippet(ctxBefore, true))}`);
          }
          if (ctxAfter) {
            ctxParts.push(`after: ${formatInlineCode(compactContextSnippet(ctxAfter, false))}`);
          }
          lines.push(`  _Context: ${ctxParts.join(" | ")}_`);
        }
        const trimmedBody = item.body.trim();
        if (trimmedBody) {
          lines.push(indentMultiline(trimmedBody, "  "));
        }
      }
    }
  }

  if (!trimmedNote && editedFiles.length === 0 && comments.length === 0) {
    lines.push("");
    lines.push("_No edits or comments._");
  }

  return `${lines.join("\n")}\n`;
}

export function buildSessionResult(input: BuildReportInput): SessionResult {
  const {
    workspaceRoot,
    baselines,
    payload,
    writtenPaths,
    snapshotId,
    pausedDraftId,
    pausedCommentCount,
    pausedVerifiedCount,
    revertedFileCount,
    skippedRevertCount,
  } = input;
  const editedFiles: FileDiffSummary[] = [];

  for (const edit of payload.edits) {
    const baseContent = baselines.get(edit.path) ?? "";
    if (edit.content === baseContent) {
      continue;
    }
    const { patch, additions, deletions } = countDiffChanges(
      edit.path,
      baseContent,
      edit.content,
    );
    editedFiles.push({
      path: edit.path,
      patch,
      additions,
      deletions,
      written: writtenPaths.has(edit.path),
    });
  }

  const trimmedNote = payload.generalNote?.trim() || undefined;
  const formattedReport = formatSessionReport({
    action: payload.action,
    workspaceRoot,
    generalNote: trimmedNote,
    editedFiles,
    comments: payload.comments,
    snapshotId,
    pausedDraftId,
    pausedCommentCount,
    pausedVerifiedCount,
  });

  return {
    action: payload.action,
    workspaceRoot,
    generalNote: payload.action === "pause" ? undefined : trimmedNote,
    editedFiles,
    comments: payload.action === "pause" ? [] : payload.comments,
    formattedReport,
    ...(snapshotId ? { snapshotId } : {}),
    ...(pausedDraftId ? { pausedDraftId } : {}),
    ...(pausedCommentCount !== undefined ? { pausedCommentCount } : {}),
    ...(pausedVerifiedCount !== undefined ? { pausedVerifiedCount } : {}),
    ...(revertedFileCount !== undefined ? { revertedFileCount } : {}),
    ...(skippedRevertCount !== undefined ? { skippedRevertCount } : {}),
  };
}
