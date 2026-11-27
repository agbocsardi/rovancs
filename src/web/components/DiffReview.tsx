import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MultiFileDiff } from "@pierre/diffs/react";
import type { DiffLineAnnotation, FileContents, SelectedLineRange } from "@pierre/diffs/react";
import type {
  CommentAnchor,
  CommentItem,
  DiffFileResponse,
  RevisionRef,
} from "../../shared/types.js";
import { buildLineAnchor, formatLineRange } from "../lib/anchors.js";

export interface DiffReviewProps {
  filePath: string | null;
  fromRev: string;
  toRev: string;
  revisions: RevisionRef[];
  diffData: DiffFileResponse | null;
  diffLoading: boolean;
  diffError: string | null;
  /** In-memory draft for a working-tree path, only when it differs from the loaded base. */
  getDirtyDraft: (path: string) => string | undefined;
  comments: CommentItem[];
  activeCommentId: string | null;
  theme: "dark" | "light";
  onChangeRevisions: (fromRev: string, toRev: string) => void;
  onAddComment: (filePath: string, body: string, anchor: CommentAnchor) => void;
  onDeleteComment: (commentId: string) => void;
  onSelectComment: (commentId: string | null) => void;
  onEditCurrent: (filePath: string) => void;
}

interface DiffAnnotationMeta {
  kind: "comment" | "composer";
  comment?: CommentItem;
  startLine: number;
  endLine: number;
  side: "additions" | "deletions";
}

