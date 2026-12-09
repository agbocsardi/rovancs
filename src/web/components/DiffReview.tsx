import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileDiff } from "@pierre/diffs/react";
import type { DiffLineAnnotation, FileContents, SelectedLineRange } from "@pierre/diffs/react";
import type {
  CommentAnchor,
  CommentItem,
  DiffFileResponse,
  PriorSessionContext,
  RevisionRef,
} from "../../shared/types.js";
import {
  buildLineAnchor,
  formatLineRange,
  normalizeLineEndings,
  relocateLineAnchorInText,
} from "../lib/anchors.js";
import {
  buildCachedFileContents,
  DIFF_THEMES,
  getOrParseFileDiff,
} from "../lib/diffCache.js";

export interface DiffJumpRequest {
  filePath: string;
  startLine: number;
  endLine: number;
  quote?: string;
  side?: "additions" | "deletions";
  nonce: number;
}

export interface DiffReviewProps {
  filePath: string | null;
  fromRev: string;
  toRev: string;
  revisions: RevisionRef[];
  isGitRepo: boolean;
  priorSession?: PriorSessionContext;
  jumpRequest?: DiffJumpRequest | null;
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

function formatCompactRev(revId: string, revisions: RevisionRef[]): string {
  if (revId === "working") return "Working";
  if (revId === "staged") return "Staged";
  if (revId === "HEAD") return "HEAD";
  if (revId === "EMPTY") return "Empty";
  if (revId.startsWith("snapshot:")) return "Prior session";
  const match = revisions.find((r) => r.id === revId);
  if (match?.shortHash) return match.shortHash;
  if (match?.label) {
    return match.label.length > 16 ? `${match.label.slice(0, 15)}…` : match.label;
  }
  return revId.length > 12 ? revId.slice(0, 8) : revId;
}

const NARROW_DIFF_BREAKPOINT = 900;

export function DiffReview({
  filePath,
  fromRev,
  toRev,
  revisions,
  isGitRepo,
  priorSession,
  jumpRequest,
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
  const [diffStyle, setDiffStyle] = useState<"split" | "unified">(() =>
    typeof window !== "undefined" && window.innerWidth < NARROW_DIFF_BREAKPOINT
      ? "unified"
      : "split",
  );
  const manualDiffStyleRef = useRef(false);
  const [overflowMode, setOverflowMode] = useState<"scroll" | "wrap">("wrap");
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false);
  const [rangeMenuPos, setRangeMenuPos] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const rangeAnchorRef = useRef<HTMLDivElement | null>(null);
  const rangeBtnRef = useRef<HTMLButtonElement | null>(null);
  const diffScrollRef = useRef<HTMLDivElement | null>(null);
  const lastHandledDiffJumpNonceRef = useRef<number>(0);
  const lastScrolledFileRef = useRef<string | null>(null);
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);
  const [pendingRange, setPendingRange] = useState<{
    startLine: number;
    endLine: number;
    side: "additions" | "deletions";
  } | null>(null);
  const [composerBody, setComposerBody] = useState("");
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-switch between unified (< 900px) and split (>= 900px) unless manually toggled
  useEffect(() => {
    const onResize = () => {
      if (manualDiffStyleRef.current) return;
      const nextStyle = window.innerWidth < NARROW_DIFF_BREAKPOINT ? "unified" : "split";
      setDiffStyle((prev) => (prev === nextStyle ? prev : nextStyle));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Close range popover on outside click / Escape and clamp to viewport
  useEffect(() => {
    if (!rangeMenuOpen) {
      setRangeMenuPos(null);
      return;
    }
    const updatePosition = () => {
      const btn = rangeBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const menuWidth = Math.min(280, window.innerWidth - 16);
      const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8);
      const left = Math.max(8, Math.min(rect.right - menuWidth, maxLeft));
      const top = Math.min(window.innerHeight - 132, rect.bottom + 6);
      const maxHeight = Math.max(120, window.innerHeight - top - 12);
      setRangeMenuPos({ top, left, maxHeight });
    };
    updatePosition();

    const onPointerDown = (e: PointerEvent) => {
      if (
        rangeAnchorRef.current &&
        e.target instanceof Node &&
        !rangeAnchorRef.current.contains(e.target)
      ) {
        setRangeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRangeMenuOpen(false);
        rangeBtnRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [rangeMenuOpen]);

  // Clear pending selection when switching files or revisions
  useEffect(() => {
    setSelectedLines(null);
    setPendingRange(null);
    setComposerBody("");
  }, [filePath, fromRev, toRev]);

  // Keep file metadata aligned with the currently loaded diffData while a cold fetch is in flight
  // so we never re-parse the previous file's contents under the next file's name.
  const renderedPath = diffData?.path ?? filePath;
  const workingPath =
    fromRev === "working" && diffData
      ? (diffData.oldPath ?? diffData.path)
      : renderedPath;
  const draftContent = workingPath ? getDirtyDraft(workingPath) : undefined;

  const normalizedDiffOld = useMemo(
    () => (diffData && !diffData.isBinary && diffData.oldContent !== null
      ? normalizeLineEndings(diffData.oldContent)
      : null),
    [diffData],
  );
  const normalizedDiffNew = useMemo(
    () => (diffData && !diffData.isBinary && diffData.newContent !== null
      ? normalizeLineEndings(diffData.newContent)
      : null),
    [diffData],
  );

  const effectiveOldContent = useMemo(() => {
    if (!diffData || diffData.isBinary) return null;
    if (fromRev === "working" && draftContent !== undefined) {
      return draftContent;
    }
    return normalizedDiffOld;
  }, [diffData, fromRev, draftContent, normalizedDiffOld]);
  const effectiveNewContent = useMemo(() => {
    if (!diffData || diffData.isBinary) return null;
    if (toRev === "working" && draftContent !== undefined) {
      return draftContent;
    }
    return normalizedDiffNew;
  }, [diffData, toRev, draftContent, normalizedDiffNew]);

  const oldFile = useMemo<FileContents | null>(() => {
    if (!renderedPath || effectiveOldContent === null) return null;
    return buildCachedFileContents(diffData?.oldPath ?? renderedPath, effectiveOldContent);
  }, [renderedPath, diffData?.oldPath, effectiveOldContent]);

  const newFile = useMemo<FileContents | null>(() => {
    if (!renderedPath || effectiveNewContent === null) return null;
    return buildCachedFileContents(renderedPath, effectiveNewContent);
  }, [renderedPath, effectiveNewContent]);

  const isIdentical =
    diffData != null &&
    !diffData.isBinary &&
    (effectiveOldContent ?? "") === (effectiveNewContent ?? "") &&
    effectiveOldContent !== null &&
    effectiveNewContent !== null;

  const parsedFileDiff = useMemo(() => {
    if (isIdentical) return null;
    return getOrParseFileDiff(oldFile, newFile);
  }, [isIdentical, oldFile, newFile]);

  const hasUnsavedDraft =
    diffData != null &&
    !diffData.isBinary &&
    draftContent !== undefined &&
    ((toRev === "working" && draftContent !== (normalizedDiffNew ?? "")) ||
      (fromRev === "working" && draftContent !== (normalizedDiffOld ?? "")));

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
      requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    },
    [filePath, effectiveNewContent],
  );

  const lineAnnotations = useMemo<DiffLineAnnotation<DiffAnnotationMeta>[]>(() => {
    const items: DiffLineAnnotation<DiffAnnotationMeta>[] = [];

    for (const c of commentsForActiveDiff) {
      const side: "additions" | "deletions" =
        c.anchor.side ?? (effectiveNewContent != null ? "additions" : "deletions");
      let startLine = Math.max(1, c.anchor.startLine);
      let endLine = Math.max(startLine, c.anchor.endLine);

      // Re-anchor restored review notes by whole-line equality when lines shifted while paused,
      // and avoid pinning a stale note onto unrelated lines if its quoted lines no longer match.
      const sideContent =
        side === "deletions" ? effectiveOldContent : effectiveNewContent;
      if (sideContent != null && c.anchor.quote) {
        const relocated = relocateLineAnchorInText(sideContent, c.anchor);
        if (!relocated) {
          continue;
        }
        startLine = relocated.startLine;
        endLine = relocated.endLine;
      }

      items.push({
        side,
        lineNumber: endLine,
        metadata: {
          kind: "comment",
          comment: c,
          startLine,
          endLine,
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
  }, [commentsForActiveDiff, effectiveOldContent, effectiveNewContent, pendingRange]);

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

  const snapshotRevId = useMemo(
    () =>
      priorSession?.snapshotRev ??
      revisions.find((r) => r.id.startsWith("snapshot:"))?.id ??
      null,
    [priorSession?.snapshotRev, revisions],
  );

  const commitRevisions = useMemo(
    () => revisions.filter((r) => r.kind === "commit"),
    [revisions],
  );

  const handlePresetPriorSession = useCallback(() => {
    if (!snapshotRevId) return;
    const working = revisions.find((r) => r.id === "working")?.id ?? "working";
    onChangeRevisions(snapshotRevId, working);
  }, [snapshotRevId, revisions, onChangeRevisions]);

  const handlePresetUncommitted = useCallback(() => {
    const headOrFirst =
      revisions.find((r) => r.id === "HEAD")?.id ??
      commitRevisions[0]?.id ??
      revisions.find((r) => r.kind === "empty")?.id ??
      fromRev;
    const working = revisions.find((r) => r.id === "working")?.id ?? "working";
    onChangeRevisions(headOrFirst, working);
  }, [revisions, commitRevisions, fromRev, onChangeRevisions]);

  // Scroll the rendered diff to the target line/quote when jumping from a prior comment
  useEffect(() => {
    if (!jumpRequest || jumpRequest.nonce === lastHandledDiffJumpNonceRef.current) return;
    if (
      !filePath ||
      jumpRequest.filePath !== filePath ||
      diffLoading ||
      !diffData ||
      diffData.path !== filePath
    ) {
      return;
    }

    lastHandledDiffJumpNonceRef.current = jumpRequest.nonce;
    const targetLine = Math.max(1, jumpRequest.startLine);
    const quoteSnippet = jumpRequest.quote?.trim().split(/\r?\n/)[0]?.trim() || "";
    const preferredSide = jumpRequest.side;

    const getSidePenalty = (el: Element): number => {
      if (!preferredSide) return 0;
      const lineType = (el.getAttribute("data-line-type") ?? "").toLowerCase();
      if (!lineType) return 0;
      if (preferredSide === "additions") {
        if (lineType.includes("addition")) return 0;
        if (lineType.includes("deletion")) return 500;
        return 100;
      }
      if (lineType.includes("deletion")) return 0;
      if (lineType.includes("addition")) return 500;
      return 100;
    };

    let rafId = 0;
    let cancelled = false;
    let attempts = 0;
    const MAX_ATTEMPTS = 24;

    const tryScroll = () => {
      if (cancelled) return;
      const container = diffScrollRef.current;
      if (!container) return;

      // @pierre/diffs renders inside an open shadow root under <diffs-container>
      const roots: ParentNode[] = [container];
      const host = container.querySelector("diffs-container");
      if (host && host.shadowRoot) {
        roots.unshift(host.shadowRoot);
      }

      let foundAnyLines = false;
      let targetEl: Element | null = null;
      for (const root of roots) {
        const lineNodes = Array.from(root.querySelectorAll("[data-line]"));
        if (lineNodes.length === 0) continue;
        foundAnyLines = true;

        // Prefer a rendered diff line whose text contains the quoted snippet (closest to targetLine)
        if (quoteSnippet.length >= 4) {
          let bestQuoteEl: Element | null = null;
          let bestQuoteScore = Number.POSITIVE_INFINITY;
          for (const el of lineNodes) {
            const text = el.textContent ?? "";
            if (!text.includes(quoteSnippet)) continue;
            const n = Number(el.getAttribute("data-line"));
            const dist = Number.isFinite(n) ? Math.abs(n - targetLine) : 0;
            const score = dist + getSidePenalty(el);
            if (score < bestQuoteScore) {
              bestQuoteScore = score;
              bestQuoteEl = el;
            }
          }
          if (bestQuoteEl) {
            targetEl = bestQuoteEl;
            break;
          }
        }

        // Fall back to the rendered diff line closest to startLine
        let bestLineEl: Element | null = null;
        let bestScore = Number.POSITIVE_INFINITY;
        for (const el of lineNodes) {
          const n = Number(el.getAttribute("data-line"));
          if (!Number.isFinite(n)) continue;
          const score = Math.abs(n - targetLine) + getSidePenalty(el);
          if (score < bestScore) {
            bestScore = score;
            bestLineEl = el;
          }
        }
        if (bestLineEl) {
          targetEl = bestLineEl;
          break;
        }
      }

      if (!foundAnyLines && attempts < MAX_ATTEMPTS) {
        attempts += 1;
        rafId = window.requestAnimationFrame(tryScroll);
        return;
      }

      if (targetEl && typeof targetEl.scrollIntoView === "function") {
        const sameFile = lastScrolledFileRef.current === filePath;
        lastScrolledFileRef.current = filePath;
        targetEl.scrollIntoView({
          block: "center",
          behavior: sameFile ? "smooth" : "instant",
        });
        if (typeof targetEl.animate === "function") {
          const flashBg =
            theme === "dark"
              ? "rgba(87, 194, 136, 0.28)"
              : "rgba(31, 111, 74, 0.18)";
          targetEl.animate(
            [
              { backgroundColor: flashBg, outline: `1px solid ${flashBg}` },
              { backgroundColor: flashBg, outline: `1px solid ${flashBg}`, offset: 0.35 },
              { backgroundColor: "transparent", outline: "1px solid transparent" },
            ],
            { duration: 1200, easing: "ease-out" },
          );
        }
      }
    };

    rafId = window.requestAnimationFrame(tryScroll);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [jumpRequest, filePath, diffLoading, diffData, theme]);

  const handlePresetLastCommit = useCallback(() => {
    const latest = commitRevisions[0];
    if (!latest) return;
    if (latest.parentId) {
      onChangeRevisions(latest.parentId, latest.id);
    } else if (commitRevisions.length >= 2) {
      onChangeRevisions(commitRevisions[1].id, latest.id);
    }
  }, [commitRevisions, onChangeRevisions]);

  const hasLastCommitPreset =
    isGitRepo &&
    commitRevisions.length >= 1 &&
    (Boolean(commitRevisions[0].parentId) || commitRevisions.length >= 2);

  const hasAnyPreset = snapshotRevId !== null || isGitRepo;

  const openComposerRef = useRef(openComposerForSelection);
  openComposerRef.current = openComposerForSelection;

  const diffOptions = useMemo(
    () => ({
      theme: DIFF_THEMES,
      themeType: theme,
      diffStyle,
      overflow: overflowMode,
      maxLineDiffLength: 10000,
      tokenizeMaxLineLength: 10000,
      hunkSeparators: "line-info" as const,
      enableLineSelection: true,
      enableGutterUtility: true,
      onGutterUtilityClick: (range: SelectedLineRange) => {
        openComposerRef.current(range);
      },
      onLineSelected: (range: SelectedLineRange | null) => {
        setSelectedLines(range);
      },
    }),
    [theme, diffStyle, overflowMode],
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
          <div
            className="tx-diff-annotation tx-diff-composer"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setPendingRange(null);
                setSelectedLines(null);
              }
            }}
          >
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
              data-draft-composer="true"
              className="tx-textarea"
              rows={3}
              placeholder="Add a comment…"
              value={composerBody}
              onChange={(e) => setComposerBody(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleSubmitDiffComment();
                }
              }}
            />
            <div className="tx-comment-popover-footer">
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

  const isLineEndingOnlyChange =
    isIdentical &&
    diffData != null &&
    !diffData.isBinary &&
    diffData.oldContent !== null &&
    diffData.newContent !== null &&
    diffData.oldContent !== diffData.newContent &&
    normalizedDiffOld === normalizedDiffNew;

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

  const compactRangeLabel = `${formatCompactRev(fromRev, revisions)} → ${formatCompactRev(toRev, revisions)}`;

  return (
    <section className="tx-main-pane" aria-label="Diff review">
      <div className="tx-pane-toolbar tx-review-toolbar">
        <div className="tx-pane-file-info">
          {filePath ? (
            <>
              <span className="tx-pane-filepath" title={fileDisplayPath ?? filePath}>
                {fileDisplayPath}
              </span>
              {diffData && (
                <span className={`tx-status-pill tx-status-${diffData.status}`}>
                  {diffData.status}
                </span>
              )}
              {hasUnsavedDraft && !diffData?.isBinary && (
                <span className="tx-badge tx-badge-accent">Unsaved draft</span>
              )}
            </>
          ) : (
            <span className="tx-pane-meta">No changed files</span>
          )}
        </div>

        <div className="tx-pane-controls">
          {selectedLines && !pendingRange && (
            <button
              type="button"
              className="tx-btn tx-btn-primary tx-btn-sm"
              onClick={() => openComposerForSelection(selectedLines)}
            >
              + Comment{" "}
              {selectedLines.start === selectedLines.end
                ? `L${selectedLines.start}`
                : `L${Math.min(selectedLines.start, selectedLines.end)}–${Math.max(selectedLines.start, selectedLines.end)}`}
            </button>
          )}

          <div className="tx-popover-anchor" ref={rangeAnchorRef}>
            <button
              ref={rangeBtnRef}
              type="button"
              className={`tx-chip-btn tx-rev-trigger ${rangeMenuOpen ? "is-active" : ""}`}
              onClick={() => setRangeMenuOpen((open) => !open)}
              aria-expanded={rangeMenuOpen}
              aria-haspopup="dialog"
              title={`Comparing ${compactRangeLabel}. Click to change revision range.`}
            >
              <span className="tx-rev-trigger-label">{compactRangeLabel}</span>
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path
                  d="M3 4.5L6 7.5L9 4.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            {rangeMenuOpen && rangeMenuPos && (
              <div
                className="tx-rev-popover"
                style={{
                  top: rangeMenuPos.top,
                  left: rangeMenuPos.left,
                  maxHeight: rangeMenuPos.maxHeight,
                }}
                role="dialog"
                aria-label="Revision range"
              >
                <div className="tx-popover-section">
                  <label className="tx-popover-label" htmlFor="tx-from-rev">
                    From
                  </label>
                  <select
                    id="tx-from-rev"
                    className="tx-select tx-select-full"
                    value={fromRev}
                    onChange={(e) => onChangeRevisions(e.target.value, toRev)}
                  >
                    {!hasFromRevOption && (
                      <option value={fromRev}>{formatCompactRev(fromRev, revisions)}</option>
                    )}
                    {revisions.map((rev) => (
                      <option key={rev.id} value={rev.id}>
                        {rev.label}
                        {rev.shortHash && !rev.label.includes(rev.shortHash)
                          ? ` (${rev.shortHash})`
                          : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="tx-popover-section">
                  <label className="tx-popover-label" htmlFor="tx-to-rev">
                    To
                  </label>
                  <select
                    id="tx-to-rev"
                    className="tx-select tx-select-full"
                    value={toRev}
                    onChange={(e) => onChangeRevisions(fromRev, e.target.value)}
                  >
                    {!hasToRevOption && (
                      <option value={toRev}>{formatCompactRev(toRev, revisions)}</option>
                    )}
                    {revisions.map((rev) => (
                      <option key={rev.id} value={rev.id}>
                        {rev.label}
                        {rev.shortHash && !rev.label.includes(rev.shortHash)
                          ? ` (${rev.shortHash})`
                          : ""}
                      </option>
                    ))}
                  </select>
                </div>

                {hasAnyPreset && (
                  <div className="tx-popover-section">
                    <span className="tx-popover-label">Presets</span>
                    <div className="tx-rev-popover-presets">
                      {snapshotRevId !== null && (
                        <button
                          type="button"
                          className={`tx-chip-btn ${fromRev === snapshotRevId && toRev === "working" ? "is-active" : ""}`}
                          onClick={() => {
                            handlePresetPriorSession();
                            setRangeMenuOpen(false);
                          }}
                          title="Compare the prior session snapshot against Working tree"
                        >
                          Prior session
                        </button>
                      )}
                      {isGitRepo && (
                        <button
                          type="button"
                          className="tx-chip-btn"
                          onClick={() => {
                            handlePresetUncommitted();
                            setRangeMenuOpen(false);
                          }}
                          title="Compare HEAD against Working tree"
                        >
                          Uncommitted
                        </button>
                      )}
                      {hasLastCommitPreset && (
                        <button
                          type="button"
                          className="tx-chip-btn"
                          onClick={() => {
                            handlePresetLastCommit();
                            setRangeMenuOpen(false);
                          }}
                          title="Compare the latest commit against its parent"
                        >
                          Last commit
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="tx-segmented tx-segmented-sm" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={`tx-seg-btn ${diffStyle === "split" ? "is-active" : ""}`}
              onClick={() => {
                manualDiffStyleRef.current = true;
                setDiffStyle("split");
              }}
            >
              Split
            </button>
            <button
              type="button"
              className={`tx-seg-btn ${diffStyle === "unified" ? "is-active" : ""}`}
              onClick={() => {
                manualDiffStyleRef.current = true;
                setDiffStyle("unified");
              }}
            >
              Unified
            </button>
          </div>

          <button
            type="button"
            className={`tx-chip-btn ${overflowMode === "wrap" ? "is-active" : ""}`}
            onClick={() => setOverflowMode((m) => (m === "scroll" ? "wrap" : "scroll"))}
            title="Toggle soft line wrapping"
          >
            Wrap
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
              Edit
            </button>
          )}
        </div>
      </div>

      <div className="tx-diff-scroll" ref={diffScrollRef}>
        {!filePath ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">No changed files</p>
            <p className="tx-empty-sub">Pick another range or view all files.</p>
          </div>
        ) : diffLoading && !diffData ? (
          <div className="tx-empty-state">
            <p className="tx-empty-sub">Loading diff…</p>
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
              No text diff for <code>{filePath}</code>.
            </p>
          </div>
        ) : !diffData || (effectiveOldContent === null && effectiveNewContent === null) ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">File absent in both revisions</p>
            <p className="tx-empty-sub">
              Not in <code>{formatCompactRev(fromRev, revisions)}</code> or{" "}
              <code>{formatCompactRev(toRev, revisions)}</code>.
            </p>
          </div>
        ) : isIdentical ? (
          <div className="tx-empty-state">
            <p className="tx-empty-title">
              {isLineEndingOnlyChange ? "Only line endings changed (CRLF ↔ LF)" : "No differences"}
            </p>
            <p className="tx-empty-sub">
              {isLineEndingOnlyChange ? (
                <>
                  Line text matches between <code>{formatCompactRev(fromRev, revisions)}</code> and{" "}
                  <code>{formatCompactRev(toRev, revisions)}</code>.
                </>
              ) : (
                <>
                  Unchanged between <code>{formatCompactRev(fromRev, revisions)}</code> and{" "}
                  <code>{formatCompactRev(toRev, revisions)}</code>.
                </>
              )}
            </p>
            <button
              type="button"
              className="tx-btn tx-btn-secondary"
              onClick={() => onEditCurrent(workingPath ?? filePath)}
            >
              Edit current file
            </button>
          </div>
        ) : parsedFileDiff ? (
          <div
            className={`tx-diff-container ${diffLoading && diffData.path !== filePath ? "is-loading" : ""}`}
          >
            <FileDiff
              fileDiff={parsedFileDiff}
              options={diffOptions}
              lineAnnotations={lineAnnotations}
              selectedLines={selectedLines}
              renderAnnotation={renderAnnotation}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
