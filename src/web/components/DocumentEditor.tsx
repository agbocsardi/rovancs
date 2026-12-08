import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  syntaxHighlighting,
} from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { tags } from "@lezer/highlight";
import { MultiFileDiff, type FileContents } from "@pierre/diffs/react";
import type { CommentAnchor, CommentItem } from "../../shared/types.js";
import {
  buildSpanAnchor,
  clampSpan,
  findNearestQuoteSpan,
  formatLineRange,
  relocateSpanInText,
  sliceStartSafe,
} from "../lib/anchors.js";

export interface AnchorSpan {
  id: string;
  from: number;
  to: number;
  quote?: string;
}

export type EditorJumpRequest =
  | { kind: "comment"; commentId: string; nonce: number }
  | {
      kind: "line";
      filePath: string;
      startLine: number;
      endLine: number;
      quote?: string;
      nonce: number;
    };

export interface DocumentEditorProps {
  filePath: string;
  baseContent: string;
  content: string;
  comments: CommentItem[];
  activeCommentId: string | null;
  jumpRequest: EditorJumpRequest | null;
  theme: "dark" | "light";
  onChangeContent: (filePath: string, nextContent: string) => void;
  onSyncAnchors: (
    filePath: string,
    updates: { id: string; from: number; to: number }[],
    nextDoc: string,
  ) => void;
  onAddComment: (filePath: string, body: string, anchor: CommentAnchor) => void;
  onSelectComment: (commentId: string | null) => void;
  onResetFileDraft: (filePath: string) => void;
}

const syncAnchorsEffect = StateEffect.define<{
  spans: AnchorSpan[];
  activeId: string | null;
}>();

interface AnchorsFieldState {
  spans: AnchorSpan[];
  activeId: string | null;
  decorations: DecorationSet;
}

function buildAnchorDecorations(
  spans: AnchorSpan[],
  activeId: string | null,
  doc: { length: number; sliceString: (from: number, to?: number) => string },
): DecorationSet {
  const docLength = doc.length;
  const ranges: { from: number; to: number; deco: Decoration }[] = [];
  for (const span of spans) {
    const from = Math.max(0, Math.min(span.from, docLength));
    const to = Math.max(from, Math.min(span.to, docLength));
    if (to <= from) continue;
    // Skip highlighting stale restored spans whose quote no longer matches the text here
    if (span.quote && doc.sliceString(from, to) !== span.quote) continue;
    const isActive = span.id === activeId;
    ranges.push({
      from,
      to,
      deco: Decoration.mark({
        class: isActive ? "cm-tx-comment-mark is-active" : "cm-tx-comment-mark",
        attributes: { "data-comment-id": span.id },
      }),
    });
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges.map((r) => r.deco.range(r.from, r.to)));
}

