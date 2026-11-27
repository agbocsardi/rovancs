import { useEffect, useMemo, useRef, useState } from "react";
import {
  FileTree,
  useFileTree,
  useFileTreeSearch,
} from "@pierre/trees/react";
import {
  prepareFileTreeInput,
  type FileTreeRowDecoration,
  type GitStatus,
  type GitStatusEntry,
} from "@pierre/trees";
import type { FileChangeStatus, SessionMode, TreeFileEntry } from "../../shared/types.js";

export interface FileTreePanelProps {
  mode: SessionMode;
  workspaceName: string;
  entries: TreeFileEntry[];
  selectedFile: string | null;
  dirtyFiles: ReadonlySet<string>;
  commentCounts: ReadonlyMap<string, number>;
  reviewShowAllFiles: boolean;
  onToggleReviewShowAllFiles: (showAll: boolean) => void;
  onSelectFile: (path: string) => void;
  theme: "dark" | "light";
  collapsed: boolean;
  onCollapse: () => void;
  width: number;
}

function toPierreGitStatus(status: FileChangeStatus): GitStatus | null {
  switch (status) {
    case "added":
      return "added";
    case "modified":
      return "modified";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "untracked":
      return "untracked";
    case "unchanged":
    default:
      return null;
  }
}

function computeInitialExpandedPaths(paths: readonly string[]): string[] {
  const expandAll = paths.length <= 60;
  const dirs = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    const maxDepth = expandAll ? parts.length - 1 : Math.min(2, parts.length - 1);
    let current = "";
    for (let i = 0; i < maxDepth; i++) {
      current = current ? `${current}/${parts[i]}` : parts[i];
      dirs.add(`${current}/`);
    }
  }
  return Array.from(dirs);
}

