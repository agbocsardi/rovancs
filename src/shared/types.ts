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

export interface CommentReplyMatch {
  /** Match deleted/old lines in the diff containing this text (or regex when `regex: true`). */
  removed?: string;
  /** Match added/new lines in the diff containing this text (or regex when `regex: true`). */
  added?: string;
  /** Interpret `removed` / `added` as a regular expression (default: false, literal substring). */
  regex?: boolean;
  /** Case-sensitive matching (default: false). */
  caseSensitive?: boolean;
  /** Optional relative file paths or directory prefixes to restrict matching. */
  files?: string[];
}

export interface CommentReplyLocation {
  /** Workspace-relative file path. */
  file: string;
  /** 1-based starting line number (in the new file by default, or old file if side === "deletions"). */
  line: number;
  /** Optional 1-based ending line number. */
  endLine?: number;
  /** Optional short snippet to help snap/locate the exact line even if line numbers drifted. */
  quote?: string;
  /** Optional diff side hint. */
  side?: "additions" | "deletions";
}

export interface StructuredCommentReply {
  reply: string;
  /** Scan the diff for all hunks matching a removed/added pattern. */
  match?: CommentReplyMatch;
  /** Explicit additional edit locations (useful for semantic/non-lexical sweeps). */
  locations?: CommentReplyLocation[];
}

export type CommentReplyInput = string | StructuredCommentReply;
export type CommentRepliesMap = Record<string, CommentReplyInput>;

export interface PriorCommentSite {
  filePath: string;
  startLine: number;
  endLine: number;
  quote?: string;
  side?: "additions" | "deletions";
  /** True for the comment's original anchor location. */
  isOriginal?: boolean;
}

export interface PriorCommentItem {
  refId: string;
  id: string;
  filePath: string;
  body: string;
  anchor: CommentAnchor;
  createdAt: string;
  agentReply?: string;
  /**
   * Resolved edit locations for this comment when the reply spans multiple
   * sites (original anchor first, followed by additional matched or
   * agent-reported sites). Omitted when only the original anchor exists.
   */
  appliedSites?: PriorCommentSite[];
}

export interface PriorSessionContext {
  sessionId: string;
  snapshotRev: string;
  timestamp: string;
  generalNote?: string;
  comments: PriorCommentItem[];
}

export interface PausedSessionDraft {
  schemaVersion: 1;
  id: string;
  pausedAt: string;
  workspaceRoot: string;
  mode: SessionMode;
  selectedFile: string | null;
  targetFiles: string[];
  /** Paths edited before pausing (for snapshot priority on resume in large non-git workspaces). */
  editedFiles?: string[];
  fromRev: string;
  toRev: string;
  fromSession?: string;
  commentReplies?: CommentRepliesMap;
  comments: CommentItem[];
  generalNote?: string;
  verifiedPriorIds: string[];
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
  /** Present when launched with resume=true: UI auto-restores this paused draft. */
  resumedDraft?: PausedSessionDraft;
  /** Present on a normal launch when a paused draft exists on disk for this workspace. */
  pausedDraft?: PausedSessionDraft;
  /** Optional non-fatal warning when resuming (e.g. prior snapshot expired). */
  resumeWarning?: string;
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

export type SessionFinishAction = "finish" | "save_only" | "pause" | "cancel";

export interface PauseStatePayload {
  mode: SessionMode;
  selectedFile: string | null;
  fromRev: string;
  toRev: string;
  verifiedPriorIds: string[];
  /** Expected on-disk draft ID (or null if caller expects no existing draft) for CAS protection. */
  expectedDraftId?: string | null;
}

export interface FinishPayload {
  action: SessionFinishAction;
  generalNote?: string;
  edits: FinishFileEdit[];
  comments: CommentItem[];
  /** Sent when action === "pause" to persist review/edit state for later resumption. */
  pauseState?: PauseStatePayload;
  /** Sent on finish/save_only with the exact paused draft ID consumed by this session. */
  clearPausedDraftId?: string;
  /** Touched file paths carried forward from a banner-restored draft for snapshot priority. */
  restoredEditedFiles?: string[];
}

export interface SavePayload {
  edits: FinishFileEdit[];
}

export interface SaveResult {
  savedPaths: string[];
  hasSavedToDisk: boolean;
  /** Paths whose actual on-disk content differs from the submitted buffer (e.g. restored another session's save instead of unlinking). */
  reconciledContents?: Record<string, string>;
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
  pausedDraftId?: string;
  pausedCommentCount?: number;
  pausedVerifiedCount?: number;
  revertedFileCount?: number;
  skippedRevertCount?: number;
}