const anchorsField = StateField.define<AnchorsFieldState>({
  create() {
    return {
      spans: [],
      activeId: null,
      decorations: Decoration.none,
    };
  },
  update(value, tr) {
    let spans = value.spans;
    let activeId = value.activeId;
    let changed = false;

    if (tr.docChanged && spans.length > 0) {
      const docLen = tr.newDoc.length;
      let docTextCache: string | null = null;
      const getDocText = (): string => {
        if (docTextCache === null) docTextCache = tr.newDoc.toString();
        return docTextCache;
      };
      const insertedRanges: { fromB: number; toB: number }[] = [];
      if (spans.some((s) => s.from === s.to && s.quote)) {
        tr.changes.iterChanges((_fromA, _toA, fromB, toB) => {
          if (toB > fromB) {
            insertedRanges.push({ fromB, toB });
          }
        });
      }

      spans = spans.map((span) => {
        if (span.from === span.to && span.quote && insertedRanges.length > 0) {
          const mappedStart = Math.max(0, Math.min(tr.changes.mapPos(span.from, -1), docLen));
          const mappedEnd = Math.max(mappedStart, Math.min(tr.changes.mapPos(span.to, 1), docLen));
          const docText = getDocText();

          // First check if an inserted range overlapping the collapsed anchor position restores the quote
          for (const range of insertedRanges) {
            if (range.fromB <= mappedEnd && range.toB >= mappedStart) {
              const windowStart = Math.max(0, range.fromB - span.quote.length);
              const windowEnd = Math.min(docLen, range.toB + span.quote.length);
              const slice = docText.slice(windowStart, windowEnd);
              const found = findNearestQuoteSpan(slice, span.quote, Math.max(0, mappedStart - windowStart));
              if (found) {
                const matchStart = windowStart + found.from;
                const matchEnd = windowStart + found.to;
                if (matchEnd > range.fromB && matchStart < range.toB) {
                  return {
                    id: span.id,
                    from: matchStart,
                    to: matchEnd,
                    quote: span.quote,
                  };
                }
              }
            }
          }
        }

        const nextFrom = Math.max(0, Math.min(tr.changes.mapPos(span.from, 1), docLen));
        const nextTo = Math.max(nextFrom, Math.min(tr.changes.mapPos(span.to, -1), docLen));
        return {
          id: span.id,
          from: nextFrom,
          to: nextTo,
          quote: span.quote,
        };
      });
      changed = true;
    }

    for (const effect of tr.effects) {
      if (effect.is(syncAnchorsEffect)) {
        spans = effect.value.spans;
        activeId = effect.value.activeId;
        changed = true;
      }
    }

    if (!changed) {
      return value;
    }

    return {
      spans,
      activeId,
      decorations: buildAnchorDecorations(spans, activeId, tr.newDoc),
    };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const editorialHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--tx-syn-heading)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "700", color: "var(--tx-fg-strong)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.comment, color: "var(--tx-syn-comment)", fontStyle: "italic" },
  { tag: [tags.keyword, tags.tagName], color: "var(--tx-syn-keyword)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--tx-syn-string)" },
  { tag: [tags.number, tags.atom, tags.bool], color: "var(--tx-syn-number)" },
  { tag: [tags.link, tags.url], color: "var(--tx-accent)", textDecoration: "underline" },
  { tag: [tags.monospace, tags.meta], color: "var(--tx-syn-meta)" },
  { tag: [tags.bracket, tags.punctuation], color: "var(--tx-fg-muted)" },
]);

const editorialEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "var(--tx-fg)",
    fontFamily: "var(--tx-font-editor)",
    fontSize: "14.5px",
    lineHeight: "1.7",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "inherit",
    padding: "20px 0 64px",
  },
  ".cm-content": {
    maxWidth: "820px",
    margin: "0 auto",
    padding: "0 32px 0 16px",
    caretColor: "var(--tx-accent)",
  },
  ".cm-line": {
    padding: "1px 4px",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--tx-fg-subtle)",
    borderRight: "1px solid var(--tx-border-subtle)",
    paddingRight: "8px",
    fontFamily: "var(--tx-font-mono)",
    fontSize: "11.5px",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "42px",
    padding: "0 8px 0 12px",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--tx-editor-active-line)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--tx-fg-muted)",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--tx-editor-selection)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-panels": {
    backgroundColor: "var(--tx-bg-elevated)",
    color: "var(--tx-fg)",
    borderColor: "var(--tx-border)",
  },
  ".cm-searchMatch": {
    backgroundColor: "rgba(245, 158, 11, 0.22)",
    outline: "1px solid rgba(245, 158, 11, 0.45)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "rgba(245, 158, 11, 0.38)",
  },
});

function getLanguageExtension(filePath: string): Extension[] {
  const lower = filePath.toLowerCase();
  if (
    lower.endsWith(".tex") ||
    lower.endsWith(".bib") ||
    lower.endsWith(".sty") ||
    lower.endsWith(".cls") ||
    lower.endsWith(".dtx") ||
    lower.endsWith(".ins")
  ) {
    return [StreamLanguage.define(stex)];
  }
  if (lower.endsWith(".md") || lower.endsWith(".mdx") || lower.endsWith(".qmd") || lower.endsWith(".rmd")) {
    return [markdown()];
  }
  return [];
}

interface FloatingSelectionState {
  from: number;
  to: number;
  top: number;
  left: number;
}