export function FileTreePanel({
  mode,
  workspaceName,
  entries,
  selectedFile,
  dirtyFiles,
  commentCounts,
  reviewShowAllFiles,
  onToggleReviewShowAllFiles,
  onSelectFile,
  theme,
  collapsed,
  onCollapse,
  width,
}: FileTreePanelProps) {
  const [searchText, setSearchText] = useState("");

  const paths = useMemo(() => entries.map((e) => e.path), [entries]);
  const filePathSet = useMemo(() => new Set(paths), [paths]);

  const gitStatusEntries = useMemo<GitStatusEntry[]>(() => {
    const list: GitStatusEntry[] = [];
    for (const entry of entries) {
      const mapped = toPierreGitStatus(entry.status);
      if (mapped != null) {
        list.push({ path: entry.path, status: mapped });
      }
    }
    return list;
  }, [entries]);

  const dirtyRef = useRef(dirtyFiles);
  dirtyRef.current = dirtyFiles;
  const commentCountsRef = useRef(commentCounts);
  commentCountsRef.current = commentCounts;
  const fileSetRef = useRef(filePathSet);
  fileSetRef.current = filePathSet;
  const onSelectRef = useRef(onSelectFile);
  onSelectRef.current = onSelectFile;

  const { model } = useFileTree({
    paths,
    initialExpansion: "closed",
    initialExpandedPaths: computeInitialExpandedPaths(paths),
    flattenEmptyDirectories: true,
    initialSelectedPaths: selectedFile ? [selectedFile] : [],
    gitStatus: gitStatusEntries,
    search: false,
    fileTreeSearchMode: "hide-non-matches",
    stickyFolders: true,
    density: "compact",
    icons: {
      set: "standard",
      colored: true,
    },
    renderRowDecoration: ({ item }): FileTreeRowDecoration | null => {
      if (item.kind !== "file") return null;
      const isDirty = dirtyRef.current.has(item.path);
      const count = commentCountsRef.current.get(item.path) ?? 0;
      if (!isDirty && count === 0) return null;

      const parts: { text: string; color?: string }[] = [];
      if (isDirty) {
        parts.push({
          text: "●",
          color: "var(--tx-accent)",
        });
      }
      if (count > 0) {
        parts.push({
          text: `${isDirty ? " " : ""}${count}`,
          color: "var(--tx-fg-muted)",
        });
      }

      const titleParts: string[] = [];
      if (isDirty) titleParts.push("Unsaved edits");
      if (count > 0) titleParts.push(`${count} comment${count === 1 ? "" : "s"}`);

      return {
        text: parts.map((p) => p.text).join(""),
        parts,
        title: titleParts.join(" · "),
      };
    },
    onSelectionChange: (selectedPaths) => {
      const firstFile = selectedPaths.find((p) => fileSetRef.current.has(p));
      if (firstFile && firstFile !== selectedFileRef.current) {
        onSelectRef.current(firstFile);
      }
    },
  });

  const selectedFileRef = useRef(selectedFile);
  selectedFileRef.current = selectedFile;

  const treeSearch = useFileTreeSearch(model);
  const treeSearchValueRef = useRef(treeSearch.value);
  treeSearchValueRef.current = treeSearch.value;

  const pathsKey = useMemo(() => paths.join("\0"), [paths]);
  const prevPathsKeyRef = useRef<string>(pathsKey);

  useEffect(() => {
    if (prevPathsKeyRef.current === pathsKey) return;
    prevPathsKeyRef.current = pathsKey;
    const prepared = prepareFileTreeInput(paths, {
      flattenEmptyDirectories: true,
    });
    const activeSearch = treeSearchValueRef.current;
    if (activeSearch) {
      model.setSearch(null);
    }
    model.resetPaths({
      preparedInput: prepared,
      initialExpandedPaths: computeInitialExpandedPaths(paths),
    });
    if (activeSearch) {
      model.setSearch(activeSearch);
    }
  }, [model, paths, pathsKey]);

  useEffect(() => {
    model.setGitStatus(gitStatusEntries);
  }, [model, gitStatusEntries]);

  // Re-render row decorations when dirtyFiles or commentCounts change.
  // FileTree.setGitStatus checks reference equality (`nextGitStatusState === this.#gitStatusState`),
  // so toggling labels triggers an immediate re-render without mutating git statuses.
  useEffect(() => {
    model.setLabels(undefined);
  }, [model, dirtyFiles, commentCounts]);

  // Sync external selectedFile into the tree selection
  useEffect(() => {
    if (!selectedFile || !fileSetRef.current.has(selectedFile)) return;
    const item = model.getItem(selectedFile);
    if (item && !item.isSelected()) {
      for (const prev of model.getSelectedPaths()) {
        model.getItem(prev)?.deselect();
      }
      item.select();
    }
  }, [model, selectedFile, pathsKey]);

  // Sync external search box with @pierre/trees search
  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed.length > 0) {
      treeSearch.setValue(trimmed);
    } else if (treeSearch.value) {
      treeSearch.setValue(null);
    }
  }, [searchText, treeSearch]);

  const modifiedOrAnnotatedFiles = useMemo(() => {
    return entries.filter((e) => dirtyFiles.has(e.path) || (commentCounts.get(e.path) ?? 0) > 0);
  }, [entries, dirtyFiles, commentCounts]);

  const treeStyles = useMemo<React.CSSProperties>(() => {
    return {
      colorScheme: theme,
      "--trees-bg-override": "transparent",
      "--trees-fg-override": "var(--tx-fg)",
      "--trees-fg-muted-override": "var(--tx-fg-muted)",
      "--trees-accent-override": "var(--tx-accent)",
      "--trees-selected-bg-override": "var(--tx-tree-selected)",
      "--trees-selected-fg-override": "var(--tx-fg-strong)",
      "--trees-bg-muted-override": "var(--tx-hover)",
      "--trees-border-color-override": "var(--tx-border)",
      "--trees-font-family-override": "var(--tx-font-ui)",
      "--trees-font-size-override": "13.5px",
      "--trees-padding-inline-override": "8px",
      "--trees-row-height": "28px",
    } as React.CSSProperties;
  }, [theme]);

  if (collapsed) {
    return null;
  }

  return (
    <aside
      className="tx-sidebar tx-sidebar-left"
      style={{ width }}
      aria-label="Workspace files"
    >
      <div className="tx-sidebar-header">
        <div className="tx-sidebar-title-group">
          <span className="tx-sidebar-title">
            {mode === "review" && !reviewShowAllFiles ? "Changed files" : "Files"}
          </span>
          <span className="tx-pill-count" title={`${entries.length} files`}>
            {entries.length}
          </span>
        </div>
        <div className="tx-sidebar-actions">
          {mode === "review" && (
            <button
              type="button"
              className={`tx-chip-btn ${reviewShowAllFiles ? "is-active" : ""}`}
              onClick={() => onToggleReviewShowAllFiles(!reviewShowAllFiles)}
              title={
                reviewShowAllFiles
                  ? "Showing all workspace files — click to show only changed files"
                  : "Showing changed files — click to show all workspace files"
              }
            >
              {reviewShowAllFiles ? "Changed" : "All"}
            </button>
          )}
          <button
            type="button"
            className="tx-icon-btn"
            onClick={onCollapse}
            title="Collapse file sidebar"
            aria-label="Collapse file sidebar"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>

      <div className="tx-tree-search-wrap">
        <svg className="tx-tree-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none">
          <circle cx="7" cy="7" r="4.75" stroke="currentColor" strokeWidth="1.4" />
          <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
        <input
          type="text"
          className="tx-tree-search-input"
          placeholder={`Filter ${workspaceName}…`}
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && searchText) {
              setSearchText("");
              e.stopPropagation();
            }
          }}
        />
        {searchText && (
          <button
            type="button"
            className="tx-tree-search-clear"
            onClick={() => setSearchText("")}
            aria-label="Clear filter"
          >
            ×
          </button>
        )}
      </div>

      {modifiedOrAnnotatedFiles.length > 0 && (
        <div className="tx-active-files-strip">
          <div className="tx-active-files-label">Session activity</div>
          <div className="tx-active-files-list">
            {modifiedOrAnnotatedFiles.map((entry) => {
              const isDirty = dirtyFiles.has(entry.path);
              const count = commentCounts.get(entry.path) ?? 0;
              const isSelected = entry.path === selectedFile;
              const shortName = entry.path.split("/").pop() ?? entry.path;
              return (
                <button
                  key={entry.path}
                  type="button"
                  className={`tx-active-file-chip ${isSelected ? "is-selected" : ""}`}
                  onClick={() => onSelectFile(entry.path)}
                  title={entry.path}
                >
                  {isDirty && <span className="tx-dot-dirty" title="Unsaved draft edit" />}
                  <span className="tx-active-file-name">{shortName}</span>
                  {count > 0 && <span className="tx-active-file-count">{count}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="tx-tree-container">
        {entries.length === 0 ? (
          <div className="tx-tree-empty">
            {mode === "review"
              ? "No changed files in this revision range."
              : "No files in workspace."}
          </div>
        ) : (
          <FileTree model={model} className="tx-pierre-tree" style={treeStyles} />
        )}
      </div>
    </aside>
  );
}
