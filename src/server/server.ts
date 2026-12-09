import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  isWorkingTreeLineComment,
  reanchorSpanComment,
  reanchorWorkingLineComment,
} from "../shared/lineAnchor.js";
import type {
  CommentRepliesMap,
  DiffFileResponse,
  DocumentState,
  FileChangeStatus,
  FinishPayload,
  PausedSessionDraft,
  PriorSessionContext,
  RevisionDiffSummary,
  SessionInitPayload,
  SessionMode,
  SessionResult,
  TreeFileEntry,
} from "../shared/types.js";
import {
  EMPTY_REV,
  InvalidRevisionError,
  STAGED_REV,
  UnsafePathError,
  WORKING_REV,
  createHistoryProvider,
  normalizeRelPath,
  readGitProjectMetadata,
  resolveLexicalRelPath,
  resolveSafePath,
  type FileReadResult,
  type HistoryProvider,
} from "./history.js";
import { archiveSession } from "./archive.js";
import {
  DraftBusyError,
  DraftConflictError,
  DraftTooLargeError,
  InvalidDraftError,
  commitPreparedPausedDraftUnlocked,
  deletePausedDraft,
  loadPausedDraftStatus,
  preparePausedDraft,
  verifyDraftCasUnlocked,
  withWorkspaceDraftLock,
  type PreparedPausedDraft,
} from "./drafts.js";
import { resolvePriorCommentSites } from "./replySites.js";
import { buildSessionResult } from "./report.js";
import {
  buildPriorSessionContext,
  isSnapshotRev,
  loadSessionSnapshot,
  parseSnapshotId,
  saveSessionSnapshot,
  wrapHistoryWithSnapshot,
} from "./snapshots.js";
import { readCustomThemeCss } from "./theme.js";

const MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MB

interface SavedWriteRecord {
  content: string;
  mtimeMs: bigint;
  size: bigint;
  revertTarget: string | null;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const CommentAnchorSchema = z.object({
  kind: z.enum(["span", "line"]),
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  quote: z.string(),
  contextBefore: z.string().optional(),
  contextAfter: z.string().optional(),
  side: z.enum(["additions", "deletions"]).optional(),
  fromRev: z.string().optional(),
  toRev: z.string().optional(),
});

const CommentItemSchema = z.object({
  id: z.string().min(1),
  filePath: z.string().min(1),
  body: z.string(),
  anchor: CommentAnchorSchema,
  createdAt: z.string(),
});

const hasLoneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const FinishEditSchema = z.object({
  path: z.string().min(1),
  content: z
    .string()
    .refine((s) => !s.includes("\0"), {
      message: "File content cannot contain NUL bytes",
    })
    .refine((s) => !hasLoneSurrogate(s), {
      message: "File content contains unpaired UTF-16 surrogates",
    }),
});

const SavePayloadSchema = z.object({
  edits: z.array(FinishEditSchema),
});

const PauseStateSchema = z.object({
  mode: z.enum(["edit", "review"]),
  selectedFile: z.string().min(1).nullable(),
  fromRev: z.string().min(1).max(128),
  toRev: z.string().min(1).max(128),
  verifiedPriorIds: z.array(z.string().min(1)),
  expectedDraftId: z.string().min(1).max(128).nullable().optional(),
});

const FinishPayloadSchema = z.object({
  action: z.enum(["finish", "save_only", "pause", "cancel"]),
  generalNote: z.string().optional(),
  edits: z.array(FinishEditSchema),
  comments: z.array(CommentItemSchema),
  pauseState: PauseStateSchema.optional(),
  clearPausedDraftId: z.string().min(1).max(128).optional(),
  restoredEditedFiles: z.array(z.string().min(1)).optional(),
});

export interface SessionOptions {
  workspaceRoot: string;
  mode: SessionMode;
  files?: string[];
  fromRev?: string;
  toRev?: string;
  fromSession?: string;
  commentReplies?: CommentRepliesMap;
  resume?: boolean;
  port?: number;
  openBrowser?: boolean;
  noWrite?: boolean;
  noArchive?: boolean;
  onListening?: (url: string) => void;
}

export interface RunningSessionServer {
  sessionId: string;
  url: string;
  port: number;
  server: http.Server;
  resultPromise: Promise<SessionResult>;
  close: () => Promise<void>;
}

function getWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // In built dist/server/server.js -> ../web is dist/web
  // In src/server/server.ts (if executed via tsx) -> ../../dist/web is dist/web
  return path.resolve(here, "../web");
}

async function resolveExistingWebDir(): Promise<string> {
  const primary = getWebDistDir();
  try {
    await fs.access(path.join(primary, "index.html"));
    return primary;
  } catch {
    const fallback = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../dist/web",
    );
    return fallback;
  }
}

export function openUrl(url: string): void {
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (process.platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      // Headless / missing opener — ignore
    });
    child.unref();
  } catch {
    // Ignore browser launch errors
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  data: unknown,
): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function sendError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
): void {
  sendJson(res, statusCode, { ok: false, error: message });
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    throw new SyntaxError("Empty JSON body");
  }
  return JSON.parse(raw) as unknown;
}

function isAllowedHostHeader(
  hostHeader: string | undefined,
  port: number,
): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

function isAllowedOriginHeader(
  originHeader: string | undefined,
  port: number,
): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:") return false;
    const expectedPort = String(port);
    if (parsed.port !== expectedPort) return false;
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

