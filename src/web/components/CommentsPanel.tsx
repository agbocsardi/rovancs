import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentItem,
  PriorCommentItem,
  PriorSessionContext,
} from "../../shared/types.js";
import { formatLineRange, sliceStartSafe } from "../lib/anchors.js";

function getFileBasename(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function formatShortRevBadge(revId: string): string {
  if (revId.startsWith("snapshot:")) return "prior";
  return revId.slice(0, 7);
}

export interface CommentsPanelProps {
  comments: CommentItem[];
  priorSession?: PriorSessionContext;
  selectedFile: string | null;
  activeCommentId: string | null;
  editedFileCount: number;
  generalNote: string;
  onChangeGeneralNote: (note: string) => void;
  onJumpToComment: (comment: CommentItem) => void;
  onJumpToPriorComment?: (item: PriorCommentItem) => void;
  onUpdateComment: (commentId: string, nextBody: string) => void;
  onDeleteComment: (commentId: string) => void;
  collapsed: boolean;
  onCollapse: () => void;
  width: number;
  isOverlay?: boolean;
}

export function CommentsPanel({
  comments,
  priorSession,
  selectedFile,
  activeCommentId,
  editedFileCount,
  generalNote,
  onChangeGeneralNote,
  onJumpToComment,
  onJumpToPriorComment,
  onUpdateComment,
  onDeleteComment,
  collapsed,
  onCollapse,
  width,
  isOverlay = false,
}: CommentsPanelProps) {
  const priorComments = priorSession?.comments ?? [];
  const hasPrior = Boolean(
    priorSession && (priorSession.comments.length > 0 || priorSession.generalNote),
  );

  const [activeTab, setActiveTab] = useState<"notes" | "prior">(() =>
    priorSession && priorSession.comments.length > 0 && comments.length === 0
      ? "prior"
      : "notes",
  );
  const [verifiedIds, setVerifiedIds] = useState<Set<string>>(() => new Set());
  const [filterScope, setFilterScope] = useState<"all" | "current">("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");

  const prevCommentCountRef = useRef(comments.length);
  const prevActiveCommentIdRef = useRef(activeCommentId);
  const prevPriorSessionIdRef = useRef(priorSession?.sessionId);

  // Sync tab & reset local verification checkboxes if a different priorSession loads
  useEffect(() => {
    if (priorSession?.sessionId !== prevPriorSessionIdRef.current) {
      prevPriorSessionIdRef.current = priorSession?.sessionId;
      setVerifiedIds(new Set());
      if (priorSession && priorSession.comments.length > 0 && comments.length === 0) {
        setActiveTab("prior");
      } else if (!hasPrior) {
        setActiveTab("notes");
      }
    } else if (!hasPrior && activeTab === "prior") {
      setActiveTab("notes");
    }
  }, [priorSession, hasPrior, comments.length, activeTab]);

  // Automatically switch to "notes" when a new comment is added or an existing note is selected
  useEffect(() => {
    if (comments.length > prevCommentCountRef.current) {
      setActiveTab("notes");
    }
    prevCommentCountRef.current = comments.length;
  }, [comments.length]);

  useEffect(() => {
    if (activeCommentId && activeCommentId !== prevActiveCommentIdRef.current) {
      setActiveTab("notes");
    }
    prevActiveCommentIdRef.current = activeCommentId;
  }, [activeCommentId]);

  const toggleVerified = (id: string) => {
    setVerifiedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const verifiedCount = useMemo(
    () => priorComments.filter((item) => verifiedIds.has(item.id)).length,
    [priorComments, verifiedIds],
  );

  const visibleComments = useMemo(() => {
    const list =
      filterScope === "current" && selectedFile
        ? comments.filter((c) => c.filePath === selectedFile)
        : comments;
    return [...list].sort((a, b) => {
      if (a.filePath !== b.filePath) return a.filePath.localeCompare(b.filePath);
      return a.anchor.startLine - b.anchor.startLine;
    });
  }, [comments, filterScope, selectedFile]);

  const currentFileCount = useMemo(() => {
    if (!selectedFile) return 0;
    return comments.filter((c) => c.filePath === selectedFile).length;
  }, [comments, selectedFile]);

  const startEditing = (comment: CommentItem) => {
    setEditingId(comment.id);
    setEditingDraft(comment.body);
  };

  const commitEdit = (commentId: string) => {
    const trimmed = editingDraft.trim();
    if (trimmed) {
      onUpdateComment(commentId, trimmed);
    }
    setEditingId(null);
    setEditingDraft("");
  };

  if (collapsed) {
    return null;
  }

  const effectiveTab = hasPrior ? activeTab : "notes";
  const verifiedPct =
    priorComments.length > 0 ? Math.round((verifiedCount / priorComments.length) * 100) : 0;

  return (
    <aside
      className={`tx-sidebar tx-sidebar-right ${isOverlay ? "is-overlay" : ""}`}
      style={isOverlay ? undefined : { width }}
      aria-label="Comments and session summary"
    >
      <div className="tx-sidebar-header">
        {hasPrior ? (
          <div
            className="tx-segmented tx-panel-tabs"
            role="tablist"
            aria-label="Annotations view"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "notes"}
              className={`tx-panel-tab ${effectiveTab === "notes" ? "is-active" : ""}`}
              onClick={() => setActiveTab("notes")}
            >
              Notes <span className="tx-panel-tab-count">({comments.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "prior"}
              className={`tx-panel-tab ${effectiveTab === "prior" ? "is-active" : ""}`}
              onClick={() => setActiveTab("prior")}
            >
              Prior <span className="tx-panel-tab-count">({priorComments.length})</span>
            </button>
          </div>
        ) : (
          <div className="tx-sidebar-title-group">
            <span className="tx-sidebar-title">Notes</span>
            <span className="tx-pill-count">{comments.length}</span>
          </div>
        )}

        <div className="tx-sidebar-actions">
          {!hasPrior && (
            <div className="tx-segmented tx-segmented-sm" role="group" aria-label="Filter comments">
              <button
                type="button"
                className={`tx-seg-btn ${filterScope === "all" ? "is-active" : ""}`}
                onClick={() => setFilterScope("all")}
              >
                All
              </button>
              <button
                type="button"
                className={`tx-seg-btn ${filterScope === "current" ? "is-active" : ""}`}
                onClick={() => setFilterScope("current")}
                disabled={!selectedFile}
                title={`Current file (${currentFileCount})`}
              >
                File
              </button>
            </div>
          )}
          <button
            type="button"
            className="tx-icon-btn"
            onClick={onCollapse}
            title="Collapse annotations panel"
            aria-label="Collapse annotations panel"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M6 3.5L10.5 8L6 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>

      {hasPrior && effectiveTab === "notes" && (
        <div className="tx-comments-subbar">
          <span className="tx-comments-subbar-label">Scope</span>
          <div className="tx-segmented tx-segmented-sm" role="group" aria-label="Filter comments">
            <button
              type="button"
              className={`tx-seg-btn ${filterScope === "all" ? "is-active" : ""}`}
              onClick={() => setFilterScope("all")}
            >
              All
            </button>
            <button
              type="button"
              className={`tx-seg-btn ${filterScope === "current" ? "is-active" : ""}`}
              onClick={() => setFilterScope("current")}
              disabled={!selectedFile}
              title={`Current file (${currentFileCount})`}
            >
              File
            </button>
          </div>
        </div>
      )}

      {hasPrior && effectiveTab === "prior" && priorComments.length > 0 && (
        <div className="tx-prior-progress" aria-live="polite">
          <div className="tx-prior-progress-row">
            <span
              className={`tx-prior-progress-text ${verifiedCount === priorComments.length ? "is-complete" : ""}`}
            >
              {verifiedCount} / {priorComments.length} verified
            </span>
          </div>
          <div className="tx-prior-progress-track" aria-hidden="true">
            <div
              className="tx-prior-progress-fill"
              style={{ width: `${verifiedPct}%` }}
            />
          </div>
        </div>
      )}

      <div className="tx-comments-scroll" role={hasPrior ? "tabpanel" : undefined}>
        {effectiveTab === "prior" && priorSession ? (
          <div className="tx-comments-list">
            {priorSession.generalNote && (
              <div className="tx-prior-general-note">
                <span className="tx-prior-general-note-label">Prior note</span>
                <p className="tx-prior-general-note-body">{priorSession.generalNote}</p>
              </div>
            )}

            {priorComments.length === 0 ? (
              !priorSession.generalNote && (
                <div className="tx-comments-empty">
                  <p className="tx-comments-empty-title">No prior comments</p>
                </div>
              )
            ) : (
              priorComments.map((item) => {
                const isVerified = verifiedIds.has(item.id);
                const basename = getFileBasename(item.filePath);

                return (
                  <article
                    key={item.id}
                    className={`tx-comment-card tx-prior-card ${isVerified ? "is-verified" : ""}`}
                    onClick={() => onJumpToPriorComment?.(item)}
                  >
                    <div className="tx-prior-card-top">
                      <input
                        type="checkbox"
                        className="tx-prior-checkbox"
                        checked={isVerified}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleVerified(item.id)}
                        aria-label={`Mark ${item.refId} as verified`}
                        title={isVerified ? "Mark unverified" : "Mark verified"}
                      />
                      <div className="tx-prior-card-meta">
                        <span className="tx-prior-ref-badge">[{item.refId}]</span>
                        <span className="tx-prior-file" title={item.filePath}>
                          {basename}
                        </span>
                        <span className="tx-comment-lines">{formatLineRange(item.anchor)}</span>
                      </div>
                    </div>

                    {item.anchor.quote && (
                      <blockquote className="tx-comment-card-quote tx-prior-quote">
                        {item.anchor.quote.length > 180
                          ? `${sliceStartSafe(item.anchor.quote, 180)}…`
                          : item.anchor.quote}
                      </blockquote>
                    )}

                    <p className="tx-comment-card-body tx-prior-body">{item.body}</p>

                    {item.agentReply && (
                      <div className="tx-prior-reply">
                        <span className="tx-prior-reply-label">Agent</span>
                        <p className="tx-prior-reply-body">{item.agentReply}</p>
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>
        ) : visibleComments.length === 0 ? (
          <div className="tx-comments-empty">
            <p className="tx-comments-empty-title">
              {filterScope === "current" ? "No notes on this file" : "No notes yet"}
            </p>
          </div>
        ) : (
          <div className="tx-comments-list">
            {visibleComments.map((comment) => {
              const isActive = comment.id === activeCommentId;
              const isEditing = editingId === comment.id;
              const fileLabel = comment.filePath;
              const revBadge =
                comment.anchor.fromRev && comment.anchor.toRev
                  ? `${formatShortRevBadge(comment.anchor.fromRev)}→${formatShortRevBadge(comment.anchor.toRev)}`
                  : null;

              return (
                <article
                  key={comment.id}
                  className={`tx-comment-card ${isActive ? "is-active" : ""}`}
                  onClick={() => {
                    if (!isEditing) onJumpToComment(comment);
                  }}
                >
                  <div className="tx-comment-card-top">
                    <div className="tx-comment-card-meta">
                      <span className="tx-comment-file" title={fileLabel}>
                        {fileLabel}
                      </span>
                      <span className="tx-comment-lines">{formatLineRange(comment.anchor)}</span>
                      {comment.anchor.side && (
                        <span className="tx-comment-side-badge">
                          {comment.anchor.side === "deletions" ? "old" : "new"}
                        </span>
                      )}
                      {revBadge && (
                        <span className="tx-comment-rev-badge" title="Anchored revision range">
                          {revBadge}
                        </span>
                      )}
                    </div>
                    <div className="tx-comment-card-actions" onClick={(e) => e.stopPropagation()}>
                      {!isEditing && (
                        <button
                          type="button"
                          className="tx-mini-btn"
                          onClick={() => startEditing(comment)}
                          title="Edit comment"
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className="tx-mini-btn tx-mini-btn-danger"
                        onClick={() => onDeleteComment(comment.id)}
                        title="Delete comment"
                        aria-label="Delete comment"
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  {comment.anchor.quote && (
                    <blockquote className="tx-comment-card-quote">
                      {comment.anchor.quote.length > 150
                        ? `${sliceStartSafe(comment.anchor.quote, 150)}…`
                        : comment.anchor.quote}
                    </blockquote>
                  )}

                  {isEditing ? (
                    <div
                      className="tx-comment-edit-box"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingId(null);
                        }
                      }}
                    >
                      <textarea
                        className="tx-textarea"
                        rows={3}
                        autoFocus
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            commitEdit(comment.id);
                          }
                        }}
                      />
                      <div className="tx-btn-row tx-comment-edit-actions">
                        <button
                          type="button"
                          className="tx-btn tx-btn-ghost tx-btn-xs"
                          onClick={() => setEditingId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="tx-btn tx-btn-primary tx-btn-xs"
                          disabled={!editingDraft.trim()}
                          onClick={() => commitEdit(comment.id)}
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="tx-comment-card-body">{comment.body}</p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      <div className="tx-general-note-box">
        <label className="tx-general-note-label" htmlFor="tx-general-note">
          Note
        </label>
        <textarea
          id="tx-general-note"
          className="tx-textarea tx-general-note-input"
          rows={3}
          placeholder="General note…"
          value={generalNote}
          onChange={(e) => onChangeGeneralNote(e.target.value)}
        />
        <div className="tx-summary-footer">
          <span>
            {editedFileCount} edited file{editedFileCount === 1 ? "" : "s"} · {comments.length}{" "}
            comment{comments.length === 1 ? "" : "s"}
          </span>
        </div>
      </div>
    </aside>
  );
}
