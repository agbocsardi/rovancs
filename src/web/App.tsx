import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentAnchor,
  CommentItem,
  DiffFileResponse,
  DocumentState,
  FinishFileEdit,
  SessionInitPayload,
  SessionMode,
  SessionResult,
  TreeFileEntry,
} from "../shared/types.js";
import {
  fetchFile,
  fetchFileDiff,
  fetchRevisionDiffSummary,
  fetchSession,
  finishSession,
} from "./api.js";
import { buildSpanAnchor, relocateSpanInText, resolveFinalCommentAnchors } from "./lib/anchors.js";
import { FileTreePanel } from "./components/FileTreePanel.js";
import { DocumentEditor } from "./components/DocumentEditor.js";
import { DiffReview } from "./components/DiffReview.js";
import { CommentsPanel } from "./components/CommentsPanel.js";
import { FinishSummary } from "./components/FinishSummary.js";

function getInitialTheme(): "dark" | "light" {
  try {
    const saved = localStorage.getItem("texnotator:theme");
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // ignore storage errors
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

function makeCommentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `c_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(getInitialTheme);
  const [session, setSession] = useState<SessionInitPayload | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const [mode, setMode] = useState<SessionMode>("edit");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // Loaded files & in-memory drafts
  const [baseContents, setBaseContents] = useState<Map<string, string>>(() => new Map());
  const [draftContents, setDraftContents] = useState<Map<string, string>>(() => new Map());
  const [loadingFilePath, setLoadingFilePath] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);

  // Review mode revision & diff state
  const [fromRev, setFromRev] = useState<string>("HEAD");
  const [toRev, setToRev] = useState<string>("working");
  const [reviewFiles, setReviewFiles] = useState<TreeFileEntry[]>([]);
  const [reviewShowAllFiles, setReviewShowAllFiles] = useState(false);
  const [diffData, setDiffData] = useState<DiffFileResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Comments & general note
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [jumpRequest, setJumpRequest] = useState<{ commentId: string; nonce: number } | null>(null);
  const [generalNote, setGeneralNote] = useState("");

  // Submission / finish state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sessionResult, setSessionResult] = useState<SessionResult | null>(null);

  const baseContentsRef = useRef(baseContents);
  baseContentsRef.current = baseContents;
  const draftContentsRef = useRef(draftContents);
  draftContentsRef.current = draftContents;
  const fileLoadSeqRef = useRef(0);

  // Apply theme attribute to root html element
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("texnotator:theme", theme);
    } catch {
      // ignore
    }
  }, [theme]);

  // Initial session load
  useEffect(() => {
    let cancelled = false;
    fetchSession()
      .then((payload) => {
        if (cancelled) return;
        setSession(payload);
        setMode(payload.isGitRepo ? payload.mode : "edit");
        setFromRev(payload.defaultFromRev);
        setToRev(payload.defaultToRev);
        const first = payload.initialFile ?? payload.targetFiles[0] ?? payload.files[0]?.path ?? null;
        setSelectedFile(first);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSessionError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load file contents when selectedFile changes (in Edit mode, or pre-cache if needed)
  const ensureFileLoaded = useCallback(async (filePath: string): Promise<DocumentState | null> => {
    const seq = ++fileLoadSeqRef.current;

    if (baseContentsRef.current.has(filePath)) {
      setFileError(null);
      setLoadingFilePath(null);
      return {
        path: filePath,
        baseContent: baseContentsRef.current.get(filePath)!,
        currentContent: draftContentsRef.current.get(filePath) ?? baseContentsRef.current.get(filePath)!,
        existsOnDisk: true,
      };
    }

    setLoadingFilePath(filePath);
    setFileError(null);
    try {
      const doc = await fetchFile(filePath);
      setBaseContents((prev) => {
        if (prev.has(filePath)) return prev;
        const next = new Map(prev);
        next.set(filePath, doc.baseContent);
        baseContentsRef.current = next;
        return next;
      });
      setDraftContents((prev) => {
        if (prev.has(filePath)) return prev;
        const next = new Map(prev);
        next.set(filePath, doc.currentContent);
        draftContentsRef.current = next;
        return next;
      });
      return doc;
    } catch (err: unknown) {
      if (fileLoadSeqRef.current === seq) {
        setFileError(err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      if (fileLoadSeqRef.current === seq) {
        setLoadingFilePath((curr) => (curr === filePath ? null : curr));
      }
    }
  }, []);

  useEffect(() => {
    if (mode === "edit" && selectedFile) {
      void ensureFileLoaded(selectedFile);
    }
  }, [mode, selectedFile, ensureFileLoaded]);

  // Fetch changed files when revision range changes (or when entering review mode)
  useEffect(() => {
    if (!session || !session.isGitRepo) return;
    let cancelled = false;
    fetchRevisionDiffSummary(fromRev, toRev)
      .then((summary) => {
        if (cancelled) return;
        setReviewFiles(summary.files);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDiffError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [session, fromRev, toRev]);

  // Ensure selected file in review mode makes sense when switching revisions
  useEffect(() => {
    if (mode !== "review" || reviewShowAllFiles) return;
    if (reviewFiles.length === 0) return;
    if (!selectedFile || !reviewFiles.some((f) => f.path === selectedFile)) {
      setSelectedFile(reviewFiles[0].path);
    }
  }, [mode, reviewShowAllFiles, reviewFiles, selectedFile]);

  const effectiveReviewFile = useMemo(() => {
    if (mode !== "review") return null;
    if (!reviewShowAllFiles) {
      if (reviewFiles.length === 0) return null;
      if (!selectedFile || !reviewFiles.some((f) => f.path === selectedFile)) return null;
    }
    return selectedFile;
  }, [mode, reviewShowAllFiles, reviewFiles, selectedFile]);

  // Fetch file diff in Review mode
  useEffect(() => {
    if (mode !== "review" || !effectiveReviewFile) {
      setDiffData(null);
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);

    fetchFileDiff(effectiveReviewFile, fromRev, toRev)
      .then((res) => {
        if (cancelled) return;
        setDiffData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDiffError(err instanceof Error ? err.message : String(err));
        setDiffData(null);
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [mode, effectiveReviewFile, fromRev, toRev]);

  const dirtyFiles = useMemo(() => {
    const set = new Set<string>();
    for (const [path, draft] of draftContents.entries()) {
      const base = baseContents.get(path);
      if (base !== undefined && draft !== base) {
        set.add(path);
      }
    }
    return set;
  }, [draftContents, baseContents]);

  const commentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of comments) {
      counts.set(c.filePath, (counts.get(c.filePath) ?? 0) + 1);
    }
    return counts;
  }, [comments]);

  const hasUnsavedWork = dirtyFiles.size > 0 || comments.length > 0 || generalNote.trim().length > 0;

  useEffect(() => {
    if (sessionResult) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedWork) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedWork, sessionResult]);

  const handleChangeContent = useCallback((filePath: string, nextContent: string) => {
    if (draftContentsRef.current.get(filePath) === nextContent) return;
    const synced = new Map(draftContentsRef.current);
    synced.set(filePath, nextContent);
    draftContentsRef.current = synced;
    setDraftContents((prev) => {
      if (prev.get(filePath) === nextContent) return prev;
      const next = new Map(prev);
      next.set(filePath, nextContent);
      return next;
    });
  }, []);

  const handleSyncAnchors = useCallback(
    (filePath: string, updates: { id: string; from: number; to: number }[], nextDoc: string) => {
      if (updates.length === 0) return;
      const byId = new Map(updates.map((u) => [u.id, u]));
      setComments((prev) => {
        let changed = false;
        const next = prev.map((c) => {
          if (c.filePath !== filePath || c.anchor.kind !== "span") return c;
          const upd = byId.get(c.id);
          if (!upd) return c;
          const recomputed = buildSpanAnchor(nextDoc, upd.from, upd.to);
          if (
            c.anchor.from === recomputed.from &&
            c.anchor.to === recomputed.to &&
            c.anchor.startLine === recomputed.startLine &&
            c.anchor.endLine === recomputed.endLine &&
            c.anchor.quote === recomputed.quote &&
            c.anchor.contextBefore === recomputed.contextBefore &&
            c.anchor.contextAfter === recomputed.contextAfter
          ) {
            return c;
          }
          changed = true;
          return {
            ...c,
            anchor: {
              ...c.anchor,
              ...recomputed,
            },
          };
        });
        return changed ? next : prev;
      });
    },
    [],
  );

  const handleResetFileDraft = useCallback((filePath: string) => {
    const base = baseContentsRef.current.get(filePath);
    if (base === undefined) return;
    const synced = new Map(draftContentsRef.current);
    synced.set(filePath, base);
    draftContentsRef.current = synced;
    setDraftContents((prev) => {
      const next = new Map(prev);
      next.set(filePath, base);
      return next;
    });
    setComments((prev) => {
      let changed = false;
      const next = prev.map((c) => {
        if (c.filePath !== filePath || c.anchor.kind !== "span") return c;
        const relocated = relocateSpanInText(base, c.anchor);
        const recomputed = buildSpanAnchor(base, relocated.from, relocated.to);
        if (
          c.anchor.from === recomputed.from &&
          c.anchor.to === recomputed.to &&
          c.anchor.startLine === recomputed.startLine &&
          c.anchor.endLine === recomputed.endLine &&
          c.anchor.quote === recomputed.quote &&
          c.anchor.contextBefore === recomputed.contextBefore &&
          c.anchor.contextAfter === recomputed.contextAfter
        ) {
          return c;
        }
        changed = true;
        return {
          ...c,
          anchor: {
            ...c.anchor,
            ...recomputed,
          },
        };
      });
      return changed ? next : prev;
    });
  }, []);

  const handleAddComment = useCallback(
    (filePath: string, body: string, anchor: CommentAnchor) => {
      const item: CommentItem = {
        id: makeCommentId(),
        filePath,
        body,
        anchor,
        createdAt: new Date().toISOString(),
      };
      setComments((prev) => [...prev, item]);
      setActiveCommentId(item.id);
    },
    [],
  );

  const handleUpdateComment = useCallback((commentId: string, nextBody: string) => {
    setComments((prev) => prev.map((c) => (c.id === commentId ? { ...c, body: nextBody } : c)));
  }, []);

  const handleDeleteComment = useCallback((commentId: string) => {
    setComments((prev) => prev.filter((c) => c.id !== commentId));
    setActiveCommentId((curr) => (curr === commentId ? null : curr));
  }, []);

  const reviewFilesRef = useRef(reviewFiles);
  reviewFilesRef.current = reviewFiles;

  const handleJumpToComment = useCallback(
    (comment: CommentItem) => {
      setActiveCommentId(comment.id);
      setSelectedFile(comment.filePath);
      if (comment.anchor.kind === "span") {
        setMode("edit");
        setJumpRequest((prev) => ({
          commentId: comment.id,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      } else {
        setMode("review");
        if (comment.anchor.fromRev && comment.anchor.toRev) {
          setFromRev(comment.anchor.fromRev);
          setToRev(comment.anchor.toRev);
        }
        if (!reviewFilesRef.current.some((f) => f.path === comment.filePath)) {
          setReviewShowAllFiles(true);
        }
      }
    },
    [],
  );

  const handleEditCurrentFromReview = useCallback((filePath: string) => {
    setSelectedFile(filePath);
    setMode("edit");
  }, []);

  const handleFinish = useCallback(
    async (action: "finish" | "cancel") => {
      if (submitting || sessionResult) return;
      setSubmitting(true);
      setSubmitError(null);

      try {
        const edits: FinishFileEdit[] = [];
        if (action === "finish") {
          for (const [filePath, draft] of draftContentsRef.current.entries()) {
            const base = baseContentsRef.current.get(filePath);
            if (base !== undefined && draft !== base) {
              edits.push({ path: filePath, content: draft });
            }
          }
        }

        const finalComments =
          action === "finish"
            ? resolveFinalCommentAnchors(comments, (path) => draftContentsRef.current.get(path))
            : [];

        const response = await finishSession({
          action,
          generalNote: action === "finish" && generalNote.trim() ? generalNote.trim() : undefined,
          edits,
          comments: finalComments,
        });

        setSessionResult(response.result);
      } catch (err: unknown) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [submitting, sessionResult, comments, generalNote],
  );

  // Global Cmd+Enter to finish when focus is not inside a textarea/input/editor composer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "TEXTAREA" ||
            target.tagName === "INPUT" ||
            target.closest(".cm-editor") != null)
        ) {
          return;
        }
        e.preventDefault();
        void handleFinish("finish");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleFinish]);

  // Tree entries to display depending on mode & toggle
  const sidebarEntries = useMemo<TreeFileEntry[]>(() => {
    if (!session) return [];
    if (mode === "edit" || reviewShowAllFiles) {
      return session.files;
    }
    return reviewFiles;
  }, [session, mode, reviewShowAllFiles, reviewFiles]);

  if (sessionError) {
    return (
      <div className="tx-boot-screen">
        <div className="tx-boot-card">
          <h1>Unable to connect to texnotator</h1>
          <p>{sessionError}</p>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="tx-boot-screen">
        <div className="tx-boot-card">
          <p className="tx-muted-hint">Loading workspace…</p>
        </div>
      </div>
    );
  }

  const activeBase = selectedFile ? baseContents.get(selectedFile) : undefined;
  const activeDraft = selectedFile ? draftContents.get(selectedFile) : undefined;

  return (
    <div className="tx-shell">
      <header className="tx-topbar">
        <div className="tx-topbar-left">
          {sidebarCollapsed && (
            <button
              type="button"
              className="tx-icon-btn"
              onClick={() => setSidebarCollapsed(false)}
              title="Expand file sidebar"
              aria-label="Expand file sidebar"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M6 3.5L10.5 8L6 12.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          <div className="tx-brand">
            <span className="tx-brand-mark" aria-hidden="true">
              §
            </span>
            <span className="tx-brand-name">texnotator</span>
          </div>
          <span className="tx-topbar-sep" aria-hidden="true">
            /
          </span>
          <span className="tx-workspace-name" title={session.workspaceRoot}>
            {session.workspaceName}
          </span>
        </div>

        <nav className="tx-mode-tabs" aria-label="Workflow mode">
          <button
            type="button"
            className={`tx-mode-tab ${mode === "edit" ? "is-active" : ""}`}
            onClick={() => setMode("edit")}
          >
            Edit
            {dirtyFiles.size > 0 && <span className="tx-tab-badge">{dirtyFiles.size}</span>}
          </button>
          <button
            type="button"
            className={`tx-mode-tab ${mode === "review" ? "is-active" : ""}`}
            disabled={!session.isGitRepo}
            onClick={() => {
              if (session.isGitRepo) setMode("review");
            }}
            title={
              session.isGitRepo
                ? "Review git revisions and diffs"
                : "Git repository required for revision history"
            }
          >
            Review
            {session.isGitRepo && reviewFiles.length > 0 && (
              <span className="tx-tab-badge tx-tab-badge-neutral">{reviewFiles.length}</span>
            )}
          </button>
        </nav>

        <div className="tx-topbar-right">
          {submitError && (
            <span className="tx-topbar-error" title={submitError}>
              {submitError}
            </span>
          )}
          <button
            type="button"
            className="tx-icon-btn tx-theme-btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "dark" ? (
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M13.2 10.2A5.5 5.5 0 015.8 2.8a5.5 5.5 0 107.4 7.4z"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>

          <button
            type="button"
            className="tx-btn tx-btn-ghost"
            disabled={submitting}
            onClick={() => void handleFinish("cancel")}
          >
            Cancel
          </button>
          <button
            type="button"
            className="tx-btn tx-btn-primary"
            disabled={submitting}
            onClick={() => void handleFinish("finish")}
            title="Finish session and send edits + comments to agent"
          >
            {submitting ? "Sending…" : "Finish & Send to Agent"}
          </button>
        </div>
      </header>

      <div className="tx-workspace">
        <FileTreePanel
          mode={mode}
          workspaceName={session.workspaceName}
          entries={sidebarEntries}
          selectedFile={selectedFile}
          dirtyFiles={dirtyFiles}
          commentCounts={commentCounts}
          reviewShowAllFiles={reviewShowAllFiles}
          onToggleReviewShowAllFiles={setReviewShowAllFiles}
          onSelectFile={(path) => setSelectedFile(path)}
          theme={theme}
          collapsed={sidebarCollapsed}
          onCollapse={() => setSidebarCollapsed(true)}
        />

        <main className="tx-center">
          {mode === "edit" ? (
            !selectedFile ? (
              <div className="tx-empty-state">
                <p className="tx-empty-title">Select a file to begin editing</p>
                <p className="tx-empty-sub">
                  Choose any file from the left sidebar to edit prose, LaTeX, Markdown, or code.
                </p>
              </div>
            ) : fileError && activeDraft === undefined ? (
              <div className="tx-empty-state">
                <p className="tx-empty-title">Could not open {selectedFile}</p>
                <p className="tx-empty-sub">{fileError}</p>
              </div>
            ) : activeDraft === undefined || activeBase === undefined || loadingFilePath === selectedFile ? (
              <div className="tx-empty-state">
                <p className="tx-empty-sub">Opening {selectedFile}…</p>
              </div>
            ) : (
              <DocumentEditor
                filePath={selectedFile}
                baseContent={activeBase}
                content={activeDraft}
                comments={comments}
                activeCommentId={activeCommentId}
                jumpRequest={jumpRequest}
                theme={theme}
                onChangeContent={handleChangeContent}
                onSyncAnchors={handleSyncAnchors}
                onAddComment={handleAddComment}
                onSelectComment={setActiveCommentId}
                onResetFileDraft={handleResetFileDraft}
              />
            )
          ) : (
            <DiffReview
              filePath={effectiveReviewFile}
              fromRev={fromRev}
              toRev={toRev}
              revisions={session.revisions}
              diffData={diffData}
              diffLoading={diffLoading}
              diffError={diffError}
              draftContent={effectiveReviewFile ? draftContents.get(effectiveReviewFile) : undefined}
              comments={comments}
              activeCommentId={activeCommentId}
              theme={theme}
              onChangeRevisions={(nextFrom, nextTo) => {
                setFromRev(nextFrom);
                setToRev(nextTo);
              }}
              onAddComment={handleAddComment}
              onDeleteComment={handleDeleteComment}
              onSelectComment={setActiveCommentId}
              onEditCurrent={handleEditCurrentFromReview}
            />
          )}
        </main>

        <CommentsPanel
          comments={comments}
          selectedFile={selectedFile}
          activeCommentId={activeCommentId}
          editedFileCount={dirtyFiles.size}
          generalNote={generalNote}
          onChangeGeneralNote={setGeneralNote}
          onJumpToComment={handleJumpToComment}
          onUpdateComment={handleUpdateComment}
          onDeleteComment={handleDeleteComment}
        />
      </div>

      {sessionResult && <FinishSummary result={sessionResult} />}
    </div>
  );
}