function verifySessionToken(
  providedHeader: string | string[] | undefined,
  expectedSessionId: string,
): boolean {
  if (typeof providedHeader !== "string" || providedHeader.length === 0) {
    return false;
  }
  const providedBuf = Buffer.from(providedHeader, "utf8");
  const expectedBuf = Buffer.from(expectedSessionId, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

async function realpathAllowingMissing(rawPath: string): Promise<string> {
  const abs = path.resolve(rawPath);
  const tail: string[] = [];
  let current = abs;

  while (true) {
    try {
      const resolved = await fs.realpath(current);
      return tail.length > 0 ? path.join(resolved, ...tail) : resolved;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return abs;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function normalizeRequestedFiles(
  workspaceRoot: string,
  files: string[] | undefined,
): Promise<{ targetFiles: string[]; focusDirPrefixes: string[] }> {
  if (!files || files.length === 0) {
    return { targetFiles: [], focusDirPrefixes: [] };
  }
  const rootReal = await fs.realpath(workspaceRoot);
  const out: string[] = [];
  const seen = new Set<string>();
  const focusDirPrefixes: string[] = [];

  for (const raw of files) {
    if (!raw) continue;
    let relCandidate: string;
    if (path.isAbsolute(raw)) {
      const targetReal = await realpathAllowingMissing(raw);
      const rel = path.relative(rootReal, targetReal);
      relCandidate = normalizeRelPath(rel);
    } else {
      relCandidate = normalizeRelPath(raw);
    }

    // Passing workspace root itself (e.g. `.` or `/tmp/otherDir`) targets the workspace, not a file
    if (!relCandidate) {
      continue;
    }

    const safe = await resolveSafePath(rootReal, relCandidate);
    try {
      const stat = await fs.stat(safe.absPath);
      if (stat.isDirectory()) {
        focusDirPrefixes.push(`${safe.relPath}/`);
        continue;
      }
    } catch {
      // Missing file (new file to create/edit) — keep as target file
    }

    if (!seen.has(safe.relPath)) {
      seen.add(safe.relPath);
      out.push(safe.relPath);
    }
  }
  return { targetFiles: out, focusDirPrefixes };
}

async function canonicalizeRev(
  history: HistoryProvider,
  rev: string,
): Promise<string> {
  if (rev === WORKING_REV || rev === STAGED_REV || rev === EMPTY_REV) {
    return rev;
  }
  const resolved = await history.resolveRevisionId(rev);
  if (!resolved) {
    throw new InvalidRevisionError(`Unknown revision: ${rev}`);
  }
  return resolved;
}

async function determineDefaultRevisions(
  history: HistoryProvider,
  mode: SessionMode,
  requestedFrom?: string,
  requestedTo?: string,
): Promise<{ defaultFromRev: string; defaultToRev: string }> {
  if (!history.isGitRepo) {
    const defaultFromRev = requestedFrom
      ? await canonicalizeRev(history, requestedFrom)
      : WORKING_REV;
    const defaultToRev = requestedTo
      ? await canonicalizeRev(history, requestedTo)
      : WORKING_REV;
    return { defaultFromRev, defaultToRev };
  }

  const defaultToRev = requestedTo
    ? await canonicalizeRev(history, requestedTo)
    : WORKING_REV;

  if (requestedFrom) {
    const defaultFromRev = await canonicalizeRev(history, requestedFrom);
    return { defaultFromRev, defaultToRev };
  }

  const hasCommits = await history.hasCommits();
  if (!hasCommits) {
    return { defaultFromRev: EMPTY_REV, defaultToRev };
  }

  const headSha = (await history.resolveRevisionId("HEAD")) ?? "HEAD";

  if (mode === "edit") {
    return { defaultFromRev: headSha, defaultToRev };
  }

  // Review mode defaults:
  // - If working tree has changes -> HEAD..working
  // - If clean and >= 2 commits -> HEAD~1..working
  // - If clean and 1 commit -> EMPTY..working
  const hasWorking = await history.hasWorkingChanges();
  if (hasWorking) {
    return { defaultFromRev: headSha, defaultToRev };
  }

  const revisions = await history.listRevisions(5);
  const commits = revisions.filter((r) => r.kind === "commit");
  if (commits.length >= 2) {
    return {
      defaultFromRev: commits[1]!.id,
      defaultToRev,
    };
  }
  if (commits.length === 1) {
    return {
      defaultFromRev: EMPTY_REV,
      defaultToRev,
    };
  }

  return { defaultFromRev: headSha, defaultToRev };
}

function inferDiffStatus(
  oldContent: string | null,
  newContent: string | null,
  listedStatus?: FileChangeStatus,
): FileChangeStatus {
  if (listedStatus && listedStatus !== "unchanged") {
    return listedStatus;
  }
  if (oldContent === null && newContent !== null) return "added";
  if (oldContent !== null && newContent === null) return "deleted";
  if (oldContent !== newContent) return "modified";
  return "unchanged";
}

async function serveStaticFile(
  res: http.ServerResponse,
  webDir: string,
  urlPath: string,
): Promise<void> {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  const cleanSubpath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const normalized = path.posix.normalize(cleanSubpath);
  if (normalized.startsWith("..") || path.isAbsolute(normalized)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const webRootReal = await fs.realpath(webDir).catch(() => webDir);
  let targetAbs = path.resolve(webRootReal, ...normalized.split("/"));

  const isWithinWebRoot = (p: string) =>
    p === webRootReal || p.startsWith(webRootReal + path.sep);

  if (!isWithinWebRoot(targetAbs)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let data: Buffer;
  let ext = path.extname(targetAbs).toLowerCase();

  try {
    const stat = await fs.stat(targetAbs);
    if (stat.isDirectory()) {
      targetAbs = path.join(targetAbs, "index.html");
      ext = ".html";
    }
    data = await fs.readFile(targetAbs);
  } catch {
    // SPA fallback for client routes without extension
    if (!path.extname(normalized)) {
      const indexAbs = path.join(webRootReal, "index.html");
      try {
        data = await fs.readFile(indexAbs);
        ext = ".html";
      } catch {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(
          "Rovancs web UI build not found in dist/web. Run `npm run build:web` first.",
        );
        return;
      }
    } else {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
  }

  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const cacheControl =
    ext === ".html" ? "no-store" : "public, max-age=31536000, immutable";

  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "Content-Length": data.length,
  });
  res.end(data);
}

export async function startSessionServer(
  options: SessionOptions,
): Promise<RunningSessionServer> {
  const workspaceRoot = await fs.realpath(options.workspaceRoot);
  const existingDraftStatus = await loadPausedDraftStatus(workspaceRoot);
  let resumedDraft: PausedSessionDraft | undefined;
  let pendingPausedDraft: PausedSessionDraft | null = null;
  let resumeWarning: string | undefined;

  if (options.resume) {
    if (existingDraftStatus.status === "missing") {
      throw new Error(
        `No paused rovancs session found for workspace: ${workspaceRoot}`,
      );
    }
    if (existingDraftStatus.status === "invalid") {
      throw new Error(
        `Paused rovancs draft for workspace ${workspaceRoot} could not be loaded: ${existingDraftStatus.reason}`,
      );
    }
    resumedDraft = existingDraftStatus.draft;
  } else if (existingDraftStatus.status === "ok") {
    pendingPausedDraft = existingDraftStatus.draft;
  } else if (existingDraftStatus.status === "invalid") {
    console.error(
      `rovancs warning: ignoring unreadable paused draft (${existingDraftStatus.reason})`,
    );
  }

  let effectiveMode: SessionMode = resumedDraft ? resumedDraft.mode : options.mode;
  let effectiveCommentReplies: CommentRepliesMap | undefined = options.commentReplies;
  const effectiveRequestedFiles =
    options.files && options.files.length > 0
      ? options.files
      : resumedDraft && resumedDraft.targetFiles.length > 0
        ? resumedDraft.targetFiles
        : options.files;

  const baseHistory = await createHistoryProvider(workspaceRoot);
  let history: HistoryProvider = baseHistory;
  let priorSession: PriorSessionContext | undefined;

  const explicitFromRev = options.fromRev?.trim() || undefined;
  const explicitToRev = options.toRev?.trim() || undefined;
  const explicitFromSession = options.fromSession?.trim() || undefined;

  const explicitSessionFromOption = explicitFromSession
    ? isSnapshotRev(explicitFromSession)
      ? parseSnapshotId(explicitFromSession)
      : explicitFromSession
    : null;
  const explicitSessionFromFromRev =
    explicitFromRev && isSnapshotRev(explicitFromRev)
      ? parseSnapshotId(explicitFromRev)
      : null;
  const explicitSessionFromToRev =
    explicitToRev && isSnapshotRev(explicitToRev)
      ? parseSnapshotId(explicitToRev)
      : null;

  // Reject conflicting explicit base inputs upfront
  if (explicitSessionFromOption && explicitFromRev && !explicitSessionFromFromRev) {
    throw new InvalidRevisionError(
      `Cannot combine --from-session (${explicitSessionFromOption}) with a different --from revision (${explicitFromRev})`,
    );
  }

  const explicitRequestedIds = [
    explicitSessionFromOption,
    explicitSessionFromFromRev,
    explicitSessionFromToRev,
  ].filter((v): v is string => v !== null);
  const uniqueExplicitIds = Array.from(new Set(explicitRequestedIds));
  if (uniqueExplicitIds.length > 1) {
    throw new InvalidRevisionError(
      `Cannot compare two different session snapshots in one range: ${uniqueExplicitIds.join(" vs ")}`,
    );
  }
  const explicitRequestedSessionId = uniqueExplicitIds[0] ?? null;

  // Load any explicit snapshot (or resumed draft's snapshot) FIRST so aliases like "latest"
  // resolve to concrete snapshot IDs before inheriting compatible draft endpoints.
  const requestedSessionId =
    explicitRequestedSessionId ?? resumedDraft?.fromSession ?? null;
  const sessionIdCameFromDraft = Boolean(
    !explicitRequestedSessionId && resumedDraft?.fromSession,
  );

  if (requestedSessionId) {
    try {
      const gitMeta = await readGitProjectMetadata(workspaceRoot);
      const snapshot = await loadSessionSnapshot(
        requestedSessionId,
        workspaceRoot,
        gitMeta.gitCommonDir,
        gitMeta.gitPrefix,
      );
      history = wrapHistoryWithSnapshot(baseHistory, snapshot, {
        allowLatestAlias: requestedSessionId === "latest",
      });
      // Validate snapshot usability upfront (e.g. its git headCommit still exists)
      // so broken snapshots never silently pass session init and fail later on /api/revisions/diff.
      await history.resolveRevisionId(`snapshot:${snapshot.id}`);
      // Only inherit saved commentReplies from a resumed draft when the resolved snapshot matches it
      effectiveCommentReplies =
        options.commentReplies ??
        (resumedDraft?.fromSession && snapshot.id === resumedDraft.fromSession
          ? resumedDraft.commentReplies
          : undefined);
      priorSession = buildPriorSessionContext(snapshot, effectiveCommentReplies);
    } catch (err) {
      if (!sessionIdCameFromDraft) {
        throw err;
      }
      // Resumed draft pointed at a pruned or unusable snapshot; restore notes/edits safely on current workspace
      history = baseHistory;
      priorSession = undefined;
      effectiveCommentReplies = options.commentReplies;
      resumeWarning =
        "Prior session snapshot is no longer available; restored your paused notes against the current workspace.";
      if (!baseHistory.isGitRepo && effectiveMode === "review") {
        effectiveMode = "edit";
      }
    }
  }

  const resolvedSnapId = priorSession?.sessionId ?? null;
  const explicitFromSessionMatchesDraft = Boolean(
    explicitSessionFromOption &&
      resumedDraft?.fromSession &&
      resolvedSnapId === resumedDraft.fromSession,
  );

  let trimmedFromRev = explicitFromRev;
  let trimmedToRev = explicitToRev;
  let fromRevCameFromDraft = false;
  let toRevCameFromDraft = false;

  if (resumedDraft) {
    if (
      !trimmedFromRev &&
      (!explicitSessionFromOption || explicitFromSessionMatchesDraft) &&
      resumedDraft.fromRev
    ) {
      const draftFromSnap = isSnapshotRev(resumedDraft.fromRev)
        ? parseSnapshotId(resumedDraft.fromRev)
        : null;
      if (!draftFromSnap || draftFromSnap === resolvedSnapId) {
        trimmedFromRev = resumedDraft.fromRev;
        fromRevCameFromDraft = true;
      }
    }
    if (!trimmedToRev && resumedDraft.toRev) {
      const draftToSnap = isSnapshotRev(resumedDraft.toRev)
        ? parseSnapshotId(resumedDraft.toRev)
        : null;
      if (!draftToSnap || draftToSnap === resolvedSnapId) {
        trimmedToRev = resumedDraft.toRev;
        toRevCameFromDraft = true;
      }
    }
  }

  // Only default fromRev/toRev to snapshot->working when an explicit --from-session or --from snapshot selected it,
  // never when fromSession came from draft metadata or when the snapshot came solely from --to.
  const explicitSessionSelectedBase = Boolean(
    explicitSessionFromOption || explicitSessionFromFromRev,
  );
  const fallbackExplicitFromRev =
    explicitFromRev ??
    (priorSession && explicitSessionSelectedBase
      ? priorSession.snapshotRev
      : undefined);
  const fallbackExplicitToRev =
    explicitToRev ??
    (priorSession && explicitSessionSelectedBase ? WORKING_REV : undefined);

  const effectiveFromRev = trimmedFromRev ?? fallbackExplicitFromRev;
  const effectiveToRev = trimmedToRev ?? fallbackExplicitToRev;

  // Resolve revisions before binding/opening the browser so bad --from/--to fail fast.
  let defaults: { defaultFromRev: string; defaultToRev: string };
  const usingAnyDraftRev = fromRevCameFromDraft || toRevCameFromDraft;
  try {
    defaults = await determineDefaultRevisions(
      history,
      effectiveMode,
      effectiveFromRev,
      effectiveToRev,
    );
  } catch (err) {
    if (!usingAnyDraftRev || !(err instanceof InvalidRevisionError)) {
      throw err;
    }
    // Never swallow an InvalidRevisionError caused by an explicit caller-supplied endpoint
    if (explicitFromRev) {
      await history.resolveRevisionId(explicitFromRev);
    }
    if (explicitToRev) {
      await history.resolveRevisionId(explicitToRev);
    }
    resumeWarning =
      resumeWarning ??
      "Original revision range is no longer available; restored your paused notes against the current workspace.";
    if (!history.isGitRepo && !priorSession && effectiveMode === "review") {
      effectiveMode = "edit";
    }
    // Drop only the draft-inherited endpoint(s), keeping any valid explicit endpoint or --from-session base
    defaults = await determineDefaultRevisions(
      history,
      effectiveMode,
      fallbackExplicitFromRev,
      fallbackExplicitToRev,
    );
  }

  if (priorSession && effectiveCommentReplies) {
    const siteDiffToRev =
      defaults.defaultToRev === priorSession.snapshotRev
        ? WORKING_REV
        : defaults.defaultToRev;
    try {
      await resolvePriorCommentSites(
        priorSession,
        effectiveCommentReplies,
        history,
        siteDiffToRev,
      );
    } catch (err) {
      console.error(
        `rovancs warning: could not resolve multi-location reply sites: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  if (
    resumedDraft &&
    !resumeWarning &&
    (defaults.defaultFromRev !== resumedDraft.fromRev ||
      defaults.defaultToRev !== resumedDraft.toRev ||
      Boolean(resumedDraft.fromSession && priorSession?.sessionId !== resumedDraft.fromSession))
  ) {
    resumeWarning =
      "Resumed with custom revision overrides; the original paused draft remains saved unless replaced or discarded.";
  }
  const webDir = await resolveExistingWebDir();
  const sessionId = crypto.randomUUID();
  const startedAt = new Date();
  const { targetFiles, focusDirPrefixes } = await normalizeRequestedFiles(
    workspaceRoot,
    effectiveRequestedFiles,
  );

  // Maps repo-relative path -> initial baseline content recorded on first read
  const baselines = new Map<string, string>();
  // Tracks whether a path existed on disk before the session first modified it
  const existedBeforeSession = new Map<string, boolean>();
  // Tracks files written mid-session via POST /api/save or Pause so Cancel only
  // reverts files that have not been externally modified since we wrote them.
  const savedWriteState = new Map<string, SavedWriteRecord>();
  let settled = false;
  let boundPort = 0;

  // Bounded session caches to keep rapid file switching & prefetching snappy
  const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
  const isImmutableRev = (rev: string): boolean =>
    isSnapshotRev(rev) || rev === EMPTY_REV || FULL_COMMIT_SHA_RE.test(rev);

  const CHANGED_FILES_TTL_MS = 2_000;
  const changedFilesCache = new Map<
    string,
    { files: TreeFileEntry[]; expiresAt: number }
  >();
  const changedFilesInFlight = new Map<string, Promise<TreeFileEntry[]>>();

  const listChangedFilesCached = async (
    fromRev: string,
    toRev: string,
  ): Promise<TreeFileEntry[]> => {
    const key = `${fromRev}\0${toRev}`;
    const now = Date.now();
    const cached = changedFilesCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.files;
    }
    const pending = changedFilesInFlight.get(key);
    if (pending) return pending;

    const promise = history
      .listChangedFiles(fromRev, toRev)
      .then((files) => {
        const immutable = isImmutableRev(fromRev) && isImmutableRev(toRev);
        changedFilesCache.set(key, {
          files,
          expiresAt: immutable ? Number.POSITIVE_INFINITY : Date.now() + CHANGED_FILES_TTL_MS,
        });
        return files;
      })
      .finally(() => {
        changedFilesInFlight.delete(key);
      });
    changedFilesInFlight.set(key, promise);
    return promise;
  };

  const MAX_IMMUTABLE_FILE_CACHE = 150;
  const MAX_IMMUTABLE_FILE_BYTES = 1024 * 1024;
  const immutableRevFileCache = new Map<string, FileReadResult>();

  const readFileAtRevCached = async (
    relPath: string,
    rev: string,
  ): Promise<FileReadResult> => {
    if (!isImmutableRev(rev)) {
      return history.readFileStatusAtRevision(relPath, rev);
    }
    const key = `${rev}\0${relPath}`;
    const cached = immutableRevFileCache.get(key);
    if (cached) {
      immutableRevFileCache.delete(key);
      immutableRevFileCache.set(key, cached);
      return cached;
    }
    const result = await history.readFileStatusAtRevision(relPath, rev);
    const shouldCache =
      result.kind !== "text" ||
      Buffer.byteLength(result.content, "utf8") <= MAX_IMMUTABLE_FILE_BYTES;
    if (shouldCache) {
      immutableRevFileCache.set(key, result);
      if (immutableRevFileCache.size > MAX_IMMUTABLE_FILE_CACHE) {
        const oldest = immutableRevFileCache.keys().next().value;
        if (oldest !== undefined) immutableRevFileCache.delete(oldest);
      }
    }
    return result;
  };

  const utf8StrictDecoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });

  const lstatRegularFile = async (
    absPath: string,
  ): Promise<import("node:fs").BigIntStats | null> => {
    try {
      const st = await fs.lstat(absPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return null;
      return st;
    } catch {
      return null;
    }
  };

  // Reads raw file bytes, distinguishing missing files (ENOENT) from binary/non-UTF-8 files.
  const readExistingTextFileSafe = async (
    absPath: string,
    relPath: string,
  ): Promise<{ exists: false; content: null } | { exists: true; content: string }> => {
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { exists: false, content: null };
      }
      throw err;
    }
    if (bytes.includes(0)) {
      throw new Error(`Refusing to overwrite binary file: ${relPath}`);
    }
    try {
      return { exists: true, content: utf8StrictDecoder.decode(bytes) };
    } catch {
      throw new Error(`Refusing to overwrite non-UTF-8 binary file: ${relPath}`);
    }
  };

  const checkStillOwnsDisk = async (
    absPath: string,
    record: SavedWriteRecord | undefined,
    currentDisk: string | null,
  ): Promise<boolean> => {
    if (!record || currentDisk !== record.content) return false;
    const st = await lstatRegularFile(absPath);
    if (!st) return false;
    return st.mtimeMs === record.mtimeMs && st.size === record.size;
  };

  const recordSavedWrite = async (
    relPath: string,
    absPath: string,
    content: string,
    revertTarget: string | null,
  ): Promise<void> => {
    if (content === revertTarget) {
      savedWriteState.delete(relPath);
      return;
    }
    const st = await lstatRegularFile(absPath);
    if (!st) {
      savedWriteState.delete(relPath);
      return;
    }
    savedWriteState.set(relPath, {
      content,
      mtimeMs: st.mtimeMs,
      size: st.size,
      revertTarget,
    });
  };

  // Serialize /api/save and /api/finish mutations so concurrent requests never interleave
  let mutationChain: Promise<void> = Promise.resolve();
  const withMutationLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = mutationChain;
    let release!: () => void;
    mutationChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const recordBaselineFromRead = (
    relPath: string,
    diskResult: FileReadResult,
  ): void => {
    if (baselines.has(relPath)) return;
    if (diskResult.kind === "text") {
      baselines.set(relPath, diskResult.content);
      existedBeforeSession.set(relPath, true);
    } else if (diskResult.kind === "missing") {
      baselines.set(relPath, "");
      existedBeforeSession.set(relPath, false);
    }
  };

  const validateAndNormalizeEdits = async (
    rawEdits: FinishPayload["edits"],
    res: http.ServerResponse,
  ): Promise<{
    normalizedEdits: FinishPayload["edits"];
    editSafes: Map<string, { relPath: string; absPath: string }>;
  } | null> => {
    const dedupedEdits = new Map<
      string,
      { edit: FinishPayload["edits"][number]; safe: { relPath: string; absPath: string } }
    >();

    for (const edit of rawEdits) {
      const safe = await resolveSafePath(workspaceRoot, edit.path);
      try {
        const stat = await fs.stat(safe.absPath);
        if (stat.isDirectory()) {
          sendError(
            res,
            400,
            `Cannot write file because target is a directory: ${safe.relPath}`,
          );
          return null;
        }
      } catch (statErr) {
        const code = (statErr as NodeJS.ErrnoException).code;
        if (code === "ENOTDIR") {
          sendError(
            res,
            400,
            `Cannot write file because an ancestor is not a directory: ${safe.relPath}`,
          );
          return null;
        }
        if (code !== "ENOENT") {
          throw statErr;
        }
      }

      // Never allow overwriting a binary or non-UTF-8 file with text
      const diskStatus = await history.readFileStatusAtRevision(
        safe.relPath,
        WORKING_REV,
      );
      if (diskStatus.kind === "binary") {
        sendError(
          res,
          415,
          `Binary or non-UTF-8 file cannot be overwritten as plain text: ${safe.relPath}`,
        );
        return null;
      }
      if (diskStatus.kind === "directory") {
        sendError(
          res,
          400,
          `Cannot write file because target is a directory: ${safe.relPath}`,
        );
        return null;
      }

      recordBaselineFromRead(safe.relPath, diskStatus);
      dedupedEdits.set(safe.relPath, {
        edit: { path: safe.relPath, content: edit.content },
        safe,
      });
    }

    const normalizedEdits: FinishPayload["edits"] = [];
    const editSafes = new Map<string, { relPath: string; absPath: string }>();

    for (const { edit, safe } of dedupedEdits.values()) {
      normalizedEdits.push(edit);
      editSafes.set(safe.relPath, safe);
    }

    return { normalizedEdits, editSafes };
  };

  let resolveResult!: (result: SessionResult) => void;
  let rejectResult!: (err: Error) => void;
  const resultPromise = new Promise<SessionResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Prevent unhandled rejection crashes when close() is called without awaiting resultPromise
  resultPromise.catch(() => {});

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      // Validate Host on all requests to mitigate DNS rebinding
      if (!isAllowedHostHeader(req.headers.host, boundPort)) {
        sendError(res, 403, "Forbidden Host header");
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!isAllowedOriginHeader(req.headers.origin, boundPort)) {
          sendError(res, 403, "Forbidden Origin header");
          return;
        }
        if (!verifySessionToken(req.headers["x-rovancs-session"], sessionId)) {
          sendError(res, 403, "Missing or invalid X-Rovancs-Session header");
          return;
        }
        if (method === "POST" && !isJsonContentType(req.headers["content-type"])) {
          sendError(
            res,
            415,
            "POST requests to /api/* require Content-Type: application/json",
          );
          return;
        }
      }

      if (method === "GET" && pathname === "/api/session") {
        const [files, revisions] = await Promise.all([
          history.listWorkspaceFiles(),
          history.listRevisions(40),
        ]);

        // Ensure explicitly requested target files appear in file list if new/missing
        const knownPaths = new Set(files.map((f) => f.path));
        const mergedFiles: TreeFileEntry[] = [...files];
        for (const tf of targetFiles) {
          if (!knownPaths.has(tf)) {
            mergedFiles.push({ path: tf, status: "untracked" });
            knownPaths.add(tf);
          }
        }
        if (mergedFiles.length !== files.length) {
          mergedFiles.sort((a, b) => a.path.localeCompare(b.path));
        }

        const firstInFocusDir =
          focusDirPrefixes.length > 0
            ? mergedFiles.find((f) =>
                focusDirPrefixes.some((prefix) => f.path.startsWith(prefix)),
              )
            : undefined;
        const firstModified = mergedFiles.find(
          (f) => f.status !== "unchanged",
        );
        const resumedInitialFile =
          resumedDraft?.selectedFile &&
          (knownPaths.has(resumedDraft.selectedFile) ||
            resumedDraft.comments.some((c) => c.filePath === resumedDraft.selectedFile))
            ? resumedDraft.selectedFile
            : undefined;
        const initialFile =
          resumedInitialFile ??
          targetFiles[0] ??
          firstInFocusDir?.path ??
          firstModified?.path ??
          mergedFiles[0]?.path ??
          null;

        const payload: SessionInitPayload = {
          sessionId,
          mode: effectiveMode,
          workspaceRoot,
          workspaceName: path.basename(workspaceRoot) || workspaceRoot,
          isGitRepo: history.isGitRepo,
          noWrite: Boolean(options.noWrite),
          hasSavedToDisk: savedWriteState.size > 0,
          initialFile,
          targetFiles,
          files: mergedFiles,
          revisions,
          defaultFromRev: defaults.defaultFromRev,
          defaultToRev: defaults.defaultToRev,
          ...(priorSession ? { priorSession } : {}),
          ...(resumedDraft ? { resumedDraft } : {}),
          ...(pendingPausedDraft ? { pausedDraft: pendingPausedDraft } : {}),
          ...(resumeWarning ? { resumeWarning } : {}),
        };

        sendJson(res, 200, payload);
        return;
      }

      if (method === "DELETE" && pathname === "/api/draft") {
        await withMutationLock(async () => {
          if (settled) {
            sendError(res, 409, "Session has already finished");
            return;
          }
          const requestedId = reqUrl.searchParams.get("id")?.trim();
          if (!requestedId) {
            sendError(res, 400, "Missing required query parameter: id");
            return;
          }
          const removed = await deletePausedDraft(workspaceRoot, requestedId);
          if (removed || pendingPausedDraft?.id === requestedId) {
            pendingPausedDraft = null;
          }
          sendJson(res, 200, { ok: true, removed });
        });
        return;
      }

      if (method === "GET" && pathname === "/api/file") {
        const rawPath = reqUrl.searchParams.get("path");
        if (!rawPath) {
          sendError(res, 400, "Missing required query parameter: path");
          return;
        }
        const safe = await resolveSafePath(workspaceRoot, rawPath);
        const diskStatus = await history.readFileStatusAtRevision(
          safe.relPath,
          WORKING_REV,
        );

        if (diskStatus.kind === "directory") {
          sendError(
            res,
            400,
            `Cannot open a directory as a text file: ${safe.relPath}`,
          );
          return;
        }
        if (diskStatus.kind === "binary") {
          sendError(
            res,
            415,
            `Binary or non-UTF-8 file cannot be edited as plain text: ${safe.relPath}`,
          );
          return;
        }

        const existsOnDisk = diskStatus.kind === "text";
        const currentContent = diskStatus.kind === "text" ? diskStatus.content : "";
        recordBaselineFromRead(safe.relPath, diskStatus);
        const baseContent = baselines.get(safe.relPath) ?? currentContent;

        const doc: DocumentState = {
          path: safe.relPath,
          baseContent,
          currentContent,
          existsOnDisk,
        };
        sendJson(res, 200, doc);
        return;
      }

      if (method === "GET" && pathname === "/api/revisions/diff") {
        const fromRev =
          reqUrl.searchParams.get("from") || defaults.defaultFromRev;
        const toRev = reqUrl.searchParams.get("to") || defaults.defaultToRev;
        const files = await listChangedFilesCached(fromRev, toRev);
        const payload: RevisionDiffSummary = {
          fromRev,
          toRev,
          files,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === "GET" && pathname === "/api/diff") {
        const rawPath = reqUrl.searchParams.get("path");
        if (!rawPath) {
          sendError(res, 400, "Missing required query parameter: path");
          return;
        }
        const fromRev =
          reqUrl.searchParams.get("from") || defaults.defaultFromRev;
        const toRev = reqUrl.searchParams.get("to") || defaults.defaultToRev;
        const lexicalRelPath = resolveLexicalRelPath(rawPath);
        const usesWorking = fromRev === WORKING_REV || toRev === WORKING_REV;
        const usesSnapshot = isSnapshotRev(fromRev) || isSnapshotRev(toRev);

        // Validate the working-tree side separately without rewriting historical lexical paths
        let workingSafeRel: string | null = null;
        if (usesWorking) {
          try {
            const safe = await resolveSafePath(workspaceRoot, rawPath);
            workingSafeRel = safe.relPath;
          } catch (err) {
            if (!(err instanceof UnsafePathError) || !usesSnapshot) {
              throw err;
            }
            // Out-of-workspace working symlink compared against a snapshot: treat working side as missing
            workingSafeRel = null;
          }
        }

        // Snapshot diffs never synthesize rename oldPaths, so skip scanning all files on every single-file diff click.
        let resolvedListed: TreeFileEntry | undefined;
        if (!usesSnapshot) {
          const changed = await listChangedFilesCached(fromRev, toRev);
          resolvedListed =
            changed.find((c) => c.path === lexicalRelPath) ??
            (workingSafeRel
              ? changed.find((c) => c.path === workingSafeRel)
              : undefined);
        }
        const targetRelPath = resolvedListed?.path ?? lexicalRelPath;
        const oldReadPath = resolvedListed?.oldPath ?? targetRelPath;

        const readSide = async (
          relPath: string,
          rev: string,
        ): Promise<FileReadResult> => {
          if (rev === WORKING_REV) {
            try {
              const safe = await resolveSafePath(workspaceRoot, relPath);
              return history.readFileStatusAtRevision(safe.relPath, rev);
            } catch (err) {
              if (err instanceof UnsafePathError && usesSnapshot) {
                return { kind: "missing" };
              }
              throw err;
            }
          }
          return readFileAtRevCached(relPath, rev);
        };

        const [oldResult, newResult] = await Promise.all([
          readSide(oldReadPath, fromRev),
          readSide(targetRelPath, toRev),
        ]);

        const isBinary =
          oldResult.kind === "binary" || newResult.kind === "binary";
        const oldContent =
          !isBinary && oldResult.kind === "text" ? oldResult.content : null;
        const newContent =
          !isBinary && newResult.kind === "text" ? newResult.content : null;

        // Seed working-tree baseline when viewing a non-binary working revision
        if (
          !isBinary &&
          usesWorking &&
          workingSafeRel &&
          !baselines.has(workingSafeRel)
        ) {
          if (toRev === WORKING_REV) {
            recordBaselineFromRead(workingSafeRel, newResult);
          } else if (fromRev === WORKING_REV && oldReadPath === targetRelPath) {
            recordBaselineFromRead(workingSafeRel, oldResult);
          }
        }

        let status: FileChangeStatus;
        if (isBinary) {
          const oldAbsent =
            oldResult.kind === "missing" || oldResult.kind === "directory";
          const newAbsent =
            newResult.kind === "missing" || newResult.kind === "directory";
          if (resolvedListed?.status) {
            status = resolvedListed.status;
          } else if (oldAbsent && !newAbsent) {
            status = "added";
          } else if (!oldAbsent && newAbsent) {
            status = "deleted";
          } else {
            status = "modified";
          }
        } else {
          status = inferDiffStatus(
            oldContent,
            newContent,
            resolvedListed?.status,
          );
        }

        const payload: DiffFileResponse = {
          path: targetRelPath,
          ...(resolvedListed?.oldPath ? { oldPath: resolvedListed.oldPath } : {}),
          fromRev,
          toRev,
          oldContent,
          newContent,
          status,
          ...(isBinary ? { isBinary: true } : {}),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === "POST" && pathname === "/api/save") {
        if (options.noWrite) {
          sendError(res, 403, "Saving to disk is disabled (--no-write)");
          return;
        }

        const rawBody = await readJsonBody(req);
        const parsed = SavePayloadSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendError(
            res,
            400,
            `Invalid save payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          );
          return;
        }

        await withMutationLock(async () => {
          if (settled) {
            sendError(res, 409, "Session has already finished");
            return;
          }

          const validated = await validateAndNormalizeEdits(
            parsed.data.edits,
            res,
          );
          if (!validated) return;

          const savedPaths: string[] = [];
          const reconciledContents: Record<string, string> = Object.create(null);
          changedFilesCache.clear();
          for (const edit of validated.normalizedEdits) {
            const safe = validated.editSafes.get(edit.path)!;
            const baseline = baselines.get(edit.path) ?? "";
            const diskRead = await readExistingTextFileSafe(safe.absPath, edit.path);
            const currentDisk = diskRead.content;
            const prevRecord = savedWriteState.get(edit.path);
            const ownsDisk = await checkStillOwnsDisk(
              safe.absPath,
              prevRecord,
              currentDisk,
            );

            if (
              edit.content === baseline &&
              existedBeforeSession.get(edit.path) === false
            ) {
              // Returning a newly created file to its empty baseline:
              // unlink if owned and created by us; restore revertTarget if another edit intervened;
              // leave untouched and report actual disk content if externally modified.
              if (ownsDisk && prevRecord) {
                if (prevRecord.revertTarget === null) {
                  await fs.unlink(safe.absPath).catch((err) => {
                    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                      throw err;
                    }
                  });
                  savedPaths.push(edit.path);
                } else {
                  await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                  await fs.writeFile(safe.absPath, prevRecord.revertTarget, "utf8");
                  reconciledContents[edit.path] = prevRecord.revertTarget;
                }
              } else if (currentDisk !== null && currentDisk !== edit.content) {
                reconciledContents[edit.path] = currentDisk;
              } else {
                savedPaths.push(edit.path);
              }
              savedWriteState.delete(edit.path);
              continue;
            }

            if (currentDisk === edit.content) {
              if (edit.content === baseline && (!prevRecord || prevRecord.revertTarget === baseline)) {
                savedWriteState.delete(edit.path);
              }
              savedPaths.push(edit.path);
              continue;
            }

            const revertTarget = ownsDisk && prevRecord ? prevRecord.revertTarget : currentDisk;
            await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
            await fs.writeFile(safe.absPath, edit.content, "utf8");
            await recordSavedWrite(edit.path, safe.absPath, edit.content, revertTarget);
            savedPaths.push(edit.path);
          }

          sendJson(res, 200, {
            ok: true,
            result: {
              savedPaths,
              hasSavedToDisk: savedWriteState.size > 0,
              ...(Object.keys(reconciledContents).length > 0
                ? { reconciledContents }
                : {}),
            },
          });
        });
        return;
      }

      if (method === "POST" && pathname === "/api/finish") {
        const rawBody = await readJsonBody(req);
        const parsed = FinishPayloadSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendError(
            res,
            400,
            `Invalid finish payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          );
          return;
        }

        await withMutationLock(async () => {
          if (settled) {
            sendError(res, 409, "Session has already finished");
            return;
          }

          const validated = await validateAndNormalizeEdits(
            parsed.data.edits,
            res,
          );
          if (!validated) return;

          const { normalizedEdits, editSafes } = validated;

          // Comments are metadata (never written) and may anchor to historical
          // revisions, so validate lexically instead of following working-tree symlinks.
          const normalizedComments: FinishPayload["comments"] = parsed.data.comments.map(
            (comment) => ({
              ...comment,
              filePath: resolveLexicalRelPath(comment.filePath),
            }),
          );

          const action = parsed.data.action;
          const shouldWrite =
            (action === "finish" || action === "save_only" || action === "pause") &&
            !options.noWrite;

          // Keep client-submitted edits strictly separate from recovered mid-session saves
          // so recovered disk files feed reporting/snapshots without ever entering the write loop.
          const submittedEdits = normalizedEdits;

          if (action === "pause" && options.noWrite) {
            for (const edit of submittedEdits) {
              const safe = editSafes.get(edit.path)!;
              const currentDisk =
                (await history.readFileAtRevision(safe.relPath, WORKING_REV)) ?? "";
              if (edit.content !== currentDisk) {
                sendError(
                  res,
                  400,
                  "Cannot pause with unsaved file edits in --no-write mode. Revert file edits or use Send.",
                );
                return;
              }
            }
          }

          // On finish/save_only/pause, recover any files saved mid-session via /api/save
          // that weren't resent (for reporting & snapshot priority — NEVER rewritten or unlinked).
          const recoveredEdits: FinishPayload["edits"] = [];
          if (action === "finish" || action === "save_only" || action === "pause") {
            for (const savedPath of savedWriteState.keys()) {
              if (editSafes.has(savedPath)) continue;
              let safe: { relPath: string; absPath: string };
              try {
                safe = await resolveSafePath(workspaceRoot, savedPath);
              } catch {
                // Skip if a previously saved path was replaced with an unsafe symlink outside the workspace
                continue;
              }
              const diskResult = await history.readFileStatusAtRevision(
                safe.relPath,
                WORKING_REV,
              );
              if (diskResult.kind === "text") {
                recoveredEdits.push({
                  path: safe.relPath,
                  content: diskResult.content,
                });
              }
            }
          }

          // Re-anchor any working-tree line comments and span comments (including on unvisited files)
          // against the latest submitted or on-disk content before saving a Pause draft or building the report.
          if (action === "finish" || action === "pause") {
            const submittedByPath = new Map(
              submittedEdits.map((e) => [e.path, e.content]),
            );
            const diskTextCache = new Map<string, string | null>();
            for (let i = 0; i < normalizedComments.length; i++) {
              const comment = normalizedComments[i]!;
              const needsLineReanchor = isWorkingTreeLineComment(comment);
              const needsSpanReanchor = comment.anchor.kind === "span";
              if (!needsLineReanchor && !needsSpanReanchor) continue;
              let latestText = submittedByPath.get(comment.filePath);
              if (latestText === undefined) {
                if (!diskTextCache.has(comment.filePath)) {
                  const safe = await resolveSafePath(
                    workspaceRoot,
                    comment.filePath,
                  ).catch(() => null);
                  const disk = safe
                    ? await history
                        .readFileAtRevision(safe.relPath, WORKING_REV)
                        .catch(() => null)
                    : null;
                  diskTextCache.set(comment.filePath, disk);
                }
                latestText = diskTextCache.get(comment.filePath) ?? undefined;
              }
              if (latestText !== undefined) {
                normalizedComments[i] = needsSpanReanchor
                  ? reanchorSpanComment(comment, latestText)
                  : reanchorWorkingLineComment(comment, latestText);
              }
            }
          }

          const allEdits: FinishPayload["edits"] = [
            ...submittedEdits,
            ...recoveredEdits,
          ];
          const normalizedRestoredEditedFiles = (
            parsed.data.restoredEditedFiles ?? []
          ).map((p) => resolveLexicalRelPath(p));

          // Validate & stage the paused draft (schema + 4 MiB cap + paths) BEFORE writing any workspace files
          let preparedDraft: PreparedPausedDraft | undefined;
          let pauseExpectedDraftId: string | null = null;
          if (action === "pause") {
            const ps = parsed.data.pauseState;
            const draftMode: SessionMode = ps?.mode ?? effectiveMode;
            const draftSelectedFile = ps?.selectedFile
              ? resolveLexicalRelPath(ps.selectedFile)
              : null;
            const draftFromRev = ps?.fromRev ?? defaults.defaultFromRev;
            const draftToRev = ps?.toRev ?? defaults.defaultToRev;
            const draftVerifiedIds = ps?.verifiedPriorIds ?? [];
            pauseExpectedDraftId =
              ps?.expectedDraftId !== undefined
                ? ps.expectedDraftId
                : (resumedDraft?.id ?? null);
            const draftEditedFiles = Array.from(
              new Set([
                ...(resumedDraft?.editedFiles ?? []),
                ...normalizedRestoredEditedFiles,
                ...allEdits
                  .filter((edit) => edit.content !== (baselines.get(edit.path) ?? ""))
                  .map((edit) => edit.path),
              ]),
            );
            preparedDraft = await preparePausedDraft({
              workspaceRoot,
              mode: draftMode,
              selectedFile: draftSelectedFile,
              targetFiles,
              editedFiles: draftEditedFiles,
              fromRev: draftFromRev,
              toRev: draftToRev,
              fromSession: priorSession?.sessionId,
              commentReplies: effectiveCommentReplies,
              comments: normalizedComments,
              generalNote: parsed.data.generalNote,
              verifiedPriorIds: draftVerifiedIds,
            });
          }

          const writtenPaths = new Set<string>();
          type RollbackEntry = {
            relPath: string;
            absPath: string;
            prevContent: string | null;
            writtenContent: string | null;
            prevRecord: SavedWriteRecord | undefined;
          };
          const rollbackEntries: RollbackEntry[] = [];
          const createdDirs: string[] = [];
          const createdDirSet = new Set<string>();

          const collectMissingParentDirs = async (fileAbsPath: string): Promise<void> => {
            const missing: string[] = [];
            let cur = path.dirname(fileAbsPath);
            while (cur.length > workspaceRoot.length && cur.startsWith(workspaceRoot + path.sep)) {
              if (createdDirSet.has(cur)) break;
              try {
                await fs.lstat(cur);
                break;
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                  missing.push(cur);
                  cur = path.dirname(cur);
                } else {
                  break;
                }
              }
            }
            for (const dir of missing.reverse()) {
              if (!createdDirSet.has(dir)) {
                createdDirSet.add(dir);
                createdDirs.push(dir);
              }
            }
          };

          const rollbackWorkspaceWrites = async (): Promise<void> => {
            for (const entry of [...rollbackEntries].reverse()) {
              try {
                const disk = await readExistingTextFileSafe(entry.absPath, entry.relPath).catch(
                  () => null,
                );
                const currentDisk = disk ? disk.content : null;
                if (currentDisk !== entry.writtenContent) {
                  savedWriteState.delete(entry.relPath);
                  continue;
                }
                if (entry.prevContent === null) {
                  await fs.unlink(entry.absPath).catch((err) => {
                    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
                  });
                  savedWriteState.delete(entry.relPath);
                } else {
                  await fs.mkdir(path.dirname(entry.absPath), { recursive: true });
                  await fs.writeFile(entry.absPath, entry.prevContent, "utf8");
                  if (entry.prevRecord) {
                    await recordSavedWrite(
                      entry.relPath,
                      entry.absPath,
                      entry.prevContent,
                      entry.prevRecord.revertTarget,
                    );
                  } else {
                    savedWriteState.delete(entry.relPath);
                  }
                }
              } catch {
                savedWriteState.delete(entry.relPath);
              }
            }
            for (const dir of [...createdDirs].reverse()) {
              await fs.rmdir(dir).catch(() => {});
            }
          };

          const applySubmittedWrites = async (): Promise<void> => {
            if (!shouldWrite) return;
            for (const edit of submittedEdits) {
              const baseline = baselines.get(edit.path) ?? "";
              const safe = editSafes.get(edit.path)!;
              const diskRead = await readExistingTextFileSafe(safe.absPath, edit.path);
              const currentDisk = diskRead.content;
              const prevRecord = savedWriteState.get(edit.path);
              const ownsDisk = await checkStillOwnsDisk(
                safe.absPath,
                prevRecord,
                currentDisk,
              );

              if (
                edit.content === baseline &&
                existedBeforeSession.get(edit.path) === false
              ) {
                if (ownsDisk && prevRecord) {
                  if (prevRecord.revertTarget === null) {
                    await fs.unlink(safe.absPath).catch((err) => {
                      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
                    });
                    rollbackEntries.push({
                      relPath: edit.path,
                      absPath: safe.absPath,
                      prevContent: currentDisk,
                      writtenContent: null,
                      prevRecord,
                    });
                  } else {
                    await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                    await fs.writeFile(safe.absPath, prevRecord.revertTarget, "utf8");
                    rollbackEntries.push({
                      relPath: edit.path,
                      absPath: safe.absPath,
                      prevContent: currentDisk,
                      writtenContent: prevRecord.revertTarget,
                      prevRecord,
                    });
                  }
                }
                savedWriteState.delete(edit.path);
              } else if (currentDisk !== edit.content) {
                await collectMissingParentDirs(safe.absPath);
                const revertTarget = ownsDisk && prevRecord ? prevRecord.revertTarget : currentDisk;
                await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                await fs.writeFile(safe.absPath, edit.content, "utf8");
                rollbackEntries.push({
                  relPath: edit.path,
                  absPath: safe.absPath,
                  prevContent: currentDisk,
                  writtenContent: edit.content,
                  prevRecord: ownsDisk ? prevRecord : undefined,
                });
                await recordSavedWrite(edit.path, safe.absPath, edit.content, revertTarget);
                if (edit.content !== baseline) {
                  writtenPaths.add(edit.path);
                }
              } else if (edit.content !== baseline) {
                writtenPaths.add(edit.path);
              }
            }

            // Mark recovered mid-session saves as written for reporting without rewriting them
            for (const rec of recoveredEdits) {
              const baseline = baselines.get(rec.path) ?? "";
              if (rec.content !== baseline) {
                writtenPaths.add(rec.path);
              }
            }
          };

          let pausedDraftId: string | undefined;
          let pausedCommentCount: number | undefined;
          let pausedVerifiedCount: number | undefined;
          let revertedFileCount = 0;
          let skippedRevertCount = 0;

          if (action === "cancel") {
            // Revert only files this session still owns on disk (matching content, mtime, and size),
            // leaving externally modified or unsafe files untouched.
            if (!options.noWrite && savedWriteState.size > 0) {
              for (const [savedPath, record] of [...savedWriteState.entries()]) {
                let safe: { absPath: string; relPath: string };
                try {
                  safe = await resolveSafePath(workspaceRoot, savedPath);
                } catch {
                  skippedRevertCount += 1;
                  savedWriteState.delete(savedPath);
                  continue;
                }
                const disk = await readExistingTextFileSafe(safe.absPath, savedPath).catch(
                  () => null,
                );
                const ownsDisk = await checkStillOwnsDisk(
                  safe.absPath,
                  record,
                  disk ? disk.content : null,
                );
                if (!ownsDisk) {
                  skippedRevertCount += 1;
                  savedWriteState.delete(savedPath);
                  continue;
                }
                if (record.revertTarget === null) {
                  let unlinked = false;
                  try {
                    await fs.unlink(safe.absPath);
                    unlinked = true;
                  } catch (err) {
                    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
                  }
                  if (unlinked) {
                    revertedFileCount += 1;
                  } else {
                    skippedRevertCount += 1;
                  }
                } else {
                  await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                  await fs.writeFile(safe.absPath, record.revertTarget, "utf8");
                  revertedFileCount += 1;
                }
                savedWriteState.delete(savedPath);
              }
            }
          } else if (action === "pause" && preparedDraft) {
            await withWorkspaceDraftLock(workspaceRoot, async (assertLockHeld) => {
              await verifyDraftCasUnlocked(workspaceRoot, {
                expectedDraftId: pauseExpectedDraftId,
              });
              try {
                await applySubmittedWrites();
                const savedDraft = await commitPreparedPausedDraftUnlocked(
                  preparedDraft,
                  async () => {
                    await assertLockHeld();
                    await verifyDraftCasUnlocked(workspaceRoot, {
                      expectedDraftId: pauseExpectedDraftId,
                    });
                  },
                );
                pausedDraftId = savedDraft.id;
                pausedCommentCount = savedDraft.comments.length;
                pausedVerifiedCount = savedDraft.verifiedPriorIds.length;
              } catch (writeErr) {
                await rollbackWorkspaceWrites();
                throw writeErr;
              }
            });
          } else if (shouldWrite && submittedEdits.length > 0) {
            try {
              await applySubmittedWrites();
            } catch (writeErr) {
              await rollbackWorkspaceWrites();
              throw writeErr;
            }
          } else if (shouldWrite) {
            for (const rec of recoveredEdits) {
              const baseline = baselines.get(rec.path) ?? "";
              if (rec.content !== baseline) {
                writtenPaths.add(rec.path);
              }
            }
          }

          const normalizedPayload: FinishPayload = {
            action,
            generalNote: parsed.data.generalNote,
            edits: allEdits,
            comments: normalizedComments,
            ...(parsed.data.pauseState ? { pauseState: parsed.data.pauseState } : {}),
            ...(parsed.data.clearPausedDraftId
              ? { clearPausedDraftId: parsed.data.clearPausedDraftId }
              : {}),
            ...(normalizedRestoredEditedFiles.length > 0
              ? { restoredEditedFiles: normalizedRestoredEditedFiles }
              : {}),
          };

          let snapshotId: string | undefined;
          let snapshotOk = true;

          if (action !== "cancel" && action !== "pause" && !options.noWrite) {
            snapshotOk = false;
            try {
              const savedSnapshot = await saveSessionSnapshot({
                workspaceRoot,
                history: baseHistory,
                editedFiles: Array.from(
                  new Set([
                    ...(resumedDraft?.editedFiles ?? []),
                    ...normalizedRestoredEditedFiles,
                    ...writtenPaths,
                    ...allEdits.map((edit) => edit.path),
                  ]),
                ),
                targetFiles,
                comments: normalizedComments,
                generalNote: parsed.data.generalNote,
              });
              snapshotId = savedSnapshot.id;
              snapshotOk = true;
            } catch (snapErr) {
              const msg =
                snapErr instanceof Error ? snapErr.message : String(snapErr);
              console.error(
                `rovancs warning: failed to save session snapshot: ${msg}`,
              );
            }
          }

          const result = buildSessionResult({
            workspaceRoot,
            baselines,
            payload: normalizedPayload,
            writtenPaths,
            snapshotId,
            pausedDraftId,
            pausedCommentCount,
            pausedVerifiedCount,
            ...(action === "cancel" ? { revertedFileCount, skippedRevertCount } : {}),
          });

          if (action === "finish" || action === "save_only") {
            let archiveOk = true;
            try {
              await archiveSession({
                sessionId,
                startedAt,
                mode: effectiveMode,
                workspaceRoot,
                fromRev: defaults.defaultFromRev,
                toRev: defaults.defaultToRev,
                baselines,
                payload: normalizedPayload,
                result,
                archiveEnabled: options.noArchive ? false : undefined,
              });
            } catch (archiveErr) {
              archiveOk = false;
              const msg =
                archiveErr instanceof Error
                  ? archiveErr.message
                  : String(archiveErr);
              console.error(`rovancs warning: failed to archive session: ${msg}`);
            }

            const targetClearDraftId = parsed.data.clearPausedDraftId;
            if (targetClearDraftId && snapshotOk && archiveOk) {
              try {
                await deletePausedDraft(workspaceRoot, targetClearDraftId);
              } catch (draftErr) {
                const msg =
                  draftErr instanceof Error ? draftErr.message : String(draftErr);
                console.error(
                  `rovancs warning: failed to clear paused draft: ${msg}`,
                );
              }
            }
          }

          settled = true;
          sendJson(res, 200, { ok: true, result });

          // Give the browser a moment to receive and render the response cleanly
          setTimeout(() => {
            void closeServer().then(() => {
              resolveResult(result);
            });
          }, 300);
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendError(res, 404, `Unknown API route: ${method} ${pathname}`);
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/theme.css") {
        const { css } = await readCustomThemeCss();
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(css, "utf8"),
        });
        res.end(method === "HEAD" ? undefined : css);
        return;
      }

      if (method === "GET" || method === "HEAD") {
        await serveStaticFile(res, webDir, pathname);
        return;
      }

      sendError(res, 405, `Method not allowed: ${method}`);
    } catch (err) {
      if (err instanceof UnsafePathError) {
        sendError(res, 403, err.message);
        return;
      }
      if (err instanceof InvalidRevisionError || err instanceof InvalidDraftError) {
        sendError(res, 400, err.message);
        return;
      }
      if (err instanceof DraftConflictError) {
        sendJson(res, 409, {
          error: err.message,
          ...(err.currentDraftId ? { currentDraftId: err.currentDraftId } : {}),
        });
        return;
      }
      if (err instanceof DraftBusyError) {
        sendError(res, 503, err.message);
        return;
      }
      if (err instanceof PayloadTooLargeError || err instanceof DraftTooLargeError) {
        sendError(res, 413, err.message);
        return;
      }
      if (err instanceof SyntaxError) {
        sendError(res, 400, `Malformed JSON: ${err.message}`);
        return;
      }
      const message = err instanceof Error ? err.message : "Internal Server Error";
      sendError(res, 500, message);
    }
  });

  const closeServer = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      // Don't let a stalled/keep-alive socket block the result forever.
      setTimeout(() => server.closeAllConnections?.(), 500).unref();
    });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    await closeServer();
    throw new Error("Failed to bind HTTP server on 127.0.0.1");
  }
  boundPort = addr.port;

  const url = `http://127.0.0.1:${addr.port}/?session=${sessionId}`;
  options.onListening?.(url);

  if (options.openBrowser !== false) {
    openUrl(url);
  }

  return {
    sessionId,
    url,
    port: addr.port,
    server,
    resultPromise,
    close: async () => {
      await closeServer();
      if (!settled) {
        settled = true;
        rejectResult(new Error("Session closed before completion"));
      }
    },
  };
}

export async function runSession(
  options: SessionOptions,
): Promise<SessionResult> {
  const running = await startSessionServer(options);
  return running.resultPromise;
}
