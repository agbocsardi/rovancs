import type {
  CommentItem,
  DiffFileResponse,
  DocumentState,
  FinishPayload,
  PausedSessionDraft,
  PauseStatePayload,
  PriorCommentItem,
  PriorSessionContext,
  RevisionDiffSummary,
  SavePayload,
  SaveResult,
  SessionInitPayload,
  SessionResult,
} from "./types.js";

/**
 * Shared HTTP API contract between `src/server/server.ts` and `src/web/api.ts`.
 *
 * GET  /api/session
 *   -> SessionInitPayload
 *
 * GET  /api/file?path=<repo-relative-path>
 *   -> DocumentState
 *
 * GET  /api/revisions/diff?from=<revId>&to=<revId>
 *   -> RevisionDiffSummary
 *
 * GET  /api/diff?path=<repo-relative-path>&from=<revId>&to=<revId>
 *   -> DiffFileResponse
 *
 * POST /api/save
 *   body: SavePayload
 *   -> { ok: true; result: SaveResult }
 *
 * POST /api/finish
 *   body: FinishPayload
 *   -> { ok: true; result: SessionResult }
 *
 * DELETE /api/draft
 *   -> { ok: true; removed: boolean }
 *
 * GET  /api/health
 *   -> { ok: true }
 */
export interface SaveResponse {
  ok: true;
  result: SaveResult;
}

export interface FinishResponse {
  ok: true;
  result: SessionResult;
}

export interface DiscardDraftResponse {
  ok: true;
  removed: boolean;
}

export type {
  CommentItem,
  DiffFileResponse,
  DocumentState,
  FinishPayload,
  PausedSessionDraft,
  PauseStatePayload,
  PriorCommentItem,
  PriorSessionContext,
  RevisionDiffSummary,
  SavePayload,
  SaveResult,
  SessionInitPayload,
  SessionResult,
};
