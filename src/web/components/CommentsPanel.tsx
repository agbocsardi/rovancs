import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentItem,
  PriorCommentItem,
  PriorCommentSite,
  PriorSessionContext,
} from "../../shared/types.js";
import { formatLineRange, sliceStartSafe } from "../lib/anchors.js";

function getFileBasename(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function formatSiteLineRange(site: PriorCommentSite): string {
  return site.startLine === site.endLine
    ? `L${site.startLine}`
    : `L${site.startLine}–L${site.endLine}`;
}

function formatShortRevBadge(revId: string): string {
  if (revId.startsWith("snapshot:")) return "prior";
  return revId.slice(0, 7);
}

export interface CommentsPanelProps {
  comments: CommentItem[];
  priorSession?: PriorSessionContext;
  verifiedPriorIds: ReadonlySet<string>;
  onToggleVerifiedPrior: (id: string) => void;
  selectedFile: string | null;
  activeCommentId: string | null;
  editedFileCount: number;
  generalNote: string;
  onChangeGeneralNote: (note: string) => void;
  onJumpToComment: (comment: CommentItem) => void;
  onJumpToPriorComment?: (item: PriorCommentItem, site?: PriorCommentSite) => void;
  onUpdateComment: (commentId: string, nextBody: string) => void;
  onDeleteComment: (commentId: string) => void;
  onDirtyInlineEditChange?: (dirty: boolean) => void;
  collapsed: boolean;
  onCollapse: () => void;
  width: number;
  isOverlay?: boolean;
}

export function CommentsPanel({
  comments,
  priorSession,
  verifiedPriorIds,
  onToggleVerifiedPrior,
  selectedFile,
  activeCommentId,
  editedFileCount,
  generalNote,
  onChangeGeneralNote,
  onJumpToComment,
  onJumpToPriorComment,
  onUpdateComment,
  onDeleteComment,
  onDirtyInlineEditChange,
  collapsed,
  onCollapse,
  width,
  isOverlay = false,
}: CommentsPanelProps) {
  const priorComments = priorSession?.comments ?? [];
  const hasPrior = Boolean(
    priorSession && (priorSession.comments.length > 0 || priorSession.generalNote),
  );

  const [activeTab, setActiveTab] = useState<"notes" | "open" | "verified">(() =>
    priorSession && priorSession.comments.length > 0 && comments.length === 0
      ? "open"
      : "notes",
  );
  const [filterScope, setFilterScope] = useState<"all" | "current">("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [activePriorId, setActivePriorId] = useState<string | null>(null);
  const [siteIndexByPriorId, setSiteIndexByPriorId] = useState<Record<string, number>>({});

  useEffect(() => {
    if (editingId === null) {
      onDirtyInlineEditChange?.(false);
      return;
    }
    const target = comments.find((c) => c.id === editingId);
    const trimmed = editingDraft.trim();
    const isDirty = Boolean(
      target && trimmed.length > 0 && trimmed !== target.body.trim(),
    );
    onDirtyInlineEditChange?.(isDirty);
  }, [editingId, editingDraft, comments, onDirtyInlineEditChange]);

  useEffect(() => {
    return () => {
      onDirtyInlineEditChange?.(false);
    };
  }, [onDirtyInlineEditChange]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevCommentCountRef = useRef(comments.length);
  const prevActiveCommentIdRef = useRef(activeCommentId);
  const prevPriorSessionIdRef = useRef(priorSession?.sessionId);

  // Sync tab if a different priorSession loads
  useEffect(() => {
    if (priorSession?.sessionId !== prevPriorSessionIdRef.current) {
      prevPriorSessionIdRef.current = priorSession?.sessionId;
      setActivePriorId(null);
      setSiteIndexByPriorId({});
      if (priorSession && priorSession.comments.length > 0 && comments.length === 0) {
        setActiveTab("open");
      } else if (!hasPrior) {
        setActiveTab("notes");
      }
    } else if (!hasPrior && activeTab !== "notes") {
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

  const effectiveTab: "notes" | "open" | "verified" = hasPrior ? activeTab : "notes";

  // Reset scroll to the top when switching tabs so Open always starts at the first unverified item
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [effectiveTab]);

  const toggleVerified = onToggleVerifiedPrior;
  const verifiedIds = verifiedPriorIds;

  const openPriorComments = useMemo(
    () => priorComments.filter((item) => !verifiedIds.has(item.id)),
    [priorComments, verifiedIds],
  );

  const verifiedPriorComments = useMemo(
    () => priorComments.filter((item) => verifiedIds.has(item.id)),
    [priorComments, verifiedIds],
  );

  const verifiedCount = verifiedPriorComments.length;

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

  const jumpToPriorSite = (item: PriorCommentItem, requestedIdx?: number) => {
    const sites =
      item.appliedSites && item.appliedSites.length > 1 ? item.appliedSites : null;
    setActivePriorId(item.id);
    if (!sites) {
      onJumpToPriorComment?.(item);
      return;
    }
    const rawIdx = requestedIdx ?? siteIndexByPriorId[item.id] ?? 0;
    const nextIdx = ((rawIdx % sites.length) + sites.length) % sites.length;
    setSiteIndexByPriorId((prev) =>
      prev[item.id] === nextIdx ? prev : { ...prev, [item.id]: nextIdx },
    );
    onJumpToPriorComment?.(item, sites[nextIdx]);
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

  const verifiedPct =
    priorComments.length > 0 ? Math.round((verifiedCount / priorComments.length) * 100) : 0;
  const visiblePriorComments =
    effectiveTab === "verified" ? verifiedPriorComments : openPriorComments;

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
              aria-label={`Notes (${comments.length})`}
              title="Notes in this session"
              className={`tx-panel-tab ${effectiveTab === "notes" ? "is-active" : ""}`}
              onClick={() => setActiveTab("notes")}
            >
              Notes <span className="tx-panel-tab-count">{comments.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "open"}
              aria-label={`Open prior comments (${openPriorComments.length})`}
              title="Unverified prior comments"
              className={`tx-panel-tab ${effectiveTab === "open" ? "is-active" : ""}`}
              onClick={() => setActiveTab("open")}
            >
              Open <span className="tx-panel-tab-count">{openPriorComments.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "verified"}
              aria-label={`Verified prior comments (${verifiedPriorComments.length})`}
              title="Verified prior comments"
              className={`tx-panel-tab ${effectiveTab === "verified" ? "is-active" : ""}`}
              onClick={() => setActiveTab("verified")}
            >
              <span aria-hidden="true">✓</span>{" "}
              <span className="tx-panel-tab-count">{verifiedPriorComments.length}</span>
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

      {hasPrior && effectiveTab !== "notes" && priorComments.length > 0 && (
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

      <div
        ref={scrollRef}
        tabIndex={-1}
        className="tx-comments-scroll"
        role={hasPrior ? "tabpanel" : undefined}
      >
        {effectiveTab !== "notes" && priorSession ? (
          <div className="tx-comments-list">
            {effectiveTab === "open" && priorSession.generalNote && (
              <div className="tx-prior-general-note">
                <span className="tx-prior-general-note-label">Prior note</span>
                <p className="tx-prior-general-note-body">{priorSession.generalNote}</p>
              </div>
            )}

            {visiblePriorComments.length === 0 ? (
              !(effectiveTab === "open" && priorComments.length === 0 && priorSession.generalNote) && (
                <div className="tx-comments-empty">
                  <p className="tx-comments-empty-title">
                    {effectiveTab === "verified"
                      ? "No verified comments yet"
                      : priorComments.length === 0
                        ? "No prior comments"
                        : "All prior comments verified"}
                  </p>
                </div>
              )
            ) : (
              visiblePriorComments.map((item) => {
                const isVerified = verifiedIds.has(item.id);
                const isActivePrior = activePriorId === item.id;
                const basename = getFileBasename(item.filePath);
                const sites =
                  item.appliedSites && item.appliedSites.length > 1
                    ? item.appliedSites
                    : null;
                const storedIdx = siteIndexByPriorId[item.id] ?? 0;
                const currentSiteIdx = sites
                  ? Math.min(Math.max(0, storedIdx), sites.length - 1)
                  : 0;
                const currentSite = sites ? sites[currentSiteIdx]! : null;

                return (
                  <article
                    key={item.id}
                    className={`tx-comment-card tx-prior-card ${isVerified ? "is-verified" : ""} ${isActivePrior ? "is-active" : ""}`}
                    onClick={() => jumpToPriorSite(item)}
                  >
                    <div className="tx-prior-card-top">
                      <input
                        type="checkbox"
                        className="tx-prior-checkbox"
                        checked={isVerified}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const checkboxes = scrollRef.current
                            ? Array.from(
                                scrollRef.current.querySelectorAll<HTMLInputElement>(
                                  ".tx-prior-checkbox",
                                ),
                              )
                            : [];
                          const idx = checkboxes.indexOf(e.currentTarget);
                          const nextTarget = checkboxes[idx + 1] ?? checkboxes[idx - 1] ?? null;
                          toggleVerified(item.id);
                          window.requestAnimationFrame(() => {
                            if (nextTarget && nextTarget.isConnected) {
                              nextTarget.focus();
                            } else {
                              scrollRef.current?.focus();
                            }
                          });
                        }}
                        aria-label={
                          isVerified
                            ? `Mark ${item.refId} as unverified`
                            : `Mark ${item.refId} as verified`
                        }
                        title={isVerified ? "Move back to Open" : "Mark verified"}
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

                    {(item.agentReply || (sites && currentSite)) && (
                      <div className="tx-prior-reply">
                        <span className="tx-prior-reply-label">Agent</span>
                        {item.agentReply && (
                          <p className="tx-prior-reply-body">{item.agentReply}</p>
                        )}
                        {sites && currentSite && (
                          <div
                            className="tx-prior-sites"
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowLeft") {
                                e.preventDefault();
                                e.stopPropagation();
                                jumpToPriorSite(item, currentSiteIdx - 1);
                              } else if (e.key === "ArrowRight") {
                                e.preventDefault();
                                e.stopPropagation();
                                jumpToPriorSite(item, currentSiteIdx + 1);
                              }
                            }}
                          >
                            <div
                              className="tx-prior-stepper"
                              role="group"
                              aria-label={`Edit occurrences for ${item.refId}`}
                            >
                              <button
                                type="button"
                                className="tx-prior-step-btn"
                                onClick={() => jumpToPriorSite(item, currentSiteIdx - 1)}
                                title="Previous occurrence (←)"
                                aria-label={`Previous occurrence for ${item.refId}`}
                              >
                                ‹
                              </button>
                              <span className="tx-prior-step-count" aria-live="polite">
                                {currentSiteIdx + 1} / {sites.length}
                              </span>
                              <button
                                type="button"
                                className="tx-prior-step-btn"
                                onClick={() => jumpToPriorSite(item, currentSiteIdx + 1)}
                                title="Next occurrence (→)"
                                aria-label={`Next occurrence for ${item.refId}`}
                              >
                                ›
                              </button>
                            </div>
                            <button
                              type="button"
                              className="tx-prior-site-loc"
                              onClick={() => jumpToPriorSite(item, currentSiteIdx)}
                              title={
                                currentSite.isOriginal
                                  ? `Original comment location: ${currentSite.filePath} ${formatSiteLineRange(currentSite)}`
                                  : `${currentSite.filePath} ${formatSiteLineRange(currentSite)}`
                              }
                            >
                              {currentSite.isOriginal ? (
                                <span className="tx-prior-site-origin">origin</span>
                              ) : currentSite.filePath !== item.filePath ? (
                                <span className="tx-prior-site-file">
                                  {getFileBasename(currentSite.filePath)}
                                </span>
                              ) : null}
                              <span className="tx-prior-site-line">
                                {formatSiteLineRange(currentSite)}
                              </span>
                            </button>
                          </div>
                        )}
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