export function DiffReview({
  filePath,
  fromRev,
  toRev,
  revisions,
  diffData,
  diffLoading,
  diffError,
  getDirtyDraft,
  comments,
  activeCommentId,
  theme,
  onChangeRevisions,
  onAddComment,
  onDeleteComment,
  onSelectComment,
  onEditCurrent,
}: DiffReviewProps) {
  const [diffStyle, setDiffStyle] = useState<"split" | "unified">("split");
  const [overflowMode, setOverflowMode] = useState<"scroll" | "wrap">("scroll");
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);
  const [pendingRange, setPendingRange] = useState<{
    startLine: number;
    endLine: number;
    side: "additions" | "deletions";
  } | null>(null);
  const [composerBody, setComposerBody] = useState("");
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  // Clear pending selection when switching files or revisions
  useEffect(() => {
    setSelectedLines(null);
    setPendingRange(null);
    setComposerBody("");
  }, [filePath, fromRev, toRev]);

  // On reverse ranges (working -> rev) a rename's working-tree path is `oldPath`.
  // Ignore a stale diff from the previously selected file while the new one loads.
  const workingPath =
    fromRev === "working" && diffData?.path === filePath
      ? (diffData.oldPath ?? filePath)
      : filePath;
  const draftContent = workingPath ? getDirtyDraft(workingPath) : undefined;

  const effectiveOldContent = useMemo(() => {
    if (!diffData || diffData.isBinary) return null;
    if (fromRev === "working" && draftContent !== undefined) {
      return draftContent;
    }
    return diffData.oldContent;
  }, [diffData, fromRev, draftContent]);
  const effectiveNewContent = useMemo(() => {
    if (!diffData || diffData.isBinary) return null;
    if (toRev === "working" && draftContent !== undefined) {
      return draftContent;
    }
    return diffData.newContent;
  }, [diffData, toRev, draftContent]);

  const oldFile = useMemo<FileContents | null>(() => {
    if (!filePath || effectiveOldContent === null) return null;
    return {
      name: diffData?.oldPath ?? filePath,
      contents: effectiveOldContent,
    };
  }, [filePath, diffData?.oldPath, effectiveOldContent]);

  const newFile = useMemo<FileContents | null>(() => {
    if (!filePath || effectiveNewContent === null) return null;
    return {
      name: filePath,
      contents: effectiveNewContent,
    };
  }, [filePath, effectiveNewContent]);

  const hasUnsavedDraft =
    diffData != null &&
    !diffData.isBinary &&
    draftContent !== undefined &&
    ((toRev === "working" && draftContent !== (diffData.newContent ?? "")) ||
      (fromRev === "working" && draftContent !== (diffData.oldContent ?? "")));

  const isDeletedInWorkingTree =
    (diffData?.status === "deleted" && toRev === "working") ||
    (diffData?.status === "added" && fromRev === "working");

  const commentsForActiveDiff = useMemo(() => {
    if (!filePath) return [];
    return comments.filter(
      (c) =>
        c.filePath === filePath &&
        c.anchor.fromRev === fromRev &&
        c.anchor.toRev === toRev,
    );
  }, [comments, filePath, fromRev, toRev]);

  const openComposerForSelection = useCallback(
    (range: SelectedLineRange | null) => {
      if (!range || !filePath) return;
      const side: "additions" | "deletions" =
        range.side ?? range.endSide ?? (effectiveNewContent != null ? "additions" : "deletions");
      const startLine = Math.min(range.start, range.end);
      const endLine = Math.max(range.start, range.end);
      setSelectedLines({ start: startLine, end: endLine, side, endSide: side });
      setPendingRange({ startLine, endLine, side });
      setComposerBody("");
      // Inline annotations in @pierre/diffs render when overflow === "scroll"
      if (overflowMode === "wrap") {
        setOverflowMode("scroll");
      }
      requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    },
    [filePath, effectiveNewContent, overflowMode],
  );

  const lineAnnotations = useMemo<DiffLineAnnotation<DiffAnnotationMeta>[]>(() => {
    const items: DiffLineAnnotation<DiffAnnotationMeta>[] = [];

    for (const c of commentsForActiveDiff) {
      const side: "additions" | "deletions" =
        c.anchor.side ?? (effectiveNewContent != null ? "additions" : "deletions");
      // Place annotation at the end line of its range so it sits right below the passage
      const lineNumber = Math.max(1, c.anchor.endLine);
      items.push({
        side,
        lineNumber,
        metadata: {
          kind: "comment",
          comment: c,
          startLine: c.anchor.startLine,
          endLine: c.anchor.endLine,
          side,
        },
      });
    }

    if (pendingRange) {
      items.push({
        side: pendingRange.side,
        lineNumber: Math.max(1, pendingRange.endLine),
        metadata: {
          kind: "composer",
          startLine: pendingRange.startLine,
          endLine: pendingRange.endLine,
          side: pendingRange.side,
        },
      });
    }

    return items;
  }, [commentsForActiveDiff, effectiveNewContent, pendingRange]);

  const handleSubmitDiffComment = useCallback(() => {
    if (!filePath || !pendingRange) return;
    const trimmed = composerBody.trim();
    if (!trimmed) return;

    const sourceText =
      pendingRange.side === "deletions"
        ? (effectiveOldContent ?? "")
        : (effectiveNewContent ?? effectiveOldContent ?? "");

    const anchor = buildLineAnchor(sourceText, pendingRange.startLine, pendingRange.endLine, {
      side: pendingRange.side,
      fromRev,
      toRev,
    });

    onAddComment(filePath, trimmed, anchor);
    setPendingRange(null);
    setSelectedLines(null);
    setComposerBody("");
  }, [
    filePath,
    pendingRange,
    composerBody,
    effectiveOldContent,
    effectiveNewContent,
    fromRev,
    toRev,
    onAddComment,
  ]);

  const handlePresetUncommitted = useCallback(() => {
    const headOrFirst =
      revisions.find((r) => r.id === "HEAD")?.id ??
      revisions.find((r) => r.kind === "commit")?.id ??
      revisions[1]?.id ??
      fromRev;
    const working = revisions.find((r) => r.id === "working")?.id ?? "working";
    onChangeRevisions(headOrFirst, working);
  }, [revisions, fromRev, onChangeRevisions]);

  const handlePresetLastCommit = useCallback(() => {
    const commits = revisions.filter((r) => r.kind === "commit" || r.kind === "turn");
    if (commits.length >= 2) {
      onChangeRevisions(commits[1].id, commits[0].id);
    } else if (commits.length === 1 && commits[0].parentId) {
      onChangeRevisions(commits[0].parentId, commits[0].id);
    }
  }, [revisions, onChangeRevisions]);

  const hasLastCommitPreset = useMemo(() => {
    const commits = revisions.filter((r) => r.kind === "commit" || r.kind === "turn");
    return commits.length >= 2 || (commits.length === 1 && Boolean(commits[0].parentId));
  }, [revisions]);

  const diffOptions = useMemo(
    () => ({
      theme: { dark: "pierre-dark", light: "pierre-light" } as const,
      themeType: theme,
      diffStyle,
      overflow: overflowMode,
      hunkSeparators: "line-info" as const,
      enableLineSelection: true,
      enableGutterUtility: true,
      onGutterUtilityClick: (range: SelectedLineRange) => {
        openComposerForSelection(range);
      },
      onLineSelected: (range: SelectedLineRange | null) => {
        setSelectedLines(range);
      },
    }),
    [theme, diffStyle, overflowMode, openComposerForSelection],
  );

  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<DiffAnnotationMeta>) => {
      const meta = annotation.metadata;
      if (meta.kind === "composer") {
        const label =
          meta.startLine === meta.endLine
            ? `L${meta.startLine}`
            : `L${meta.startLine}–L${meta.endLine}`;
        return (
          <div className="tx-diff-annotation tx-diff-composer">
            <div className="tx-diff-annotation-head">
              <span className="tx-diff-annotation-badge">
                Comment on {label} ({meta.side === "deletions" ? "old" : "new"})
              </span>
              <button
                type="button"
                className="tx-icon-btn"
                onClick={() => {
                  setPendingRange(null);
                  setSelectedLines(null);
                }}
                aria-label="Cancel comment"
              >
                ×
              </button>
            </div>
            <textarea
              ref={composerRef}
              className="tx-textarea"
              rows={3}
              placeholder="Write a review comment for the agent…"
              value={composerBody}
              onChange={(e) => setComposerBody(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleSubmitDiffComment();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setPendingRange(null);
                  setSelectedLines(null);
                }
              }}
            />
            <div className="tx-comment-popover-footer">
              <span className="tx-muted-hint">⌘Enter to save</span>
              <div className="tx-btn-row">
                <button
                  type="button"
                  className="tx-btn tx-btn-ghost"
                  onClick={() => {
                    setPendingRange(null);
                    setSelectedLines(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="tx-btn tx-btn-primary"
                  disabled={!composerBody.trim()}
                  onClick={handleSubmitDiffComment}
                >
                  Add comment
                </button>
              </div>
            </div>
          </div>
        );
      }

      const comment = meta.comment;
      if (!comment) return null;
      const isActive = comment.id === activeCommentId;
      return (
        <div
          className={`tx-diff-annotation tx-diff-comment-card ${isActive ? "is-active" : ""}`}
          onClick={() => onSelectComment(comment.id)}
        >
          <div className="tx-diff-annotation-head">
            <span className="tx-diff-annotation-badge">
              {formatLineRange(comment.anchor)}
              {comment.anchor.side ? ` · ${comment.anchor.side === "deletions" ? "old" : "new"}` : ""}
            </span>
            <button
              type="button"
              className="tx-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteComment(comment.id);
              }}
              title="Delete comment"
              aria-label="Delete comment"
            >
              ×
            </button>
          </div>
          <div className="tx-diff-annotation-body">{comment.body}</div>
        </div>
      );
    },
    [composerBody, activeCommentId, handleSubmitDiffComment, onDeleteComment, onSelectComment],
  );

  const isIdentical =
    diffData != null &&
    !diffData.isBinary &&
    (effectiveOldContent ?? "") === (effectiveNewContent ?? "") &&
    effectiveOldContent !== null &&
    effectiveNewContent !== null;

  const hasFromRevOption = useMemo(
    () => revisions.some((rev) => rev.id === fromRev),
    [revisions, fromRev],
  );
  const hasToRevOption = useMemo(
    () => revisions.some((rev) => rev.id === toRev),
    [revisions, toRev],
  );

  const fileDisplayPath =
    diffData?.oldPath && diffData.oldPath !== filePath && filePath
      ? `${diffData.oldPath} → ${filePath}`
      : filePath;

  return (
    <section className="tx-main-pane" aria-label="Diff review">
      <div className="tx-pane-toolbar tx-review-toolbar">
        <div className="tx-rev-bar">
          <div className="tx-rev-select-group">
            <label className="tx-rev-label" htmlFor="tx-from-rev">
              From
            </label>
            <select
              id="tx-from-rev"
              className="tx-select"
              value={fromRev}
              onChange={(e) => onChangeRevisions(e.target.value, toRev)}
            >
              {!hasFromRevOption && (
                <option value={fromRev}>{fromRev}</option>
              )}
              {revisions.map((rev) => (
                <option key={rev.id} value={rev.id}>
                  {rev.label}
                  {rev.shortHash ? ` (${rev.shortHash})` : ""}
                </option>
              ))}
            </select>
          </div>

          <span className="tx-rev-arrow" aria-hidden="true">
            →
          </span>

          <div className="tx-rev-select-group">
            <label className="tx-rev-label" htmlFor="tx-to-rev">
              To
            </label>
            <select
              id="tx-to-rev"
              className="tx-select"
              value={toRev}
              onChange={(e) => onChangeRevisions(fromRev, e.target.value)}
            >
              {!hasToRevOption && (
                <option value={toRev}>{toRev}</option>
              )}
              {revisions.map((rev) => (
                <option key={rev.id} value={rev.id}>
                  {rev.label}
                  {rev.shortHash ? ` (${rev.shortHash})` : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="tx-rev-presets">
            <button
              type="button"
              className="tx-chip-btn"
              onClick={handlePresetUncommitted}
              title="Compare HEAD against Working tree"
            >
              Uncommitted
            </button>
            {hasLastCommitPreset && (
              <button
                type="button"
                className="tx-chip-btn"
                onClick={handlePresetLastCommit}
                title="Compare the latest commit against its parent"
              >
                Last commit
              </button>
            )}
          </div>
        </div>

        <div className="tx-pane-controls">
          {selectedLines && !pendingRange && (
            <button
              type="button"
              className="tx-btn tx-btn-primary tx-btn-sm"
              onClick={() => openComposerForSelection(selectedLines)}
            >
              + Comment on {selectedLines.start === selectedLines.end
                ? `L${selectedLines.start}`
                : `L${Math.min(selectedLines.start, selectedLines.end)}–L${Math.max(selectedLines.start, selectedLines.end)}`}
            </button>
          )}

          <div className="tx-segmented" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={`tx-seg-btn ${diffStyle === "split" ? "is-active" : ""}`}
              onClick={() => setDiffStyle("split")}
            >
              Split
            </button>
            <button
              type="button"
              className={`tx-seg-btn ${diffStyle === "unified" ? "is-active" : ""}`}
              onClick={() => setDiffStyle("unified")}
            >
              Unified
            </button>
          </div>

          <button
            type="button"
            className={`tx-chip-btn ${overflowMode === "wrap" ? "is-active" : ""}`}
            onClick={() => setOverflowMode((m) => (m === "scroll" ? "wrap" : "scroll"))}
            title="Toggle soft line wrapping (note: inline diff annotations require horizontal scroll mode)"
          >
            {overflowMode === "wrap" ? "Wrapped" : "Wrap"}
          </button>

          {filePath && (
            <button
              type="button"
              className="tx-btn tx-btn-secondary tx-btn-sm"
              disabled={isDeletedInWorkingTree || Boolean(diffData?.isBinary)}
              onClick={() => onEditCurrent(workingPath ?? filePath)}
              title={
                isDeletedInWorkingTree
                  ? "This file was deleted in the working tree"
                  : diffData?.isBinary
                    ? "Binary files cannot be opened in the text editor"
                    : "Open the current working version of this file in the editor"
              }
            >
              Edit current
            </button>
          )}
        </div>
      </div>

      {filePath && (
        <div className="tx-review-filebar">
          <span className="tx-pane-filepath" title={fileDisplayPath ?? filePath}>
            {fileDisplayPath}
          </span>
          {diffData && (
            <span className={`tx-status-pill tx-status-${diffData.status}`}>
              {diffData.status}
            </span>
          )}
          {hasUnsavedDraft && !diffData?.isBinary && (
            <span className="tx-badge tx-badge-accent">Includes your unsaved draft</span>
          )}
          <span className="tx-muted-hint tx-review-tip">
            Hover a line gutter &amp; click + (or select lines) to comment
          </span>
        </div>
      )}

      <div className="tx-diff-scroll">
        {!filePath ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">No changed files in this range</p>
            <p className="tx-empty-sub">
              Switch revision endpoints above or toggle &ldquo;All&rdquo; in the sidebar to inspect
              other files.
            </p>
          </div>
        ) : diffLoading ? (
          <div className="tx-empty-state">
            <p className="tx-empty-sub">Loading diff for {filePath}…</p>
          </div>
        ) : diffError ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">Could not load diff</p>
            <p className="tx-empty-sub">{diffError}</p>
          </div>
        ) : diffData?.isBinary ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">Binary file</p>
            <p className="tx-empty-sub">
              Binary file — cannot display plain-text diff for <code>{filePath}</code>.
            </p>
          </div>
        ) : !diffData || (effectiveOldContent === null && effectiveNewContent === null) ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">File absent in both revisions</p>
            <p className="tx-empty-sub">
              <code>{filePath}</code> does not exist in either <code>{fromRev}</code> or{" "}
              <code>{toRev}</code>.
            </p>
          </div>
        ) : isIdentical ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">No differences</p>
            <p className="tx-empty-sub">
              <code>{filePath}</code> is identical between <code>{fromRev}</code> and{" "}
              <code>{toRev}</code>.
            </p>
            <button
              type="button"
              className="tx-btn tx-btn-secondary"
              onClick={() => onEditCurrent(workingPath ?? filePath)}
            >
              Edit current file
            </button>
          </div>
        ) : (
          <div className="tx-diff-container">
            {oldFile !== null && newFile !== null ? (
              <MultiFileDiff
                oldFile={oldFile}
                newFile={newFile}
                options={diffOptions}
                lineAnnotations={overflowMode === "scroll" ? lineAnnotations : undefined}
                selectedLines={selectedLines}
                renderAnnotation={renderAnnotation}
              />
            ) : oldFile === null && newFile !== null ? (
              <MultiFileDiff
                oldFile={null}
                newFile={newFile}
                options={diffOptions}
                lineAnnotations={overflowMode === "scroll" ? lineAnnotations : undefined}
                selectedLines={selectedLines}
                renderAnnotation={renderAnnotation}
              />
            ) : oldFile !== null && newFile === null ? (
              <MultiFileDiff
                oldFile={oldFile}
                newFile={null}
                options={diffOptions}
                lineAnnotations={overflowMode === "scroll" ? lineAnnotations : undefined}
                selectedLines={selectedLines}
                renderAnnotation={renderAnnotation}
              />
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
