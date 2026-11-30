import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentAnchor,
  CommentItem,
  DiffFileResponse,
  DocumentState,
  FinishFileEdit,
  SessionFinishAction,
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
  saveDrafts,
} from "./api.js";
import {
  applyLineEnding,
  buildSpanAnchor,
  detectLineEnding,
  normalizeLineEndings,
  relocateSpanInText,
  resolveFinalCommentAnchors,
} from "./lib/anchors.js";
import { FileTreePanel } from "./components/FileTreePanel.js";
import { DocumentEditor } from "./components/DocumentEditor.js";
import { DiffReview } from "./components/DiffReview.js";
import { CommentsPanel } from "./components/CommentsPanel.js";
import { FinishSummary } from "./components/FinishSummary.js";

function getInitialTheme(): "dark" | "light" {
  try {
    const saved = localStorage.getItem("rovancs.theme");
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // ignore storage errors
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

type CodeFontId = "sans-mono" | "libertinus-mono" | "courier-prime";

const CODE_FONT_OPTIONS: ReadonlyArray<{ id: CodeFontId; label: string }> = [
  { id: "sans-mono", label: "Sans Mono" },
  { id: "libertinus-mono", label: "Libertinus Mono" },
  { id: "courier-prime", label: "Courier Prime" },
];

function getInitialCodeFont(): CodeFontId {
  try {
    const saved = localStorage.getItem("rovancs.codeFont");
    if (saved === "sans-mono" || saved === "libertinus-mono" || saved === "courier-prime") {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return "sans-mono";
}

function getInitialAutoClose(): boolean {
  try {
    const saved = localStorage.getItem("rovancs.autoClose");
    if (saved === "false") return false;
    if (saved === "true") return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

const LEFT_DEFAULT_WIDTH = 250;
const LEFT_MIN_WIDTH = 180;
const LEFT_MAX_WIDTH = 520;
const RIGHT_DEFAULT_WIDTH = 320;
const RIGHT_MIN_WIDTH = 240;
const RIGHT_MAX_WIDTH = 600;
const CENTER_MIN_WIDTH = 320;

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw != null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return Math.max(min, Math.min(max, Math.round(parsed)));
      }
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function makeCommentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `c_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(getInitialTheme);
  const [codeFont, setCodeFont] = useState<CodeFontId>(getInitialCodeFont);
  const [autoClose, setAutoClose] = useState<boolean>(getInitialAutoClose);
  const [autoCloseBlocked, setAutoCloseBlocked] = useState(false);
  const [autoClosePending, setAutoClosePending] = useState(false);

  const [session, setSession] = useState<SessionInitPayload | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const [mode, setMode] = useState<SessionMode>("edit");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readStoredWidth("rovancs.leftWidth", LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readStoredWidth("rovancs.rightWidth", RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH),
  );
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);
  const autoCloseTimersRef = useRef<number[]>([]);

  // Loaded files & in-memory drafts (LF-normalized internally; original EOLs tracked in fileEolRef)
  const [baseContents, setBaseContents] = useState<Map<string, string>>(() => new Map());
  const [diskContents, setDiskContents] = useState<Map<string, string>>(() => new Map());
  const [draftContents, setDraftContents] = useState<Map<string, string>>(() => new Map());
  const [loadingFilePath, setLoadingFilePath] = useState<string | null>(null);
  const [fileError, setFileError] = useState<{ path: string; message: string } | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);

  // Review mode revision & diff state
  const [fromRev, setFromRev] = useState<string>("HEAD");
  const [toRev, setToRev] = useState<string>("working");
  const [reviewFiles, setReviewFiles] = useState<TreeFileEntry[]>([]);
  const [reviewFilesLoading, setReviewFilesLoading] = useState(false);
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
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [hasSavedToDisk, setHasSavedToDisk] = useState(false);
  const [saveSeq, setSaveSeq] = useState(0);
  const [submittingAction, setSubmittingAction] = useState<SessionFinishAction | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sessionResult, setSessionResult] = useState<SessionResult | null>(null);
  const savedToastTimerRef = useRef<number | null>(null);

  const submitting = submittingAction !== null;

  const baseContentsRef = useRef(baseContents);
  baseContentsRef.current = baseContents;
  const diskContentsRef = useRef(diskContents);
  diskContentsRef.current = diskContents;
  const draftContentsRef = useRef(draftContents);
  draftContentsRef.current = draftContents;
  const fileEolRef = useRef<Map<string, "\r\n" | "\n">>(new Map());
  const rawBaseContentsRef = useRef<Map<string, string>>(new Map());
  const inFlightFileLoadsRef = useRef<Map<string, Promise<DocumentState | null>>>(new Map());
  const pendingJumpRef = useRef<{
    filePath: string;
    fromRev: string;
    toRev: string;
  } | null>(null);
  const fileLoadSeqRef = useRef(0);
  const sessionCompletedRef = useRef(false);
  const leftWidthRef = useRef(leftWidth);
  leftWidthRef.current = leftWidth;
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;

  // Apply theme attribute to root html element
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("rovancs.theme", theme);
    } catch {
      // ignore
    }
  }, [theme]);

  // Apply code font attribute to root html element
  useEffect(() => {
    document.documentElement.setAttribute("data-code-font", codeFont);
    try {
      localStorage.setItem("rovancs.codeFont", codeFont);
    } catch {
      // ignore
    }
  }, [codeFont]);

  // Persist auto-close preference
  useEffect(() => {
    try {
      localStorage.setItem("rovancs.autoClose", String(autoClose));
    } catch {
      // ignore
    }
  }, [autoClose]);

  // Clean up any active resize drag or pending close timers on unmount
  useEffect(() => {
    return () => {
      activeResizeCleanupRef.current?.();
      if (savedToastTimerRef.current !== null) {
        window.clearTimeout(savedToastTimerRef.current);
      }
      for (const id of autoCloseTimersRef.current) {
        window.clearTimeout(id);
      }
      autoCloseTimersRef.current = [];
    };
  }, []);

  // Clamp sidebar widths against viewport width so center pane never collapses
  const clampSidebarWidth = useCallback(
    (side: "left" | "right", candidate: number): number => {
      const containerWidth = workspaceRef.current?.clientWidth ?? window.innerWidth;
      if (side === "left") {
        const otherWidth = rightCollapsed ? 0 : rightWidthRef.current;
        const maxAllowed = Math.max(
          LEFT_MIN_WIDTH,
          Math.min(LEFT_MAX_WIDTH, containerWidth - otherWidth - CENTER_MIN_WIDTH),
        );
        return Math.round(Math.max(LEFT_MIN_WIDTH, Math.min(maxAllowed, candidate)));
      }
      const otherWidth = sidebarCollapsed ? 0 : leftWidthRef.current;
      const maxAllowed = Math.max(
        RIGHT_MIN_WIDTH,
        Math.min(RIGHT_MAX_WIDTH, containerWidth - otherWidth - CENTER_MIN_WIDTH),
      );
      return Math.round(Math.max(RIGHT_MIN_WIDTH, Math.min(maxAllowed, candidate)));
    },
    [sidebarCollapsed, rightCollapsed],
  );

  // Re-clamp widths on window resize, initial mount, or sidebar visibility change
  useEffect(() => {
    const syncToViewport = () => {
      const containerWidth = workspaceRef.current?.clientWidth ?? window.innerWidth;
      const curLeft = sidebarCollapsed ? 0 : leftWidthRef.current;
      const curRight = rightCollapsed ? 0 : rightWidthRef.current;
      let nextLeft = leftWidthRef.current;
      let nextRight = rightWidthRef.current;

      if (!sidebarCollapsed && !rightCollapsed) {
        const overflow = curLeft + curRight + CENTER_MIN_WIDTH - containerWidth;
        if (overflow > 0) {
          const rightShrink = Math.min(overflow, Math.max(0, nextRight - RIGHT_MIN_WIDTH));
          nextRight -= rightShrink;
          const remaining = overflow - rightShrink;
          if (remaining > 0) {
            nextLeft = Math.max(LEFT_MIN_WIDTH, nextLeft - remaining);
          }
        }
      } else if (!sidebarCollapsed) {
        nextLeft = clampSidebarWidth("left", nextLeft);
      } else if (!rightCollapsed) {
        nextRight = clampSidebarWidth("right", nextRight);
      }

      if (nextLeft !== leftWidthRef.current) setLeftWidth(Math.round(nextLeft));
      if (nextRight !== rightWidthRef.current) setRightWidth(Math.round(nextRight));
    };

    syncToViewport();
    window.addEventListener("resize", syncToViewport);
    return () => window.removeEventListener("resize", syncToViewport);
  }, [clampSidebarWidth, sidebarCollapsed, rightCollapsed, Boolean(session)]);

  const startResize = useCallback(
    (side: "left" | "right", e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      activeResizeCleanupRef.current?.();

      const startX = e.clientX;
      const startWidth = side === "left" ? leftWidthRef.current : rightWidthRef.current;
      const handleEl = e.currentTarget;
      const pointerId = e.pointerId;
      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // ignore if pointer capture is unavailable
      }

      setDraggingSide(side);
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      let latestWidth = startWidth;
      let finished = false;

      const onPointerMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        const candidate = side === "left" ? startWidth + delta : startWidth - delta;
        const clamped = clampSidebarWidth(side, candidate);
        latestWidth = clamped;
        if (side === "left") {
          setLeftWidth(clamped);
        } else {
          setRightWidth(clamped);
        }
      };

      const finishDrag = () => {
        if (finished) return;
        finished = true;
        activeResizeCleanupRef.current = null;
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finishDrag);
        window.removeEventListener("pointercancel", finishDrag);
        handleEl.removeEventListener("lostpointercapture", finishDrag);
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore
        }
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setDraggingSide(null);
        try {
          localStorage.setItem(
            side === "left" ? "rovancs.leftWidth" : "rovancs.rightWidth",
            String(latestWidth),
          );
        } catch {
          // ignore
        }
      };

      activeResizeCleanupRef.current = finishDrag;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finishDrag);
      window.addEventListener("pointercancel", finishDrag);
      handleEl.addEventListener("lostpointercapture", finishDrag);
    },
    [clampSidebarWidth],
  );

  const resetSidebarWidth = useCallback(
    (side: "left" | "right") => {
      const target =
        side === "left"
          ? clampSidebarWidth("left", LEFT_DEFAULT_WIDTH)
          : clampSidebarWidth("right", RIGHT_DEFAULT_WIDTH);
      if (side === "left") {
        setLeftWidth(target);
      } else {
        setRightWidth(target);
      }
      try {
        localStorage.setItem(
          side === "left" ? "rovancs.leftWidth" : "rovancs.rightWidth",
          String(target),
        );
      } catch {
        // ignore
      }
    },
    [clampSidebarWidth],
  );

  // Initial session load
  useEffect(() => {
    let cancelled = false;
    fetchSession()
      .then((payload) => {
        if (cancelled) return;
        setSession(payload);
        setHasSavedToDisk(payload.hasSavedToDisk);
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
      setFileError((curr) => (curr?.path === filePath ? null : curr));
      setLoadingFilePath(null);
      return {
        path: filePath,
        baseContent: baseContentsRef.current.get(filePath)!,
        currentContent: draftContentsRef.current.get(filePath) ?? baseContentsRef.current.get(filePath)!,
        existsOnDisk: true,
      };
    }

    setLoadingFilePath(filePath);
    setFileError((curr) => (curr?.path === filePath ? null : curr));

    let loadPromise = inFlightFileLoadsRef.current.get(filePath);
    if (!loadPromise) {
      loadPromise = fetchFile(filePath)
        .then((rawDoc) => {
          const eol = detectLineEnding(rawDoc.currentContent || rawDoc.baseContent);
          fileEolRef.current.set(filePath, eol);
          if (!rawBaseContentsRef.current.has(filePath)) {
            rawBaseContentsRef.current.set(filePath, rawDoc.baseContent);
          }

          const normalizedBase = normalizeLineEndings(rawDoc.baseContent);
          const normalizedCurrent = normalizeLineEndings(rawDoc.currentContent);

          if (!baseContentsRef.current.has(filePath)) {
            const nextBase = new Map(baseContentsRef.current);
            nextBase.set(filePath, normalizedBase);
            baseContentsRef.current = nextBase;
            setBaseContents(nextBase);
          }
          if (!diskContentsRef.current.has(filePath)) {
            const nextDisk = new Map(diskContentsRef.current);
            nextDisk.set(filePath, normalizedCurrent);
            diskContentsRef.current = nextDisk;
            setDiskContents(nextDisk);
          }
          if (!draftContentsRef.current.has(filePath)) {
            const nextDraft = new Map(draftContentsRef.current);
            nextDraft.set(filePath, normalizedCurrent);
            draftContentsRef.current = nextDraft;
            setDraftContents(nextDraft);
          }

          return {
            ...rawDoc,
            baseContent: normalizedBase,
            currentContent: normalizedCurrent,
          };
        })
        .finally(() => {
          inFlightFileLoadsRef.current.delete(filePath);
        });
      inFlightFileLoadsRef.current.set(filePath, loadPromise);
    }

    try {
      const doc = await loadPromise;
      if (fileLoadSeqRef.current === seq) {
        setFileError((curr) => (curr?.path === filePath ? null : curr));
      }
      return doc;
    } catch (err: unknown) {
      if (fileLoadSeqRef.current === seq) {
        setFileError({
          path: filePath,
          message: err instanceof Error ? err.message : String(err),
        });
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

  const getDirtyDraft = useCallback(
    (p: string) => (dirtyFiles.has(p) ? draftContents.get(p) : undefined),
    [dirtyFiles, draftContents],
  );
  const dirtyFilesRef = useRef(dirtyFiles);
  dirtyFilesRef.current = dirtyFiles;

  // Fetch changed files when revision range changes, when entering review mode, or after saving to disk
  const [reviewFetchSeq, setReviewFetchSeq] = useState(0);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const enterReviewMode = useCallback(() => {
    if (modeRef.current !== "review") {
      setReviewFetchSeq((s) => s + 1);
    }
    setMode("review");
  }, []);

  useEffect(() => {
    if (!session || !session.isGitRepo) return;
    let cancelled = false;
    setReviewFilesLoading(true);
    fetchRevisionDiffSummary(fromRev, toRev)
      .then((summary) => {
        if (cancelled) return;
        setReviewFiles(summary.files);
        setReviewFilesLoading(false);

        const pending = pendingJumpRef.current;
        if (pending && pending.fromRev === fromRev && pending.toRev === toRev) {
          pendingJumpRef.current = null;
          const includesWorking = fromRev === "working" || toRev === "working";
          const inSummary =
            summary.files.some((f) => f.path === pending.filePath) ||
            (includesWorking && dirtyFilesRef.current.has(pending.filePath));
          if (!inSummary) {
            setReviewShowAllFiles(true);
          }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setReviewFiles([]);
        setReviewFilesLoading(false);
        setDiffError(err instanceof Error ? err.message : String(err));
        const pending = pendingJumpRef.current;
        if (pending && pending.fromRev === fromRev && pending.toRev === toRev) {
          pendingJumpRef.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session, reviewFetchSeq, fromRev, toRev, saveSeq]);

  // Merge in-memory dirty drafts into review file list whenever working tree is one of the endpoints
  const effectiveReviewEntries = useMemo<TreeFileEntry[]>(() => {
    const includesWorking = fromRev === "working" || toRev === "working";
    if (!includesWorking || dirtyFiles.size === 0) {
      return reviewFiles;
    }
    const existing = new Set(reviewFiles.map((f) => f.path));
    const extras: TreeFileEntry[] = [];
    for (const dirtyPath of dirtyFiles) {
      if (!existing.has(dirtyPath)) {
        extras.push({ path: dirtyPath, status: "modified", isDirty: true });
      }
    }
    if (extras.length === 0) return reviewFiles;
    return [...reviewFiles, ...extras].sort((a, b) => a.path.localeCompare(b.path));
  }, [reviewFiles, dirtyFiles, fromRev, toRev]);

  // Ensure selected file in review mode makes sense when switching revisions
  useEffect(() => {
    if (mode !== "review" || reviewShowAllFiles || reviewFilesLoading) return;
    const pending = pendingJumpRef.current;
    if (pending && pending.fromRev === fromRev && pending.toRev === toRev) {
      return;
    }
    if (effectiveReviewEntries.length === 0) return;
    if (!selectedFile || !effectiveReviewEntries.some((f) => f.path === selectedFile)) {
      setSelectedFile(effectiveReviewEntries[0].path);
    }
  }, [
    mode,
    reviewShowAllFiles,
    reviewFilesLoading,
    effectiveReviewEntries,
    selectedFile,
    fromRev,
    toRev,
  ]);

  const effectiveReviewFile = useMemo(() => {
    if (mode !== "review") return null;
    const pending = pendingJumpRef.current;
    if (
      pending &&
      pending.filePath === selectedFile &&
      pending.fromRev === fromRev &&
      pending.toRev === toRev
    ) {
      return selectedFile;
    }
    if (!reviewShowAllFiles) {
      if (effectiveReviewEntries.length === 0) return null;
      if (!selectedFile || !effectiveReviewEntries.some((f) => f.path === selectedFile)) return null;
    }
    return selectedFile;
  }, [mode, reviewShowAllFiles, effectiveReviewEntries, selectedFile, fromRev, toRev]);

  // Fetch file diff in Review mode (refreshes after mid-session save when comparing working tree)
  const workingSaveSeq = fromRev === "working" || toRev === "working" ? saveSeq : 0;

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
        setDiffData({
          ...res,
          oldContent: res.oldContent !== null ? normalizeLineEndings(res.oldContent) : null,
          newContent: res.newContent !== null ? normalizeLineEndings(res.newContent) : null,
        });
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
  }, [mode, effectiveReviewFile, fromRev, toRev, workingSaveSeq]);

  const unsavedDiskFiles = useMemo(() => {
    const set = new Set<string>();
    for (const [path, draft] of draftContents.entries()) {
      const disk = diskContents.get(path) ?? baseContents.get(path);
      if (disk !== undefined && draft !== disk) {
        set.add(path);
      }
    }
    return set;
  }, [draftContents, diskContents, baseContents]);

  const commentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of comments) {
      counts.set(c.filePath, (counts.get(c.filePath) ?? 0) + 1);
    }
    return counts;
  }, [comments]);

  const hasUnsavedWork =
    unsavedDiskFiles.size > 0 || comments.length > 0 || generalNote.trim().length > 0;

  useEffect(() => {
    if (sessionResult) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (sessionCompletedRef.current || !hasUnsavedWork) return;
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
          const recomputed = buildSpanAnchor(nextDoc, upd.from, upd.to, c.anchor.quote);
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
        const recomputed = buildSpanAnchor(base, relocated.from, relocated.to, c.anchor.quote);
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

  const effectiveReviewEntriesRef = useRef(effectiveReviewEntries);
  effectiveReviewEntriesRef.current = effectiveReviewEntries;

  const handleJumpToComment = useCallback(
    (comment: CommentItem) => {
      setActiveCommentId(comment.id);
      setSelectedFile(comment.filePath);
      if (comment.anchor.kind === "span") {
        pendingJumpRef.current = null;
        setMode("edit");
        setJumpRequest((prev) => ({
          commentId: comment.id,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      } else {
        const targetFromRev = comment.anchor.fromRev ?? fromRev;
        const targetToRev = comment.anchor.toRev ?? toRev;
        const willFetchSummary =
          Boolean(session?.isGitRepo) &&
          (mode !== "review" || targetFromRev !== fromRev || targetToRev !== toRev);

        if (willFetchSummary) {
          pendingJumpRef.current = {
            filePath: comment.filePath,
            fromRev: targetFromRev,
            toRev: targetToRev,
          };
          setReviewFilesLoading(true);
          enterReviewMode();
          if (targetFromRev !== fromRev) {
            setFromRev(targetFromRev);
          }
          if (targetToRev !== toRev) {
            setToRev(targetToRev);
          }
        } else {
          pendingJumpRef.current = null;
          if (session?.isGitRepo && mode !== "review") {
            enterReviewMode();
          }
          if (!effectiveReviewEntriesRef.current.some((f) => f.path === comment.filePath)) {
            setReviewShowAllFiles(true);
          }
        }
      }
    },
    [session?.isGitRepo, mode, fromRev, toRev, enterReviewMode],
  );

  const handleEditCurrentFromReview = useCallback((filePath: string) => {
    pendingJumpRef.current = null;
    setSelectedFile(filePath);
    setMode("edit");
  }, []);

  const toWireContent = useCallback((filePath: string, normalizedContent: string): string => {
    const normalizedBase = baseContentsRef.current.get(filePath);
    const rawBase = rawBaseContentsRef.current.get(filePath);
    if (normalizedBase !== undefined && rawBase !== undefined && normalizedContent === normalizedBase) {
      return rawBase;
    }
    const eol = fileEolRef.current.get(filePath) ?? "\n";
    return applyLineEnding(normalizedContent, eol);
  }, []);

  const handleSaveToDisk = useCallback(async () => {
    if (saving || submitting || sessionResult) return;
    if (session?.noWrite) {
      setSubmitError("Disk writes disabled (--no-write)");
      return;
    }

    const edits: FinishFileEdit[] = [];
    const submittedNormalized = new Map<string, string>();
    for (const [filePath, draft] of draftContentsRef.current.entries()) {
      const disk = diskContentsRef.current.get(filePath) ?? baseContentsRef.current.get(filePath);
      if (disk !== undefined && draft !== disk) {
        edits.push({ path: filePath, content: toWireContent(filePath, draft) });
        submittedNormalized.set(filePath, draft);
      }
    }
    if (edits.length === 0) {
      setSavedToast(true);
      if (savedToastTimerRef.current !== null) window.clearTimeout(savedToastTimerRef.current);
      savedToastTimerRef.current = window.setTimeout(() => setSavedToast(false), 1600);
      return;
    }

    setSaving(true);
    setSubmitError(null);
    try {
      const response = await saveDrafts({ edits });
      const savedPaths = response.result.savedPaths;
      setHasSavedToDisk(response.result.hasSavedToDisk);
      if (savedPaths.length > 0) {
        setSaveSeq((s) => s + 1);
      }
      setDiskContents((prev) => {
        const next = new Map(prev);
        let changed = false;
        for (const savedPath of savedPaths) {
          const content = submittedNormalized.get(savedPath);
          if (content !== undefined && next.get(savedPath) !== content) {
            next.set(savedPath, content);
            changed = true;
          }
        }
        if (!changed) return prev;
        diskContentsRef.current = next;
        return next;
      });
      if (savedPaths.length > 0) {
        setSavedToast(true);
        if (savedToastTimerRef.current !== null) window.clearTimeout(savedToastTimerRef.current);
        savedToastTimerRef.current = window.setTimeout(() => setSavedToast(false), 1800);
      } else {
        // Server reported 0 files written even though client saw edits (e.g. disk already matched or --no-write)
        setSubmitError("No files were written to disk");
      }
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [saving, submitting, sessionResult, session?.noWrite, toWireContent]);

  const handleFinish = useCallback(
    async (action: SessionFinishAction) => {
      if (submitting || saving || sessionResult) return;

      if (action === "cancel" && hasSavedToDisk) {
        const ok = window.confirm(
          "Cancel session and revert changes saved during this session? (Use 'Save & Done' if you want to keep your saved edits on disk.)",
        );
        if (!ok) return;
      }

      if (action === "save_only" && session?.noWrite) {
        return;
      }

      if (action === "save_only" && (comments.length > 0 || generalNote.trim().length > 0)) {
        const countLabel =
          comments.length > 0
            ? `${comments.length} annotation${comments.length === 1 ? "" : "s"}`
            : "your general note";
        const ok = window.confirm(
          `Save & Finish without sending ${countLabel} to the agent?\n\nChoose "Save & Send to Agent" if you want the agent to act on your notes.`,
        );
        if (!ok) return;
      }

      setSubmittingAction(action);
      setSubmitError(null);

      try {
        const edits: FinishFileEdit[] = [];
        if (action === "finish" || action === "save_only") {
          for (const [filePath, draft] of draftContentsRef.current.entries()) {
            const base = baseContentsRef.current.get(filePath);
            const disk = diskContentsRef.current.get(filePath);
            if (
              (base !== undefined && draft !== base) ||
              (disk !== undefined && draft !== disk)
            ) {
              edits.push({ path: filePath, content: toWireContent(filePath, draft) });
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

        sessionCompletedRef.current = true;
        setSessionResult(response.result);

        if (autoClose) {
          setAutoClosePending(true);
          const t1 = window.setTimeout(() => {
            setAutoClosePending(false);
            window.close();
            const t2 = window.setTimeout(() => {
              if (!window.closed) {
                setAutoCloseBlocked(true);
              }
            }, 200);
            autoCloseTimersRef.current.push(t2);
          }, 3000);
          autoCloseTimersRef.current.push(t1);
        }
      } catch (err: unknown) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmittingAction(null);
      }
    },
    [submitting, saving, sessionResult, session?.noWrite, hasSavedToDisk, comments, generalNote, autoClose, toWireContent],
  );

  // Global Cmd+S to save drafts to disk, Cmd+Enter to Save & Send to Agent
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveToDisk();
        return;
      }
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
  }, [handleSaveToDisk, handleFinish]);

  // Tree entries to display depending on mode & toggle
  const sidebarEntries = useMemo<TreeFileEntry[]>(() => {
    if (!session) return [];
    if (mode === "edit" || reviewShowAllFiles) {
      return session.files;
    }
    return effectiveReviewEntries;
  }, [session, mode, reviewShowAllFiles, effectiveReviewEntries]);

  const handleSelectCommentFromSurface = useCallback((commentId: string | null) => {
    setActiveCommentId(commentId);
    if (commentId) {
      setRightCollapsed(false);
    }
  }, []);

  const handleCancelAutoClose = useCallback(() => {
    for (const id of autoCloseTimersRef.current) {
      window.clearTimeout(id);
    }
    autoCloseTimersRef.current = [];
    setAutoClosePending(false);
  }, []);

  if (sessionError) {
    return (
      <div className="tx-boot-screen">
        <div className="tx-boot-card">
          <h1>Unable to connect to rovancs</h1>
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
  const activeFileError =
    selectedFile && fileError && fileError.path === selectedFile ? fileError.message : null;
  const expandAnnotationsLabel =
    comments.length > 0
      ? `Expand annotations panel (${comments.length} ${comments.length === 1 ? "annotation" : "annotations"})`
      : "Expand annotations panel";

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
            <span className="tx-brand-name">rovancs</span>
          </div>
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
              if (session.isGitRepo) enterReviewMode();
            }}
            title={
              session.isGitRepo
                ? "Review git revisions and diffs"
                : "Git repository required for revision history"
            }
          >
            Review
            {session.isGitRepo && effectiveReviewEntries.length > 0 && (
              <span className="tx-tab-badge tx-tab-badge-neutral">
                {effectiveReviewEntries.length}
              </span>
            )}
          </button>
        </nav>

        <div className="tx-topbar-right">
          {submitError && (
            <span className="tx-topbar-error" title={submitError}>
              {submitError}
            </span>
          )}
          <div className="tx-font-picker" title="Editor & diff monospace typeface">
            <label className="tx-sr-only" htmlFor="tx-code-font-select">
              Code typeface
            </label>
            <select
              id="tx-code-font-select"
              className="tx-select tx-font-select"
              value={codeFont}
              onChange={(e) => setCodeFont(e.target.value as CodeFontId)}
              aria-label="Code typeface"
            >
              {CODE_FONT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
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
            disabled={submitting || saving}
            onClick={() => void handleFinish("cancel")}
            title={
              hasSavedToDisk
                ? "Cancel session and revert changes saved during this session"
                : "Discard unsaved drafts and close session"
            }
          >
            Cancel
          </button>
          <button
            type="button"
            className="tx-btn tx-btn-secondary"
            disabled={submitting || saving || session.noWrite}
            onClick={() => void handleSaveToDisk()}
            title={
              session.noWrite
                ? "Disk writes disabled (--no-write)"
                : "Write current edits to disk and keep editing (⌘S)"
            }
          >
            {saving
              ? "Saving…"
              : savedToast && unsavedDiskFiles.size === 0
                ? "Saved ✓"
                : !session.noWrite && unsavedDiskFiles.size > 0
                  ? `Save (${unsavedDiskFiles.size})`
                  : "Save"}
          </button>
          {!session.noWrite && (
            <button
              type="button"
              className="tx-btn tx-btn-secondary"
              disabled={submitting || saving}
              onClick={() => void handleFinish("save_only")}
              title="Save edits to disk and end the session without requesting another agent turn"
            >
              {submittingAction === "save_only" ? "Saving…" : "Save & Done"}
            </button>
          )}
          <button
            type="button"
            className="tx-btn tx-btn-primary"
            disabled={submitting || saving}
            onClick={() => void handleFinish("finish")}
            title={
              session.noWrite
                ? "Send diffs and annotations to the agent without writing files to disk (⌘↵)"
                : "Save edits to disk and send diffs + annotations to the agent (⌘↵)"
            }
          >
            {submittingAction === "finish"
              ? "Sending…"
              : session.noWrite
                ? "Finish & Send to Agent"
                : "Save & Send to Agent"}
          </button>
          {rightCollapsed && (
            <button
              type="button"
              className={comments.length > 0 ? "tx-icon-btn tx-icon-btn-badged" : "tx-icon-btn"}
              onClick={() => setRightCollapsed(false)}
              title={expandAnnotationsLabel}
              aria-label={expandAnnotationsLabel}
            >
              {comments.length > 0 && (
                <span className="tx-icon-btn-badge" aria-hidden="true">
                  {comments.length}
                </span>
              )}
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M10 3.5L5.5 8L10 12.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      </header>

      <div className="tx-workspace" ref={workspaceRef}>
        <FileTreePanel
          mode={mode}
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
          width={leftWidth}
        />

        {!sidebarCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize files panel"
            className={`tx-resizer tx-resizer-left ${draggingSide === "left" ? "is-dragging" : ""}`}
            onPointerDown={(e) => startResize("left", e)}
            onDoubleClick={() => resetSidebarWidth("left")}
            title="Drag to resize · Double-click to reset"
          />
        )}

        <main className="tx-center">
          {mode === "edit" ? (
            !selectedFile ? (
              <div className="tx-empty-state">
                <p className="tx-empty-title">Select a file to begin editing</p>
                <p className="tx-empty-sub">
                  Choose any file from the left sidebar to edit prose, LaTeX, Markdown, or code.
                </p>
              </div>
            ) : activeFileError && activeDraft === undefined ? (
              <div className="tx-empty-state">
                <p className="tx-empty-title">Could not open {selectedFile}</p>
                <p className="tx-empty-sub">{activeFileError}</p>
                <button
                  type="button"
                  className="tx-btn tx-btn-secondary"
                  onClick={() => void ensureFileLoaded(selectedFile)}
                >
                  Retry
                </button>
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
                onSelectComment={handleSelectCommentFromSurface}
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
              getDirtyDraft={getDirtyDraft}
              comments={comments}
              activeCommentId={activeCommentId}
              theme={theme}
              onChangeRevisions={(nextFrom, nextTo) => {
                pendingJumpRef.current = null;
                setFromRev(nextFrom);
                setToRev(nextTo);
              }}
              onAddComment={handleAddComment}
              onDeleteComment={handleDeleteComment}
              onSelectComment={handleSelectCommentFromSurface}
              onEditCurrent={handleEditCurrentFromReview}
            />
          )}
        </main>

        {!rightCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize annotations panel"
            className={`tx-resizer tx-resizer-right ${draggingSide === "right" ? "is-dragging" : ""}`}
            onPointerDown={(e) => startResize("right", e)}
            onDoubleClick={() => resetSidebarWidth("right")}
            title="Drag to resize · Double-click to reset"
          />
        )}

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
          autoClose={autoClose}
          onToggleAutoClose={setAutoClose}
          collapsed={rightCollapsed}
          onCollapse={() => setRightCollapsed(true)}
          width={rightWidth}
        />
      </div>

      {sessionResult && (
        <FinishSummary
          result={sessionResult}
          noWrite={session.noWrite}
          revertedSavedFiles={sessionResult.action === "cancel" && hasSavedToDisk}
          autoClosePending={autoClosePending}
          autoCloseBlocked={autoCloseBlocked}
          onCancelAutoClose={handleCancelAutoClose}
        />
      )}
    </div>
  );
}
