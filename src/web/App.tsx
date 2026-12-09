import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWorkerPool } from "@pierre/diffs/react";
import type {
  CommentAnchor,
  CommentItem,
  DiffFileResponse,
  DocumentState,
  FinishFileEdit,
  PausedSessionDraft,
  PriorCommentItem,
  PriorCommentSite,
  SessionFinishAction,
  SessionInitPayload,
  SessionMode,
  SessionResult,
  TreeFileEntry,
} from "../shared/types.js";
import {
  ApiError,
  discardPausedDraft,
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
import { buildCachedFileContents, getOrParseFileDiff } from "./lib/diffCache.js";
import { FileTreePanel } from "./components/FileTreePanel.js";
import { DocumentEditor, type EditorJumpRequest } from "./components/DocumentEditor.js";
import { DiffReview, type DiffJumpRequest } from "./components/DiffReview.js";
import { CommentsPanel } from "./components/CommentsPanel.js";
import { FinishSummary } from "./components/FinishSummary.js";
import { HelpOverlay } from "./components/HelpOverlay.js";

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

const LEFT_DEFAULT_WIDTH = 180;
const LEFT_MIN_WIDTH = 180;
const LEFT_MAX_WIDTH = 520;
const RIGHT_DEFAULT_WIDTH = 240;
const RIGHT_MIN_WIDTH = 240;
const RIGHT_MAX_WIDTH = 600;
const CENTER_MIN_WIDTH = 320;
const NARROW_OVERLAY_MAX_WIDTH = 920;

function getViewportWidth(): number {
  return typeof window !== "undefined" ? window.innerWidth : 1280;
}

function isTypingElement(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  if (node.closest(".cm-editor, [contenteditable='true'], [contenteditable='']") != null) {
    return true;
  }
  return false;
}

function isTypingKeyboardEvent(e: KeyboardEvent): boolean {
  if (isTypingElement(e.target)) return true;
  if (typeof e.composedPath === "function") {
    for (const item of e.composedPath()) {
      if (isTypingElement(item)) return true;
    }
  }
  return false;
}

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
  const [autoCloseCountdown, setAutoCloseCountdown] = useState<number | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(getViewportWidth);
  const isOverlayMode = viewportWidth < NARROW_OVERLAY_MAX_WIDTH;

  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [appearancePos, setAppearancePos] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const [session, setSession] = useState<SessionInitPayload | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const canReview = Boolean(session && (session.isGitRepo || session.priorSession));

  const [mode, setMode] = useState<SessionMode>("edit");
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => getViewportWidth() < 1040);
  const [rightCollapsed, setRightCollapsed] = useState<boolean>(
    () => getViewportWidth() < NARROW_OVERLAY_MAX_WIDTH,
  );
  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readStoredWidth("rovancs.leftWidth", LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readStoredWidth("rovancs.rightWidth", RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH),
  );
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const appearanceAnchorRef = useRef<HTMLDivElement | null>(null);
  const appearanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);
  const autoCloseBlockedTimerRef = useRef<number | null>(null);
  const prevOverlayRef = useRef(isOverlayMode);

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
  const workerPool = useWorkerPool();
  const diffCacheRef = useRef<Map<string, DiffFileResponse>>(new Map());
  const diffInFlightRef = useRef<Map<string, Promise<DiffFileResponse>>>(new Map());
  const warmedDiffKeysRef = useRef<Set<string>>(new Set());

  // Comments, prior verification & general note
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [verifiedPriorIds, setVerifiedPriorIds] = useState<Set<string>>(() => new Set());
  const [pausedDraftBanner, setPausedDraftBanner] = useState<PausedSessionDraft | null>(null);
  const [resumeWarning, setResumeWarning] = useState<string | null>(null);
  const [consumedDraftId, setConsumedDraftId] = useState<string | null>(null);
  const [unconsumedDraftId, setUnconsumedDraftId] = useState<string | null>(null);
  const [restoredEditedFiles, setRestoredEditedFiles] = useState<string[]>([]);
  const [hasDirtyInlineEdit, setHasDirtyInlineEdit] = useState(false);
  const [discardingDraft, setDiscardingDraft] = useState(false);
  const resumedSelectedFileRef = useRef<string | null>(null);
  const reviewWorkingContentsRef = useRef<Map<string, string>>(new Map());
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [jumpRequest, setJumpRequest] = useState<EditorJumpRequest | null>(null);
  const [diffJumpRequest, setDiffJumpRequest] = useState<DiffJumpRequest | null>(null);
  const [generalNote, setGeneralNote] = useState("");

  // Submission / finish state
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [hasSavedToDisk, setHasSavedToDisk] = useState(false);
  const [saveSeq, setSaveSeq] = useState(0);
  const [submittingAction, setSubmittingAction] = useState<SessionFinishAction | null>(null);
  const [confirmingSend, setConfirmingSend] = useState(false);
  const sendBtnRef = useRef<HTMLButtonElement | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sessionResult, setSessionResult] = useState<SessionResult | null>(null);
  const savedToastTimerRef = useRef<number | null>(null);

  const submitting = submittingAction !== null;

  useEffect(() => {
    const el = workspaceRef.current;
    if (el) {
      el.inert = submitting;
    }
  }, [submitting]);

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

  const clearAutoCloseBlockedTimer = useCallback(() => {
    if (autoCloseBlockedTimerRef.current !== null) {
      window.clearTimeout(autoCloseBlockedTimerRef.current);
      autoCloseBlockedTimerRef.current = null;
    }
  }, []);

  // Track viewport width for narrow-window overlay drawer behavior
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Auto-collapse sidebars when resizing from docked layout into narrow overlay mode
  useEffect(() => {
    if (!prevOverlayRef.current && isOverlayMode) {
      setSidebarCollapsed(true);
      setRightCollapsed(true);
    }
    prevOverlayRef.current = isOverlayMode;
  }, [isOverlayMode]);

  // Live 3 -> 2 -> 1 auto-close countdown after finishing or cancelling a session
  useEffect(() => {
    if (autoCloseCountdown === null) return;
    const timer = window.setTimeout(() => {
      if (autoCloseCountdown <= 1) {
        setAutoCloseCountdown(null);
        window.close();
        clearAutoCloseBlockedTimer();
        autoCloseBlockedTimerRef.current = window.setTimeout(() => {
          autoCloseBlockedTimerRef.current = null;
          if (!window.closed) {
            setAutoCloseBlocked(true);
          }
        }, 200);
      } else {
        setAutoCloseCountdown(autoCloseCountdown - 1);
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoCloseCountdown, clearAutoCloseBlockedTimer]);

  // Keep Appearance popover anchored inside the viewport
  useLayoutEffect(() => {
    if (!appearanceOpen) return;
    const updatePosition = () => {
      const btn = appearanceBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const width = Math.min(228, Math.max(180, window.innerWidth - 16));
      const top = Math.min(window.innerHeight - 132, rect.bottom + 6);
      const maxHeight = Math.max(120, window.innerHeight - top - 12);
      const preferredLeft = rect.right - width;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, preferredLeft));
      setAppearancePos({ top, left, width, maxHeight });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [appearanceOpen]);

  // Auto-reset two-step Send confirmation after 4s or on outside click
  useEffect(() => {
    if (!confirmingSend) return;
    const timer = window.setTimeout(() => {
      setConfirmingSend(false);
    }, 4000);
    const onPointerDown = (e: PointerEvent) => {
      const btn = sendBtnRef.current;
      if (btn && e.target instanceof Node && btn.contains(e.target)) {
        return;
      }
      setConfirmingSend(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [confirmingSend]);

  // Close Appearance popover on outside click
  useEffect(() => {
    if (!appearanceOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const anchor = appearanceAnchorRef.current;
      if (!anchor) return;
      const path = typeof e.composedPath === "function" ? e.composedPath() : [];
      if (path.includes(anchor) || (e.target instanceof Node && anchor.contains(e.target))) {
        return;
      }
      setAppearanceOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [appearanceOpen]);

  // Clean up any active resize drag or pending timers on unmount
  useEffect(() => {
    return () => {
      activeResizeCleanupRef.current?.();
      if (savedToastTimerRef.current !== null) {
        window.clearTimeout(savedToastTimerRef.current);
      }
      clearAutoCloseBlockedTimer();
    };
  }, [clearAutoCloseBlockedTimer]);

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

  // Re-clamp widths on window resize, initial mount, or sidebar visibility change (docked mode only)
  useEffect(() => {
    if (isOverlayMode) return;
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
  }, [clampSidebarWidth, sidebarCollapsed, rightCollapsed, isOverlayMode, Boolean(session)]);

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
        const payloadCanReview = Boolean(payload.isGitRepo || payload.priorSession);
        setMode(payloadCanReview ? payload.mode : "edit");
        setFromRev(payload.defaultFromRev);
        setToRev(payload.defaultToRev);
        const first = payload.initialFile ?? payload.targetFiles[0] ?? payload.files[0]?.path ?? null;
        setSelectedFile(first);
        if (payload.resumedDraft) {
          if (payload.resumedDraft.selectedFile) {
            resumedSelectedFileRef.current = payload.resumedDraft.selectedFile;
          }
          setComments(payload.resumedDraft.comments);
          setGeneralNote(payload.resumedDraft.generalNote ?? "");
          const priorMatches = Boolean(
            payload.resumedDraft.fromSession &&
              payload.priorSession?.sessionId === payload.resumedDraft.fromSession,
          );
          const validPriorIds = new Set(payload.priorSession?.comments.map((c) => c.id) ?? []);
          setVerifiedPriorIds(
            priorMatches
              ? new Set(payload.resumedDraft.verifiedPriorIds.filter((id) => validPriorIds.has(id)))
              : new Set(),
          );
          if (payload.resumeWarning) {
            setResumeWarning(payload.resumeWarning);
            // Fallback resume could not restore full snapshot/range context — protect original draft
            setUnconsumedDraftId(payload.resumedDraft.id);
          } else {
            setConsumedDraftId(payload.resumedDraft.id);
          }
          if (
            (payload.resumedDraft.comments.length > 0 ||
              Boolean(payload.resumedDraft.generalNote?.trim()) ||
              (payload.priorSession && payload.priorSession.comments.length > 0)) &&
            getViewportWidth() >= NARROW_OVERLAY_MAX_WIDTH
          ) {
            setRightCollapsed(false);
          }
        } else {
          if (payload.pausedDraft) {
            setPausedDraftBanner(payload.pausedDraft);
          }
          if (
            payload.priorSession &&
            payload.priorSession.comments.length > 0 &&
            getViewportWidth() >= NARROW_OVERLAY_MAX_WIDTH
          ) {
            setRightCollapsed(false);
          }
        }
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

          // Re-anchor any restored span comments if the file changed on disk while paused.
          // Preserve the original quote/context when an exact quote match is no longer present.
          setComments((prev) => {
            let changed = false;
            const next = prev.map((c) => {
              if (c.filePath !== filePath || c.anchor.kind !== "span") return c;
              const from = c.anchor.from ?? 0;
              const to = c.anchor.to ?? from;
              if (
                from >= 0 &&
                to <= normalizedCurrent.length &&
                normalizedCurrent.slice(from, to) === c.anchor.quote
              ) {
                return c;
              }
              const relocated = relocateSpanInText(normalizedCurrent, c.anchor);
              if (
                !c.anchor.quote ||
                normalizedCurrent.slice(relocated.from, relocated.to) !== c.anchor.quote
              ) {
                return c;
              }
              const recomputed = buildSpanAnchor(
                normalizedCurrent,
                relocated.from,
                relocated.to,
                c.anchor.quote,
              );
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
    if (!canReview) return;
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
  }, [canReview, reviewFetchSeq, fromRev, toRev, saveSeq]);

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
    if (
      selectedFile &&
      resumedSelectedFileRef.current === selectedFile &&
      !effectiveReviewEntries.some((f) => f.path === selectedFile)
    ) {
      resumedSelectedFileRef.current = null;
      setReviewShowAllFiles(true);
      return;
    }
    if (effectiveReviewEntries.length === 0) return;
    if (!selectedFile || !effectiveReviewEntries.some((f) => f.path === selectedFile)) {
      setSelectedFile(effectiveReviewEntries[0].path);
    } else if (resumedSelectedFileRef.current === selectedFile) {
      resumedSelectedFileRef.current = null;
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

  const makeDiffCacheKey = useCallback(
    (filePath: string, from: string, to: string, seq: number): string =>
      `${from}\0${to}\0${seq}\0${filePath}`,
    [],
  );

  const fetchFileDiffCached = useCallback(
    (filePath: string, from: string, to: string, seq: number): Promise<DiffFileResponse> => {
      const key = makeDiffCacheKey(filePath, from, to, seq);
      const cached = diffCacheRef.current.get(key);
      if (cached) {
        diffCacheRef.current.delete(key);
        diffCacheRef.current.set(key, cached);
        return Promise.resolve(cached);
      }
      const existing = diffInFlightRef.current.get(key);
      if (existing) return existing;

      const promise = fetchFileDiff(filePath, from, to)
        .then((res) => {
          diffCacheRef.current.set(key, res);
          if (diffCacheRef.current.size > 80) {
            const oldestKey = diffCacheRef.current.keys().next().value;
            if (oldestKey !== undefined) diffCacheRef.current.delete(oldestKey);
          }
          if (!res.isBinary) {
            if (to === "working" && res.newContent != null) {
              reviewWorkingContentsRef.current.set(res.path, normalizeLineEndings(res.newContent));
            } else if (from === "working" && res.oldContent != null) {
              reviewWorkingContentsRef.current.set(res.path, normalizeLineEndings(res.oldContent));
            }
          }
          return res;
        })
        .finally(() => {
          diffInFlightRef.current.delete(key);
        });

      diffInFlightRef.current.set(key, promise);
      return promise;
    },
    [makeDiffCacheKey],
  );

  const warmDiffHighlight = useCallback(
    (cacheKey: string, res: DiffFileResponse) => {
      if (warmedDiffKeysRef.current.has(cacheKey)) return;
      warmedDiffKeysRef.current.add(cacheKey);
      if (warmedDiffKeysRef.current.size > 160) {
        warmedDiffKeysRef.current.clear();
        warmedDiffKeysRef.current.add(cacheKey);
      }
      if (res.isBinary) return;
      const oldText = res.oldContent !== null ? normalizeLineEndings(res.oldContent) : null;
      const newText = res.newContent !== null ? normalizeLineEndings(res.newContent) : null;
      if (oldText === null && newText === null) return;
      if (oldText !== null && newText !== null && oldText === newText) return;

      const oldFile =
        oldText !== null ? buildCachedFileContents(res.oldPath ?? res.path, oldText) : null;
      const newFile =
        newText !== null ? buildCachedFileContents(res.path, newText) : null;
      const parsed = getOrParseFileDiff(oldFile, newFile);
      if (parsed && parsed.cacheKey && workerPool) {
        void workerPool.primeDiffHighlightCache(parsed).catch(() => {});
      }
    },
    [workerPool],
  );

  useEffect(() => {
    if (mode !== "review" || !effectiveReviewFile) {
      setDiffData(null);
      setDiffLoading(false);
      return;
    }

    const cacheKey = makeDiffCacheKey(effectiveReviewFile, fromRev, toRev, workingSaveSeq);
    const cached = diffCacheRef.current.get(cacheKey);
    if (cached) {
      diffCacheRef.current.delete(cacheKey);
      diffCacheRef.current.set(cacheKey, cached);
      setDiffData(cached);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }

    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);

    fetchFileDiffCached(effectiveReviewFile, fromRev, toRev, workingSaveSeq)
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
  }, [
    mode,
    effectiveReviewFile,
    fromRev,
    toRev,
    workingSaveSeq,
    makeDiffCacheKey,
    fetchFileDiffCached,
  ]);

  // Background prefetch + syntax-highlight pre-warming for stepping across prior sites & changed files
  const activeReviewFileRef = useRef<string | null>(effectiveReviewFile);
  activeReviewFileRef.current = effectiveReviewFile;

  useEffect(() => {
    if (mode !== "review" || diffLoading) return;

    const MAX_PREFETCH_FILES = 24;
    const queue: string[] = [];
    const seen = new Set<string>();
    if (activeReviewFileRef.current) {
      seen.add(activeReviewFileRef.current);
    }

    const enqueue = (p: string | undefined) => {
      if (!p || seen.has(p) || queue.length >= MAX_PREFETCH_FILES) return;
      const key = makeDiffCacheKey(p, fromRev, toRev, workingSaveSeq);
      if (warmedDiffKeysRef.current.has(key)) {
        seen.add(p);
        return;
      }
      seen.add(p);
      queue.push(p);
    };

    // Prioritize files referenced by multi-site prior comments so ‹ › stepping is instant
    if (session?.priorSession) {
      for (const c of session.priorSession.comments) {
        enqueue(c.filePath);
        if (c.appliedSites) {
          for (const site of c.appliedSites) {
            enqueue(site.filePath);
          }
        }
      }
    }
    for (const entry of effectiveReviewEntries) {
      enqueue(entry.path);
    }

    if (queue.length === 0) return;

    let cancelled = false;
    let cursor = 0;
    const CONCURRENCY = 3;

    const runWorker = async () => {
      while (!cancelled) {
        const idx = cursor++;
        if (idx >= queue.length) return;
        const pathToPrefetch = queue[idx]!;
        const cacheKey = makeDiffCacheKey(pathToPrefetch, fromRev, toRev, workingSaveSeq);
        try {
          const res = await fetchFileDiffCached(
            pathToPrefetch,
            fromRev,
            toRev,
            workingSaveSeq,
          );
          if (!cancelled) {
            warmDiffHighlight(cacheKey, res);
          }
        } catch {
          // Best-effort prefetch; errors surface only when explicitly selected
        }
      }
    };

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      for (let i = 0; i < Math.min(CONCURRENCY, queue.length); i++) {
        void runWorker();
      }
    }, 30);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    mode,
    diffLoading,
    effectiveReviewEntries,
    session?.priorSession,
    fromRev,
    toRev,
    workingSaveSeq,
    makeDiffCacheKey,
    fetchFileDiffCached,
    warmDiffHighlight,
  ]);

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
    unsavedDiskFiles.size > 0 ||
    comments.length > 0 ||
    generalNote.trim().length > 0 ||
    verifiedPriorIds.size > 0;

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
        if (c.anchor.quote && base.slice(relocated.from, relocated.to) !== c.anchor.quote) {
          return c;
        }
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
      if (isOverlayMode) {
        setRightCollapsed(true);
      }
      if (comment.anchor.kind === "span") {
        pendingJumpRef.current = null;
        setMode("edit");
        setJumpRequest((prev) => ({
          kind: "comment",
          commentId: comment.id,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      } else {
        const isRevAvailable = (rev: string | undefined): rev is string => {
          if (!rev) return false;
          if (!rev.startsWith("snapshot:")) return true;
          return Boolean(session?.revisions.some((r) => r.id === rev));
        };
        const targetFromRev = isRevAvailable(comment.anchor.fromRev)
          ? comment.anchor.fromRev
          : fromRev;
        const targetToRev = isRevAvailable(comment.anchor.toRev)
          ? comment.anchor.toRev
          : toRev;
        const willFetchSummary =
          canReview &&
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
          if (canReview && mode !== "review") {
            enterReviewMode();
          }
          if (!effectiveReviewEntriesRef.current.some((f) => f.path === comment.filePath)) {
            setReviewShowAllFiles(true);
          }
        }
      }
    },
    [canReview, mode, fromRev, toRev, enterReviewMode, isOverlayMode, session?.revisions],
  );

  const handleJumpToPriorComment = useCallback(
    (item: PriorCommentItem, site?: PriorCommentSite) => {
      const targetFile = site?.filePath ?? item.filePath;
      const startLine = site?.startLine ?? item.anchor.startLine;
      const endLine = site?.endLine ?? item.anchor.endLine;
      const quote = site ? site.quote : item.anchor.quote;
      const side = site ? site.side : item.anchor.side;

      setSelectedFile(targetFile);
      if (isOverlayMode) {
        setRightCollapsed(true);
      }
      if (mode === "edit") {
        pendingJumpRef.current = null;
        setJumpRequest((prev) => ({
          kind: "line",
          filePath: targetFile,
          startLine,
          endLine,
          quote,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      } else {
        setDiffJumpRequest((prev) => ({
          filePath: targetFile,
          startLine,
          endLine,
          quote,
          side,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        if (reviewFilesLoading) {
          pendingJumpRef.current = {
            filePath: targetFile,
            fromRev,
            toRev,
          };
        } else {
          pendingJumpRef.current = null;
          if (!effectiveReviewEntriesRef.current.some((f) => f.path === targetFile)) {
            setReviewShowAllFiles(true);
          }
        }
      }
    },
    [mode, fromRev, toRev, reviewFilesLoading, isOverlayMode],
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
      const reconciled = response.result.reconciledContents ?? {};
      const reconciledPaths = Object.keys(reconciled);
      setHasSavedToDisk(response.result.hasSavedToDisk);
      if (savedPaths.length > 0 || reconciledPaths.length > 0) {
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
        for (const [recPath, actualDisk] of Object.entries(reconciled)) {
          const normalized = normalizeLineEndings(actualDisk);
          if (next.get(recPath) !== normalized) {
            next.set(recPath, normalized);
            changed = true;
          }
        }
        if (!changed) return prev;
        diskContentsRef.current = next;
        return next;
      });
      if (reconciledPaths.length > 0) {
        setSubmitError(
          `Kept or restored external disk changes for ${reconciledPaths.join(", ")} instead of deleting them.`,
        );
      } else if (savedPaths.length > 0) {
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
          "Cancel session and revert changes saved during this session? (Use 'Done' if you want to keep your saved edits on disk.)",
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
          `Save and finish without sending ${countLabel} to the agent?\n\nChoose "Send" if you want the agent to act on your notes.`,
        );
        if (!ok) return;
      }

      if (action === "pause" && session?.noWrite && unsavedDiskFiles.size > 0) {
        setSubmitError(
          "Cannot pause with unsaved file edits in --no-write mode — revert edits or use Send.",
        );
        return;
      }

      if (action === "pause") {
        const openComposers = Array.from(
          document.querySelectorAll<HTMLTextAreaElement>('textarea[data-draft-composer="true"]'),
        );
        if (hasDirtyInlineEdit || openComposers.some((el) => el.value.trim().length > 0)) {
          const ok = window.confirm(
            "You have an unsubmitted comment or note edit open. Pause anyway and discard that unsubmitted text? (Click Cancel to save it first.)",
          );
          if (!ok) return;
        }
      }

      const existingUnconsumedId = pausedDraftBanner?.id ?? unconsumedDraftId;
      let expectedPauseDraftId: string | null = consumedDraftId ?? null;
      if (action === "pause" && existingUnconsumedId) {
        const ok = window.confirm(
          "Replace your existing paused draft for this workspace with this session?",
        );
        if (!ok) return;
        expectedPauseDraftId = existingUnconsumedId;
      }

      setSubmittingAction(action);
      setSubmitError(null);

      try {
        const edits: FinishFileEdit[] = [];
        if (action === "finish" || action === "save_only" || action === "pause") {
          for (const [filePath, draft] of draftContentsRef.current.entries()) {
            const base = baseContentsRef.current.get(filePath);
            const disk = diskContentsRef.current.get(filePath);
            // Send only files with unsaved in-memory edits (files already saved via /api/save
            // and untouched since are recovered from disk by the server without clobbering external edits).
            const differsFromDisk =
              disk !== undefined ? draft !== disk : base !== undefined && draft !== base;
            if (differsFromDisk) {
              edits.push({ path: filePath, content: toWireContent(filePath, draft) });
            }
          }
        }

        const finalComments =
          action === "finish" || action === "pause"
            ? resolveFinalCommentAnchors(
                comments,
                (path) =>
                  draftContentsRef.current.get(path) ??
                  reviewWorkingContentsRef.current.get(path),
              )
            : [];

        const submitPayload = (overrideExpectedDraftId?: string | null) =>
          finishSession({
            action,
            generalNote:
              (action === "finish" || action === "pause") && generalNote.trim()
                ? generalNote.trim()
                : undefined,
            edits,
            comments: finalComments,
            ...(action === "pause"
              ? {
                  pauseState: {
                    mode,
                    selectedFile,
                    fromRev,
                    toRev,
                    verifiedPriorIds: Array.from(verifiedPriorIds),
                    expectedDraftId:
                      overrideExpectedDraftId !== undefined
                        ? overrideExpectedDraftId
                        : expectedPauseDraftId,
                  },
                }
              : {}),
            ...((action === "finish" || action === "save_only") && consumedDraftId
              ? { clearPausedDraftId: consumedDraftId }
              : {}),
            ...((action === "finish" || action === "save_only" || action === "pause") &&
            restoredEditedFiles.length > 0
              ? { restoredEditedFiles }
              : {}),
          });

        let response;
        try {
          response = await submitPayload();
        } catch (err: unknown) {
          if (
            action === "pause" &&
            err instanceof ApiError &&
            err.status === 409 &&
            err.currentDraftId
          ) {
            const ok = window.confirm(
              "A newer paused draft was saved in another session for this workspace. Replace it with this session?",
            );
            if (!ok) {
              return;
            }
            response = await submitPayload(err.currentDraftId);
          } else {
            throw err;
          }
        }

        sessionCompletedRef.current = true;
        setHelpOpen(false);
        setAppearanceOpen(false);
        setSessionResult(response.result);

        if (autoClose) {
          setAutoCloseBlocked(false);
          setAutoCloseCountdown(3);
        }
      } catch (err: unknown) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmittingAction(null);
      }
    },
    [
      submitting,
      saving,
      sessionResult,
      session?.noWrite,
      hasSavedToDisk,
      unsavedDiskFiles.size,
      pausedDraftBanner,
      unconsumedDraftId,
      comments,
      generalNote,
      autoClose,
      toWireContent,
      mode,
      selectedFile,
      fromRev,
      toRev,
      verifiedPriorIds,
      consumedDraftId,
      restoredEditedFiles,
      hasDirtyInlineEdit,
    ],
  );

  const handleToggleVerifiedPrior = useCallback((id: string) => {
    setVerifiedPriorIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleRestorePausedDraft = useCallback(() => {
    const draft = pausedDraftBanner;
    if (!draft || !session) return;

    setComments((prev) => {
      const existingIds = new Set(prev.map((c) => c.id));
      const additions = draft.comments
        .filter((c) => !existingIds.has(c.id))
        .map((c) => {
          if (c.anchor.kind !== "span") return c;
          const loaded = draftContentsRef.current.get(c.filePath);
          if (loaded === undefined) return c;
          const from = c.anchor.from ?? 0;
          const to = c.anchor.to ?? from;
          if (from >= 0 && to <= loaded.length && loaded.slice(from, to) === c.anchor.quote) {
            return c;
          }
          const relocated = relocateSpanInText(loaded, c.anchor);
          if (
            !c.anchor.quote ||
            loaded.slice(relocated.from, relocated.to) !== c.anchor.quote
          ) {
            return c;
          }
          const recomputed = buildSpanAnchor(loaded, relocated.from, relocated.to, c.anchor.quote);
          return {
            ...c,
            anchor: {
              ...c.anchor,
              ...recomputed,
            },
          };
        });
      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
    if (draft.generalNote?.trim()) {
      const draftNote = draft.generalNote.trim();
      setGeneralNote((prev) => {
        const current = prev.trim();
        if (!current) return draftNote;
        if (current === draftNote || current.includes(draftNote)) return prev;
        return `${current}\n\n${draftNote}`;
      });
    }
    const priorMatches =
      !draft.fromSession || session.priorSession?.sessionId === draft.fromSession;
    if (
      priorMatches &&
      draft.fromSession &&
      session.priorSession &&
      draft.verifiedPriorIds.length > 0
    ) {
      const validIds = new Set(session.priorSession.comments.map((c) => c.id));
      setVerifiedPriorIds((prev) => {
        const next = new Set(prev);
        for (const id of draft.verifiedPriorIds) {
          if (validIds.has(id)) next.add(id);
        }
        return next;
      });
    }
    if (
      draft.selectedFile &&
      (session.files.some((f) => f.path === draft.selectedFile) ||
        draft.comments.some((c) => c.filePath === draft.selectedFile))
    ) {
      resumedSelectedFileRef.current = draft.selectedFile;
      setSelectedFile(draft.selectedFile);
    }
    const availableRevs = new Set([
      "working",
      "staged",
      "EMPTY",
      ...session.revisions.map((r) => r.id),
    ]);
    const revsRestored = availableRevs.has(draft.fromRev) && availableRevs.has(draft.toRev);
    if (revsRestored) {
      setFromRev(draft.fromRev);
      setToRev(draft.toRev);
    }
    if (draft.mode === "review" && canReview) {
      setMode("review");
    } else if (draft.mode === "edit") {
      setMode("edit");
    }
    if (draft.editedFiles && draft.editedFiles.length > 0) {
      setRestoredEditedFiles((prev) => Array.from(new Set([...prev, ...draft.editedFiles!])));
    }
    // Only mark the saved draft consumed if all required snapshot/range context was restored;
    // otherwise remember it as unconsumed so Pause still asks before overwriting and Finish leaves it intact.
    if (priorMatches && (draft.mode === "edit" || revsRestored)) {
      setConsumedDraftId(draft.id);
      setUnconsumedDraftId(null);
    } else {
      setUnconsumedDraftId(draft.id);
    }
    setPausedDraftBanner(null);
    if (
      (draft.comments.length > 0 || Boolean(draft.generalNote?.trim())) &&
      getViewportWidth() >= NARROW_OVERLAY_MAX_WIDTH
    ) {
      setRightCollapsed(false);
    }
  }, [pausedDraftBanner, session, canReview]);

  const handleDiscardPausedDraft = useCallback(async () => {
    if (discardingDraft) return;
    const draftId = pausedDraftBanner?.id;
    if (!draftId) return;
    setDiscardingDraft(true);
    try {
      await discardPausedDraft(draftId);
      setPausedDraftBanner(null);
      setUnconsumedDraftId((prev) => (prev === draftId ? null : prev));
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscardingDraft(false);
    }
  }, [discardingDraft, pausedDraftBanner?.id]);

  // Global keyboard shortcuts: Cmd+S, ? (help), Esc (dismiss overlays/drawers)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (helpOpen) return;
        void handleSaveToDisk();
        return;
      }
      if (
        Boolean(session) &&
        !sessionResult &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key === "?" &&
        !isTypingKeyboardEvent(e)
      ) {
        e.preventDefault();
        setAppearanceOpen(false);
        setHelpOpen((open) => !open);
        return;
      }
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (helpOpen) {
          e.preventDefault();
          setHelpOpen(false);
          return;
        }
        if (appearanceOpen) {
          e.preventDefault();
          setAppearanceOpen(false);
          appearanceBtnRef.current?.focus();
          return;
        }
        if (isOverlayMode && (!sidebarCollapsed || !rightCollapsed)) {
          e.preventDefault();
          setSidebarCollapsed(true);
          setRightCollapsed(true);
        }
      }
    };
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (helpOpen && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setHelpOpen(false);
        return;
      }
      if (appearanceOpen && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAppearanceOpen(false);
        appearanceBtnRef.current?.focus();
        return;
      }
      if (confirmingSend && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setConfirmingSend(false);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    handleSaveToDisk,
    session,
    sessionResult,
    helpOpen,
    appearanceOpen,
    confirmingSend,
    isOverlayMode,
    sidebarCollapsed,
    rightCollapsed,
  ]);

  // Tree entries to display depending on mode & toggle
  const sidebarEntries = useMemo<TreeFileEntry[]>(() => {
    if (!session) return [];
    if (mode === "edit" || reviewShowAllFiles) {
      return session.files;
    }
    return effectiveReviewEntries;
  }, [session, mode, reviewShowAllFiles, effectiveReviewEntries]);

  const openLeftSidebar = useCallback(() => {
    setSidebarCollapsed(false);
    if (isOverlayMode) {
      setRightCollapsed(true);
    }
  }, [isOverlayMode]);

  const openRightSidebar = useCallback(() => {
    setRightCollapsed(false);
    if (isOverlayMode) {
      setSidebarCollapsed(true);
    }
  }, [isOverlayMode]);

  const handleSelectFile = useCallback(
    (path: string) => {
      setSelectedFile(path);
      if (isOverlayMode) {
        setSidebarCollapsed(true);
      }
    },
    [isOverlayMode],
  );

  const handleSelectCommentFromSurface = useCallback(
    (commentId: string | null) => {
      setActiveCommentId(commentId);
      if (commentId) {
        openRightSidebar();
      }
    },
    [openRightSidebar],
  );

  const handleCancelAutoClose = useCallback(() => {
    setAutoCloseCountdown(null);
    clearAutoCloseBlockedTimer();
  }, [clearAutoCloseBlockedTimer]);

  const handleToggleAutoClose = useCallback(
    (next: boolean) => {
      setAutoClose(next);
      if (!next) {
        setAutoCloseCountdown(null);
        clearAutoCloseBlockedTimer();
        setAutoCloseBlocked(false);
      }
    },
    [clearAutoCloseBlockedTimer],
  );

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
  const priorCommentCount = session.priorSession?.comments.length ?? 0;
  const rightToggleBadgeCount = comments.length > 0 ? comments.length : priorCommentCount;
  const expandAnnotationsLabel =
    comments.length > 0
      ? `Expand annotations panel (${comments.length} ${comments.length === 1 ? "annotation" : "annotations"})`
      : priorCommentCount > 0
        ? `Expand annotations panel (${priorCommentCount} prior ${priorCommentCount === 1 ? "comment" : "comments"})`
        : "Expand annotations panel";

  const hasOpenOverlayDrawer = isOverlayMode && (!sidebarCollapsed || !rightCollapsed);

  return (
    <div className="tx-shell">
      <header className="tx-topbar">
        <div className="tx-topbar-left">
          {sidebarCollapsed && (
            <button
              type="button"
              className="tx-icon-btn"
              onClick={openLeftSidebar}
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
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="22"
                height="22"
                viewBox="0 0 64 64"
                fill="none"
                aria-hidden="true"
              >
                <rect width="64" height="64" rx="14" fill="#164A33" />
                <rect
                  x="2"
                  y="2"
                  width="60"
                  height="60"
                  rx="12"
                  stroke="#57C288"
                  strokeOpacity="0.3"
                  strokeWidth="1.5"
                />
                <path
                  d="M14 21.5H23.5V26.2C26 21.6 29.8 19 34.2 19C36.7 19 38.4 20.3 38.4 22.6C38.4 24.8 36.7 26.2 34.6 26.2C32.7 26.2 31.8 25 30.2 25C27.1 25 24.2 27.9 24.2 33.4V41.5H28.5V45.5H14V41.5H17.5V25.5H14V21.5Z"
                  fill="#F5F3EC"
                />
                <path
                  d="M40.5 18.5L45.5 13.5M45 23.5L50 18.5"
                  stroke="#6ED39B"
                  strokeWidth="3.8"
                  strokeLinecap="round"
                />
                <line
                  x1="14"
                  y1="52.3"
                  x2="50"
                  y2="52.3"
                  stroke="#E06D4F"
                  strokeWidth="3.8"
                  strokeLinecap="round"
                />
              </svg>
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
            disabled={!canReview}
            onClick={() => {
              if (canReview) enterReviewMode();
            }}
            title={
              canReview
                ? session.isGitRepo
                  ? "Review git revisions and diffs"
                  : "Review changes since prior session snapshot"
                : "Git repository or prior session snapshot required for review"
            }
          >
            Review
            {canReview && effectiveReviewEntries.length > 0 && (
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

          <div className="tx-popover-anchor" ref={appearanceAnchorRef}>
            <button
              ref={appearanceBtnRef}
              type="button"
              className={`tx-icon-btn tx-appearance-btn ${appearanceOpen ? "is-active" : ""}`}
              onClick={() => {
                setHelpOpen(false);
                setAppearanceOpen((open) => !open);
              }}
              title="Appearance (theme & typeface)"
              aria-label="Appearance"
              aria-haspopup="dialog"
              aria-expanded={appearanceOpen}
            >
              Aa
            </button>
            {appearanceOpen && (
              <div
                className="tx-appearance-popover"
                role="dialog"
                aria-label="Appearance settings"
                style={
                  appearancePos
                    ? {
                        top: appearancePos.top,
                        left: appearancePos.left,
                        width: appearancePos.width,
                        maxHeight: appearancePos.maxHeight,
                      }
                    : undefined
                }
              >
                <div className="tx-popover-section">
                  <span className="tx-popover-label">Theme</span>
                  <div className="tx-segmented tx-popover-segmented" role="group" aria-label="Theme">
                    <button
                      type="button"
                      className={`tx-seg-btn ${theme === "dark" ? "is-active" : ""}`}
                      onClick={() => setTheme("dark")}
                      aria-pressed={theme === "dark"}
                    >
                      Dark
                    </button>
                    <button
                      type="button"
                      className={`tx-seg-btn ${theme === "light" ? "is-active" : ""}`}
                      onClick={() => setTheme("light")}
                      aria-pressed={theme === "light"}
                    >
                      Light
                    </button>
                  </div>
                </div>

                <div className="tx-popover-section">
                  <span className="tx-popover-label">Code typeface</span>
                  <div className="tx-font-option-list" role="radiogroup" aria-label="Code typeface">
                    {CODE_FONT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={codeFont === opt.id}
                        className={`tx-font-option ${codeFont === opt.id ? "is-active" : ""}`}
                        data-font-preview={opt.id}
                        onClick={() => setCodeFont(opt.id)}
                      >
                        <span>{opt.label}</span>
                        {codeFont === opt.id && (
                          <span className="tx-font-option-check" aria-hidden="true">
                            ✓
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`tx-icon-btn tx-help-btn ${helpOpen ? "is-active" : ""}`}
            onClick={() => {
              setAppearanceOpen(false);
              setHelpOpen((open) => !open);
            }}
            title="Help & shortcuts (?)"
            aria-label="Help & shortcuts"
            aria-expanded={helpOpen}
          >
            ?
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
          <button
            type="button"
            className="tx-btn tx-btn-secondary"
            disabled={submitting || saving}
            onClick={() => void handleFinish("pause")}
            title={
              session.noWrite
                ? "Save draft notes and review progress locally to continue later (--no-write)"
                : "Save edits, draft notes, and review progress locally to continue later"
            }
          >
            {submittingAction === "pause" ? "Pausing…" : "Pause"}
          </button>
          {!session.noWrite && (
            <button
              type="button"
              className="tx-btn tx-btn-secondary"
              disabled={submitting || saving}
              onClick={() => void handleFinish("save_only")}
              title="Save edits to disk and end the session without requesting another agent turn"
            >
              {submittingAction === "save_only" ? "Saving…" : "Done"}
            </button>
          )}
          <button
            ref={sendBtnRef}
            type="button"
            className={`tx-btn tx-btn-primary ${confirmingSend ? "tx-btn-confirming" : ""}`}
            disabled={submitting || saving}
            onClick={() => {
              if (!confirmingSend) {
                setConfirmingSend(true);
                return;
              }
              setConfirmingSend(false);
              void handleFinish("finish");
            }}
            title={
              confirmingSend
                ? "Click again to send to the agent (Esc or click away to cancel)"
                : session.noWrite
                  ? "Send diffs and annotations to the agent without writing files to disk (requires second click to confirm)"
                  : "Save edits to disk and send diffs + annotations to the agent (requires second click to confirm)"
            }
          >
            {submittingAction === "finish"
              ? "Sending…"
              : confirmingSend
                ? "Confirm?"
                : "Send"}
          </button>
          {rightCollapsed && (
            <button
              type="button"
              className={
                rightToggleBadgeCount > 0 ? "tx-icon-btn tx-icon-btn-badged" : "tx-icon-btn"
              }
              onClick={openRightSidebar}
              title={expandAnnotationsLabel}
              aria-label={expandAnnotationsLabel}
            >
              {rightToggleBadgeCount > 0 && (
                <span className="tx-icon-btn-badge" aria-hidden="true">
                  {rightToggleBadgeCount}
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

      <div
        className={submitting ? "tx-workspace is-submitting" : "tx-workspace"}
        aria-busy={submitting || undefined}
        ref={workspaceRef}
      >
        {hasOpenOverlayDrawer && (
          <div
            className="tx-drawer-backdrop"
            onClick={() => {
              setSidebarCollapsed(true);
              setRightCollapsed(true);
            }}
            aria-hidden="true"
          />
        )}

        <FileTreePanel
          mode={mode}
          entries={sidebarEntries}
          selectedFile={selectedFile}
          dirtyFiles={dirtyFiles}
          commentCounts={commentCounts}
          reviewShowAllFiles={reviewShowAllFiles}
          onToggleReviewShowAllFiles={setReviewShowAllFiles}
          onSelectFile={handleSelectFile}
          theme={theme}
          collapsed={sidebarCollapsed}
          onCollapse={() => setSidebarCollapsed(true)}
          width={leftWidth}
          isOverlay={isOverlayMode}
        />

        {!sidebarCollapsed && !isOverlayMode && (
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
          {pausedDraftBanner && (
            <div className="tx-draft-banner" role="status">
              <span className="tx-draft-banner-text">
                Paused draft from{" "}
                {new Date(pausedDraftBanner.pausedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                {(() => {
                  const parts: string[] = [];
                  if (pausedDraftBanner.comments.length > 0) {
                    parts.push(
                      `${pausedDraftBanner.comments.length} note${pausedDraftBanner.comments.length === 1 ? "" : "s"}`,
                    );
                  }
                  if (pausedDraftBanner.verifiedPriorIds.length > 0) {
                    parts.push(`${pausedDraftBanner.verifiedPriorIds.length} verified`);
                  }
                  if (pausedDraftBanner.generalNote?.trim()) {
                    parts.push("general note");
                  }
                  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
                })()}
                {pausedDraftBanner.fromSession &&
                  session.priorSession?.sessionId !== pausedDraftBanner.fromSession && (
                    <span className="tx-draft-banner-hint">
                      {" "}
                      (use <code>rovancs resume</code> for full snapshot diff)
                    </span>
                  )}
              </span>
              <div className="tx-draft-banner-actions">
                <button
                  type="button"
                  className="tx-btn tx-btn-secondary tx-draft-banner-btn"
                  onClick={handleRestorePausedDraft}
                  disabled={discardingDraft}
                >
                  Restore
                </button>
                <button
                  type="button"
                  className="tx-btn tx-btn-ghost tx-draft-banner-btn"
                  onClick={() => void handleDiscardPausedDraft()}
                  disabled={discardingDraft}
                >
                  {discardingDraft ? "Discarding…" : "Discard"}
                </button>
              </div>
            </div>
          )}
          {resumeWarning && (
            <div className="tx-draft-banner is-warning" role="status">
              <span className="tx-draft-banner-text">{resumeWarning}</span>
              <button
                type="button"
                className="tx-btn tx-btn-ghost tx-draft-banner-btn"
                onClick={() => setResumeWarning(null)}
              >
                Dismiss
              </button>
            </div>
          )}
          {mode === "edit" ? (
            !selectedFile ? (
              <div className="tx-empty-state">
                <p className="tx-empty-title">No file selected</p>
                <p className="tx-empty-sub">Choose a file from the sidebar.</p>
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
              isGitRepo={session.isGitRepo}
              priorSession={session.priorSession}
              jumpRequest={diffJumpRequest}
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

        {!rightCollapsed && !isOverlayMode && (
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
          priorSession={session.priorSession}
          verifiedPriorIds={verifiedPriorIds}
          onToggleVerifiedPrior={handleToggleVerifiedPrior}
          selectedFile={selectedFile}
          activeCommentId={activeCommentId}
          editedFileCount={dirtyFiles.size}
          generalNote={generalNote}
          onChangeGeneralNote={setGeneralNote}
          onJumpToComment={handleJumpToComment}
          onJumpToPriorComment={handleJumpToPriorComment}
          onUpdateComment={handleUpdateComment}
          onDeleteComment={handleDeleteComment}
          onDirtyInlineEditChange={setHasDirtyInlineEdit}
          collapsed={rightCollapsed}
          onCollapse={() => setRightCollapsed(true)}
          width={rightWidth}
          isOverlay={isOverlayMode}
        />
      </div>

      {helpOpen && !sessionResult && <HelpOverlay onClose={() => setHelpOpen(false)} />}

      {sessionResult && (
        <FinishSummary
          result={sessionResult}
          noWrite={session.noWrite}
          revertedFileCount={sessionResult.revertedFileCount ?? 0}
          skippedRevertCount={sessionResult.skippedRevertCount ?? 0}
          autoClose={autoClose}
          autoCloseCountdown={autoCloseCountdown}
          autoCloseBlocked={autoCloseBlocked}
          onToggleAutoClose={handleToggleAutoClose}
          onCancelAutoClose={handleCancelAutoClose}
        />
      )}
    </div>
  );
}
