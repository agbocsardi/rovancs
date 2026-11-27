import { useMemo, useState } from "react";
import type { CommentItem } from "../../shared/types.js";
import { formatLineRange, sliceStartSafe } from "../lib/anchors.js";

export interface CommentsPanelProps {
  comments: CommentItem[];
  selectedFile: string | null;
  activeCommentId: string | null;
  editedFileCount: number;
  generalNote: string;
  onChangeGeneralNote: (note: string) => void;
  onJumpToComment: (comment: CommentItem) => void;
  onUpdateComment: (commentId: string, nextBody: string) => void;
  onDeleteComment: (commentId: string) => void;
  autoClose: boolean;
  onToggleAutoClose: (next: boolean) => void;
  collapsed: boolean;
  onCollapse: () => void;
  width: number;
}

export function CommentsPanel({
  comments,
  selectedFile,
  activeCommentId,
  editedFileCount,
  generalNote,
  onChangeGeneralNote,
  onJumpToComment,
  onUpdateComment,
  onDeleteComment,
  autoClose,
  onToggleAutoClose,
  collapsed,
  onCollapse,
  width,
}: CommentsPanelProps) {
  const [filterScope, setFilterScope] = useState<"all" | "current">("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");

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

  return (
    <aside
      className="tx-sidebar tx-sidebar-right"
      style={{ width }}
      aria-label="Comments and session summary"
    >
      <div className="tx-sidebar-header">
        <div className="tx-sidebar-title-group">
          <span className="tx-sidebar-title">Annotations</span>
          <span className="tx-pill-count">{comments.length}</span>
        </div>
        <div className="tx-sidebar-actions">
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
            >
              File ({currentFileCount})
            </button>
          </div>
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

      <div className="tx-comments-scroll">
        {visibleComments.length === 0 ? (
          <div className="tx-comments-empty">
            <p className="tx-comments-empty-title">No annotations yet</p>
            <p className="tx-comments-empty-sub">
              {filterScope === "current" && comments.length > 0
                ? "No comments on the active file. Switch to All to view comments on other files."
                : "Select a passage in the editor or click a line gutter in diff review to leave feedback for the agent."}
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
                  ? `${comment.anchor.fromRev.slice(0, 7)}→${comment.anchor.toRev.slice(0, 7)}`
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
                    <div className="tx-comment-edit-box" onClick={(e) => e.stopPropagation()}>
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
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingId(null);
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
          General note for agent
        </label>
        <textarea
          id="tx-general-note"
          className="tx-textarea tx-general-note-input"
          rows={3}
          placeholder="Optional overall instructions, tone notes, or next steps…"
          value={generalNote}
          onChange={(e) => onChangeGeneralNote(e.target.value)}
        />
        <div className="tx-summary-footer">
          <span>
            {editedFileCount} edited file{editedFileCount === 1 ? "" : "s"} · {comments.length}{" "}
            comment{comments.length === 1 ? "" : "s"}
          </span>
        </div>
        <label className="tx-autoclose-toggle">
          <input
            type="checkbox"
            checked={autoClose}
            onChange={(e) => onToggleAutoClose(e.target.checked)}
          />
          <span>Auto-close tab on finish / cancel</span>
        </label>
      </div>
    </aside>
  );
}
