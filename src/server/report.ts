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
}): string {
  const { action, workspaceRoot, generalNote, editedFiles, comments } = input;
  const lines: string[] = [];

  const statusLabel =
    action === "finish"
      ? "Finished"
      : action === "save_only"
        ? "Saved (No Agent Action Needed)"
        : "Cancelled";
  lines.push(`# Rovancs Session ${statusLabel}`);
  lines.push(`Workspace: ${formatInlineCode(workspaceRoot)}`);

  if (action === "save_only") {
    lines.push("");
    lines.push(
      "_The user saved their own touch-up edits directly to disk and closed the session without requesting follow-up agent edits._",
    );
  }

  const trimmedNote = generalNote?.trim();
  if (trimmedNote) {
    lines.push("");
    lines.push("## General Note");
    lines.push(trimmedNote);
  }

  lines.push("");
  if (action === "finish" || action === "save_only") {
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

  lines.push("");
  lines.push("## Anchored Comments");

  if (comments.length === 0) {
    lines.push("_No anchored comments._");
  } else {
    const byFile = new Map<string, CommentItem[]>();
    for (const c of comments) {
      const list = byFile.get(c.filePath) ?? [];
      list.push(c);
      byFile.set(c.filePath, list);
    }

    for (const [filePath, items] of byFile.entries()) {
      const sorted = [...items].sort((a, b) => {
        if (a.anchor.startLine !== b.anchor.startLine) {
          return a.anchor.startLine - b.anchor.startLine;
        }
        return (a.anchor.from ?? 0) - (b.anchor.from ?? 0);
      });

      lines.push("");
      lines.push(`### ${formatInlineCode(filePath)}`);

      for (const item of sorted) {
        const meta = formatAnchorMeta(item);
        lines.push(`- **${meta}**`);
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
  const { workspaceRoot, baselines, payload, writtenPaths } = input;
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
  });

  return {
    action: payload.action,
    workspaceRoot,
    generalNote: trimmedNote,
    editedFiles,
    comments: payload.comments,
    formattedReport,
  };
}