export function DocumentEditor({
  filePath,
  baseContent,
  content,
  comments,
  activeCommentId,
  jumpRequest,
  theme,
  onChangeContent,
  onSyncAnchors,
  onAddComment,
  onSelectComment,
  onResetFileDraft,
}: DocumentEditorProps) {
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  const [showMyDiff, setShowMyDiff] = useState(false);
  const [selectionPill, setSelectionPill] = useState<FloatingSelectionState | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerRange, setComposerRange] = useState<{ from: number; to: number } | null>(null);
  const [composerBody, setComposerBody] = useState("");
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastHandledJumpNonceRef = useRef<number | null>(null);
  const suppressingExternalSyncRef = useRef(false);

  // Refs for latest callbacks inside CodeMirror listeners
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const activeCommentIdRef = useRef(activeCommentId);
  activeCommentIdRef.current = activeCommentId;
  const onChangeContentRef = useRef(onChangeContent);
  onChangeContentRef.current = onChangeContent;
  const onSyncAnchorsRef = useRef(onSyncAnchors);
  onSyncAnchorsRef.current = onSyncAnchors;
  const onSelectCommentRef = useRef(onSelectComment);
  onSelectCommentRef.current = onSelectComment;

  const isDirty = content !== baseContent;

  // Never stay trapped in "Show my diff" when switching files or when the file is no longer dirty
  useEffect(() => {
    setShowMyDiff(false);
  }, [filePath]);

  useEffect(() => {
    if (!isDirty && showMyDiff) {
      setShowMyDiff(false);
    }
  }, [isDirty, showMyDiff]);

  const myDiffOldFile = useMemo<FileContents>(
    () => ({
      name: `${filePath} (baseline)`,
      contents: baseContent,
    }),
    [filePath, baseContent],
  );

  const myDiffNewFile = useMemo<FileContents>(
    () => ({
      name: `${filePath} (draft)`,
      contents: content,
    }),
    [filePath, content],
  );

  const myDiffOptions = useMemo(
    () => ({
      theme: { dark: "pierre-dark", light: "pierre-light" } as const,
      themeType: theme,
      diffStyle: "split" as const,
      overflow: "wrap" as const,
      maxLineDiffLength: 10000,
      tokenizeMaxLineLength: 10000,
      hunkSeparators: "line-info" as const,
    }),
    [theme],
  );

  const spanCommentsForFile = useMemo(
    () =>
      comments.filter(
        (c) =>
          c.filePath === filePath &&
          c.anchor.kind === "span" &&
          c.anchor.from != null &&
          c.anchor.to != null,
      ),
    [comments, filePath],
  );

  const updateSelectionPillFromView = useCallback((view: EditorView) => {
    const sel = view.state.selection.main;
    if (sel.empty || sel.to <= sel.from) {
      setSelectionPill(null);
      return;
    }
    const surface = surfaceRef.current;
    if (!surface) return;
    const coords = view.coordsAtPos(sel.to) ?? view.coordsAtPos(sel.from);
    if (!coords) {
      setSelectionPill(null);
      return;
    }
    const rect = surface.getBoundingClientRect();
    // Hide the pill if the selection anchor scrolled out of the visible surface viewport
    if (coords.bottom < rect.top || coords.top > rect.bottom) {
      setSelectionPill(null);
      return;
    }
    const top = Math.max(8, Math.min(rect.height - 44, coords.top - rect.top - 40));
    const left = Math.max(16, Math.min(rect.width - 140, coords.left - rect.left));
    setSelectionPill({
      from: sel.from,
      to: sel.to,
      top,
      left,
    });
  }, []);

  const openComposerForRange = useCallback((from: number, to: number) => {
    if (to <= from) return;
    setComposerRange({ from, to });
    setComposerBody("");
    setComposerOpen(true);
    setSelectionPill(null);
    requestAnimationFrame(() => {
      composerInputRef.current?.focus();
    });
  }, []);

  const openComposerRef = useRef(openComposerForRange);
  openComposerRef.current = openComposerForRange;

  // Recreate EditorView when switching filePath (so each file gets clean history & language mode)
  useEffect(() => {
    const host = editorHostRef.current;
    if (!host) return;

    setSelectionPill(null);
    setComposerOpen(false);
    setComposerRange(null);

    const initialSpans: AnchorSpan[] = commentsRef.current
      .filter(
        (c) =>
          c.filePath === filePath &&
          c.anchor.kind === "span" &&
          c.anchor.from != null &&
          c.anchor.to != null,
      )
      .map((c) => {
        const clamped = clampSpan(content, c.anchor.from!, c.anchor.to!);
        return {
          id: c.id,
          from: clamped.from,
          to: clamped.to,
          quote: c.anchor.quote,
        };
      });

    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        bracketMatching(),
        search({ top: true }),
        EditorView.lineWrapping,
        syntaxHighlighting(editorialHighlightStyle),
        editorialEditorTheme,
        anchorsField,
        ...getLanguageExtension(filePath),
        keymap.of([
          {
            key: "Mod-Shift-m",
            run: (view) => {
              const sel = view.state.selection.main;
              if (!sel.empty && sel.to > sel.from) {
                openComposerRef.current(sel.from, sel.to);
                return true;
              }
              return false;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.domEventHandlers({
          mousedown: (event, view) => {
            const target = event.target as HTMLElement | null;
            const markEl = target?.closest?.("[data-comment-id]") as HTMLElement | null;
            if (markEl) {
              const commentId = markEl.getAttribute("data-comment-id");
              if (commentId) {
                onSelectCommentRef.current(commentId);
              }
            }
            // Let default selection continue
            void view;
            return false;
          },
          scroll: (_event, view) => {
            updateSelectionPillFromView(view);
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            // Keep an open composer's range on the same text while the doc is edited.
            const changes = update.changes;
            setComposerRange((r) => {
              if (!r) return r;
              const from = changes.mapPos(r.from, 1);
              return { from, to: Math.max(from, changes.mapPos(r.to, -1)) };
            });
            if (!suppressingExternalSyncRef.current) {
              const nextDoc = update.state.doc.toString();
              onChangeContentRef.current(filePathRef.current, nextDoc);

              const fieldState = update.state.field(anchorsField);
              if (fieldState.spans.length > 0) {
                const prevSpansById = new Map(
                  update.startState.field(anchorsField).spans.map((s) => [s.id, s]),
                );
                const prevDoc = update.startState.doc;
                const syncable = fieldState.spans.filter((s) => {
                  const prev = prevSpansById.get(s.id);
                  if (!prev || !prev.quote) return true;
                  const boundedFrom = Math.max(0, Math.min(prev.from, prevDoc.length));
                  const boundedTo = Math.max(boundedFrom, Math.min(prev.to, prevDoc.length));
                  // Do not overwrite an already-unmatched restored quote (including EOF-clamped spans)
                  if (prevDoc.sliceString(boundedFrom, boundedTo) === prev.quote) {
                    return true;
                  }
                  const nextFrom = Math.max(0, Math.min(s.from, nextDoc.length));
                  const nextTo = Math.max(nextFrom, Math.min(s.to, nextDoc.length));
                  return nextDoc.slice(nextFrom, nextTo) === prev.quote;
                });
                if (syncable.length > 0) {
                  onSyncAnchorsRef.current(
                    filePathRef.current,
                    syncable.map((s) => ({ id: s.id, from: s.from, to: s.to })),
                    nextDoc,
                  );
                }
              }
            }
          }
          if (update.selectionSet || update.docChanged || update.geometryChanged) {
            updateSelectionPillFromView(update.view);
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });

    view.dispatch({
      effects: syncAnchorsEffect.of({
        spans: initialSpans,
        activeId: activeCommentIdRef.current,
      }),
    });

    viewRef.current = view;

    return () => {
      view.destroy();
      if (viewRef.current === view) {
        viewRef.current = null;
      }
    };
    // Only recreate editor when filePath changes or leaving diff preview
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, showMyDiff]);

  // Keep external content updates in sync if reset/changed outside CM
  useEffect(() => {
    const view = viewRef.current;
    if (!view || showMyDiff) return;
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== content) {
      const relocatedSpans: AnchorSpan[] = commentsRef.current
        .filter(
          (c) =>
            c.filePath === filePath &&
            c.anchor.kind === "span" &&
            c.anchor.from != null &&
            c.anchor.to != null,
        )
        .map((c) => {
          const relocated = relocateSpanInText(content, c.anchor);
          return {
            id: c.id,
            from: relocated.from,
            to: relocated.to,
            quote: c.anchor.quote,
          };
        });

      suppressingExternalSyncRef.current = true;
      try {
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: content },
          effects: syncAnchorsEffect.of({
            spans: relocatedSpans,
            activeId: activeCommentIdRef.current,
          }),
        });
      } finally {
        suppressingExternalSyncRef.current = false;
      }

      const syncableRelocated = relocatedSpans.filter(
        (s) => !s.quote || content.slice(s.from, s.to) === s.quote,
      );
      if (syncableRelocated.length > 0) {
        onSyncAnchorsRef.current(filePath, syncableRelocated, content);
      }
    }
  }, [content, filePath, showMyDiff]);

  // Sync comment list / activeCommentId into CodeMirror anchorsField decorations
  useEffect(() => {
    const view = viewRef.current;
    if (!view || showMyDiff) return;
    const spans: AnchorSpan[] = spanCommentsForFile.map((c) => {
      const clamped = clampSpan(view.state.doc.toString(), c.anchor.from!, c.anchor.to!);
      return {
        id: c.id,
        from: clamped.from,
        to: clamped.to,
        quote: c.anchor.quote,
      };
    });
    view.dispatch({
      effects: syncAnchorsEffect.of({
        spans,
        activeId: activeCommentId,
      }),
    });
  }, [spanCommentsForFile, activeCommentId, showMyDiff]);

  // Handle jump-to-comment and jump-to-line requests
  useEffect(() => {
    if (!jumpRequest) return;
    if (lastHandledJumpNonceRef.current === jumpRequest.nonce) return;

    let targetComment: CommentItem | undefined;
    if (jumpRequest.kind === "comment") {
      targetComment = comments.find((c) => c.id === jumpRequest.commentId && c.filePath === filePath);
      if (!targetComment) return;
    } else if (jumpRequest.filePath !== filePath) {
      return;
    }

    if (showMyDiff) {
      setShowMyDiff(false);
      return;
    }

    const view = viewRef.current;
    if (!view) return;

    const docText = view.state.doc.toString();
    let from = 0;
    let to = 0;
    if (jumpRequest.kind === "comment" && targetComment) {
      if (
        targetComment.anchor.kind === "span" &&
        targetComment.anchor.from != null &&
        targetComment.anchor.to != null
      ) {
        const clamped = clampSpan(docText, targetComment.anchor.from, targetComment.anchor.to);
        from = clamped.from;
        to = clamped.to;
      } else {
        const lineNumber = Math.max(1, Math.min(targetComment.anchor.startLine, view.state.doc.lines));
        const line = view.state.doc.line(lineNumber);
        from = line.from;
        to = line.to;
      }
    } else if (jumpRequest.kind === "line") {
      const startLine = Math.max(1, Math.min(jumpRequest.startLine, view.state.doc.lines));
      const endLine = Math.max(startLine, Math.min(jumpRequest.endLine, view.state.doc.lines));
      const approxFrom = view.state.doc.line(startLine).from;
      const trimmedQuote = jumpRequest.quote?.trim();
      const matched =
        trimmedQuote && trimmedQuote.length > 0
          ? findNearestQuoteSpan(docText, jumpRequest.quote!, approxFrom) ??
            findNearestQuoteSpan(docText, trimmedQuote, approxFrom)
          : null;
      if (matched) {
        from = matched.from;
        to = matched.to;
      } else {
        from = approxFrom;
        to = view.state.doc.line(endLine).to;
      }
    }

    lastHandledJumpNonceRef.current = jumpRequest.nonce;
    view.dispatch({
      selection: EditorSelection.range(from, to),
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
    view.focus();
  }, [jumpRequest, comments, filePath, showMyDiff]);

  const composerAnchorPreview = useMemo(() => {
    if (!composerRange) return null;
    return buildSpanAnchor(content, composerRange.from, composerRange.to);
  }, [composerRange, content]);

  const handleSubmitComment = useCallback(() => {
    if (!composerRange) return;
    const trimmed = composerBody.trim();
    if (!trimmed) return;
    const latestDoc = viewRef.current?.state.doc.toString() ?? content;
    const anchor = buildSpanAnchor(latestDoc, composerRange.from, composerRange.to);
    onAddComment(filePath, trimmed, anchor);
    setComposerOpen(false);
    setComposerRange(null);
    setComposerBody("");
    viewRef.current?.focus();
  }, [composerRange, composerBody, content, onAddComment, filePath]);

  const lineCount = useMemo(
    () => (content.length === 0 ? 1 : content.split(/\r\n|\n|\r/).length),
    [content],
  );
  const wordCount = useMemo(() => {
    const trimmed = content.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [content]);

  return (
    <section className="tx-main-pane" aria-label="Document editor">
      <div className="tx-pane-toolbar">
        <div className="tx-pane-file-info">
          <span className="tx-pane-filepath" title={filePath}>
            {filePath}
          </span>
          {isDirty && <span className="tx-badge tx-badge-accent">Modified</span>}
          <span className="tx-pane-meta">
            {lineCount} lines · {wordCount} words
          </span>
        </div>

        <div className="tx-pane-controls">
          {isDirty && (
            <>
              <button
                type="button"
                className={`tx-chip-btn ${showMyDiff ? "is-active" : ""}`}
                onClick={() => setShowMyDiff((prev) => !prev)}
                title="Preview your live edits compared to the session baseline"
              >
                {showMyDiff ? "Back to editor" : "Show my diff"}
              </button>
              <button
                type="button"
                className="tx-chip-btn tx-chip-btn-subtle"
                onClick={() => onResetFileDraft(filePath)}
                title="Revert unsaved edits in this file back to session baseline"
              >
                Revert
              </button>
            </>
          )}
        </div>
      </div>

      {showMyDiff ? (
        <div className="tx-diff-scroll">
          <div className="tx-diff-container">
            <MultiFileDiff
              oldFile={myDiffOldFile}
              newFile={myDiffNewFile}
              options={myDiffOptions}
            />
          </div>
        </div>
      ) : (
        <div className="tx-editor-surface" ref={surfaceRef}>
          <div className="tx-editor-host" ref={editorHostRef} />

          {selectionPill && !composerOpen && (
            <button
              type="button"
              className="tx-selection-pill"
              style={{ top: selectionPill.top, left: selectionPill.left }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openComposerForRange(selectionPill.from, selectionPill.to)}
            >
              <span className="tx-selection-pill-plus">+</span> Comment
              <kbd className="tx-kbd">⌘⇧M</kbd>
            </button>
          )}

          {composerOpen && composerAnchorPreview && (
            <div
              className="tx-comment-popover"
              role="dialog"
              aria-label="Add comment"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setComposerOpen(false);
                  setComposerRange(null);
                  viewRef.current?.focus();
                }
              }}
            >
              <div className="tx-comment-popover-header">
                <span className="tx-comment-popover-title">
                  Comment on {formatLineRange(composerAnchorPreview)}
                </span>
                <button
                  type="button"
                  className="tx-icon-btn"
                  onClick={() => {
                    setComposerOpen(false);
                    setComposerRange(null);
                    viewRef.current?.focus();
                  }}
                  aria-label="Close comment composer"
                >
                  ×
                </button>
              </div>
              <blockquote className="tx-comment-quote">
                {composerAnchorPreview.quote.length > 220
                  ? `${sliceStartSafe(composerAnchorPreview.quote, 220)}…`
                  : composerAnchorPreview.quote}
              </blockquote>
              <textarea
                ref={composerInputRef}
                data-draft-composer="true"
                className="tx-textarea"
                rows={3}
                placeholder="Add a comment…"
                value={composerBody}
                onChange={(e) => setComposerBody(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleSubmitComment();
                  }
                }}
              />
              <div className="tx-comment-popover-footer">
                <div className="tx-btn-row">
                  <button
                    type="button"
                    className="tx-btn tx-btn-ghost"
                    onClick={() => {
                      setComposerOpen(false);
                      setComposerRange(null);
                      viewRef.current?.focus();
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="tx-btn tx-btn-primary"
                    disabled={!composerBody.trim()}
                    onClick={handleSubmitComment}
                  >
                    Add comment
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
