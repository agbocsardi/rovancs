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
    { context: 3 },
  );

  const structured = structuredPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    oldContent,
    newContent,
    "before",
    "after",
    { context: 3 },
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
  lines.push(`Workspace: ${formatInlineCode(workspaceRoot)}`);
  if (snapshotId && action !== "cancel" && action !== "pause") {
    lines.push(`- **Session:** ${formatInlineCode(snapshotId)}`);
    if (action === "finish") {
      lines.push(
        `- **Follow-up review:** pass \`fromSession: "${snapshotId}"\` to \`rovancs_review\` (or \`--from-session ${snapshotId}\`) to diff only your next-turn edits`,
      );
    }
  }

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
        `- **Draft saved:** ${formatInlineCode(pausedDraftId)}${draftParts.length > 0 ? ` (${draftParts.join(", ")})` : ""}`,
      );
    }
    lines.push("");
    lines.push(
      "_The user paused this session to continue later. Any manual file edits made so far were written to disk, and in-progress comments and review state were saved locally._",
    );
    lines.push(
      "_Do not make follow-up edits right now. When the user is ready to continue, resume with `resume: true` on `rovancs_review` or `rovancs_open` (or run `rovancs resume`)._",
    );
  }

  if (action === "save_only") {
    lines.push("");
    lines.push(
      "_The user saved their own touch-up edits directly to disk and closed the session without requesting follow-up agent edits._",
    );
  }

  const trimmedNote = generalNote?.trim();
  if (trimmedNote && action !== "pause") {
    lines.push("");
    lines.push("## General Note");
    lines.push(trimmedNote);
  }

  lines.push("");
  if (action === "finish" || action === "save_only" || action === "pause") {
    const anyWritten = editedFiles.some((f) => f.written);
    if (editedFiles.length > 0 && !anyWritten) {
      lines.push("## File Edits (not written to disk — --no-write)");
    } else {
      lines.push("## File Edits (already written to disk)");
    }
  } else {
    lines.push("## File Edits (discarded on cancel)");
  }

  if (editedFiles.length === 0) {
    lines.push("_No file edits._");
  } else {
    for (const file of editedFiles) {
      const writeTag = file.written ? "written" : "not written";
      lines.push(
        `- ${formatInlineCode(file.path)} (+${file.additions} / -${file.deletions}, ${writeTag})`,
      );
    }
    for (const file of editedFiles) {
      lines.push("");
      lines.push(`### ${formatInlineCode(file.path)}`);
      lines.push(chooseFence(file.patch.trimEnd(), "diff"));
    }
  }

  if (action === "pause") {
    return `${lines.join("\n")}\n`;
  }

  lines.push("");
  lines.push("## Anchored Comments");

  if (comments.length === 0) {
    lines.push("_No anchored comments._");
  } else {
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
        const quote = item.anchor.quote.trimEnd();
        const ctxBefore = item.anchor.contextBefore?.trim();
        const ctxAfter = item.anchor.contextAfter?.trim();

        if (quote) {
          lines.push("");
          lines.push(formatBlockquote(quote));
        }
        if (ctxBefore || ctxAfter) {
          const ctxParts: string[] = [];
          if (ctxBefore) ctxParts.push(`before: ${formatInlineCode(ctxBefore)}`);
          if (ctxAfter) ctxParts.push(`after: ${formatInlineCode(ctxAfter)}`);
          lines.push(`  _Context: ${ctxParts.join(" | ")}_`);
        }
        const trimmedBody = item.body.trim();
        if (trimmedBody) {
          lines.push("");
          lines.push(indentMultiline(trimmedBody, "  "));
        }
      }
    }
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
