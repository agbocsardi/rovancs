export type SessionMode = "edit" | "review";

export type RevisionKind = "working" | "staged" | "commit" | "turn" | "empty";

export interface RevisionRef {
  id: string;
  label: string;
  kind: RevisionKind;
  shortHash?: string;
  summary?: string;
  timestamp?: string;
  parentId?: string | null;
}

export type FileChangeStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "unchanged";

export interface TreeFileEntry {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  hasComments?: boolean;
  isDirty?: boolean;
}

export interface DocumentState {
  path: string;
  baseContent: string;
  currentContent: string;
  existsOnDisk: boolean;
}

export interface CommentAnchor {
  kind: "span" | "line";
  /** For "span" anchors in the editor (0-based character offsets in current draft). */
  from?: number;
  to?: number;
  /** 1-based line numbers (updated on finish or from diff selection). */
  startLine: number;
  endLine: number;
  /** Exact quoted text anchored to (or line snippet). */
  quote: string;
  /** Surrounding context to help agents locate the passage unambiguously. */
  contextBefore?: string;
  contextAfter?: string;
  /** When anchored in a diff view. */
  side?: "additions" | "deletions";
  /** Revision IDs if anchored while viewing a specific diff range. */
  fromRev?: string;
  toRev?: string;
}

export interface CommentItem {
  id: string;
  filePath: string;
  body: string;
  anchor: CommentAnchor;
  createdAt: string;
}

export interface PriorCommentItem {
  refId: string;
  id: string;
  filePath: string;
  body: string;
  anchor: CommentAnchor;
  createdAt: string;
  agentReply?: string;
}

export interface PriorSessionContext {
  sessionId: string;
  snapshotRev: string;
  timestamp: string;
  generalNote?: string;
  comments: PriorCommentItem[];
}

export interface SessionInitPayload {
  sessionId: string;
  mode: SessionMode;
  workspaceRoot: string;
  workspaceName: string;
  isGitRepo: boolean;
  noWrite: boolean;
  /** True when mid-session saves exist that Cancel would revert (survives reloads). */
  hasSavedToDisk: boolean;
  initialFile: string | null;
  targetFiles: string[];
  files: TreeFileEntry[];
  revisions: RevisionRef[];
  defaultFromRev: string;
  defaultToRev: string;
  priorSession?: PriorSessionContext;
}

export interface DiffFileResponse {
  path: string;
  oldPath?: string;
  fromRev: string;
  toRev: string;
  oldContent: string | null;
  newContent: string | null;
  status: FileChangeStatus;
  isBinary?: boolean;
}

export interface RevisionDiffSummary {
  fromRev: string;
  toRev: string;
  files: TreeFileEntry[];
}

export interface FinishFileEdit {
  path: string;
  content: string;
}

export type SessionFinishAction = "finish" | "save_only" | "cancel";

export interface FinishPayload {
  action: SessionFinishAction;
  generalNote?: string;
  edits: FinishFileEdit[];
  comments: CommentItem[];
}

export interface SavePayload {
  edits: FinishFileEdit[];
}

export interface SaveResult {
  savedPaths: string[];
  hasSavedToDisk: boolean;
}

export interface FileDiffSummary {
  path: string;
  patch: string;
  additions: number;
  deletions: number;
  written: boolean;
}

export interface SessionResult {
  action: SessionFinishAction;
  workspaceRoot: string;
  generalNote?: string;
  editedFiles: FileDiffSummary[];
  comments: CommentItem[];
  formattedReport: string;
  snapshotId?: string;
}
