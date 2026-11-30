import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  DiffFileResponse,
  DocumentState,
  FileChangeStatus,
  FinishPayload,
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
import {
  archiveSession,
  readRovancsConfig,
  resolveArchiveEnabled,
} from "./archive.js";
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

const FinishEditSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const SavePayloadSchema = z.object({
  edits: z.array(FinishEditSchema),
});

const FinishPayloadSchema = z.object({
  action: z.enum(["finish", "save_only", "cancel"]),
  generalNote: z.string().optional(),
  edits: z.array(FinishEditSchema),
  comments: z.array(CommentItemSchema),
});

export interface SessionOptions {
  workspaceRoot: string;
  mode: SessionMode;
  files?: string[];
  fromRev?: string;
  toRev?: string;
  fromSession?: string;
  commentReplies?: Record<string, string>;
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
  const baseHistory = await createHistoryProvider(workspaceRoot);
  let history: HistoryProvider = baseHistory;
  let priorSession: PriorSessionContext | undefined;

  const trimmedFromRev = options.fromRev?.trim() || undefined;
  const trimmedToRev = options.toRev?.trim() || undefined;
  const rawFromSession = options.fromSession?.trim() || undefined;

  const sessionFromOption = rawFromSession
    ? isSnapshotRev(rawFromSession)
      ? parseSnapshotId(rawFromSession)
      : rawFromSession
    : null;
  const sessionFromFromRev =
    trimmedFromRev && isSnapshotRev(trimmedFromRev)
      ? parseSnapshotId(trimmedFromRev)
      : null;
  const sessionFromToRev =
    trimmedToRev && isSnapshotRev(trimmedToRev)
      ? parseSnapshotId(trimmedToRev)
      : null;

  // Reject conflicting base inputs when --from-session is paired with a different --from revision
  if (sessionFromOption && trimmedFromRev && !sessionFromFromRev) {
    throw new InvalidRevisionError(
      `Cannot combine --from-session (${sessionFromOption}) with a different --from revision (${trimmedFromRev})`,
    );
  }

  // Reject conflicting snapshot IDs across --from-session / --from / --to upfront
  const requestedIds = [
    sessionFromOption,
    sessionFromFromRev,
    sessionFromToRev,
  ].filter((v): v is string => v !== null);
  const uniqueRequestedIds = Array.from(new Set(requestedIds));
  if (uniqueRequestedIds.length > 1) {
    throw new InvalidRevisionError(
      `Cannot compare two different session snapshots in one range: ${uniqueRequestedIds.join(" vs ")}`,
    );
  }
  const requestedSessionId = uniqueRequestedIds[0] ?? null;

  if (requestedSessionId) {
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
    priorSession = buildPriorSessionContext(snapshot, options.commentReplies);
  }

  // Only default fromRev to the snapshot when --from-session (or fromRev) selected it,
  // never when the snapshot came solely from --to (which would collapse to an empty range).
  const snapshotCameOnlyFromToRev =
    !sessionFromOption && !sessionFromFromRev && Boolean(sessionFromToRev);
  const effectiveFromRev =
    trimmedFromRev ??
    (priorSession && !snapshotCameOnlyFromToRev
      ? priorSession.snapshotRev
      : undefined);
  const effectiveToRev =
    trimmedToRev ??
    (priorSession && !snapshotCameOnlyFromToRev ? WORKING_REV : undefined);

  // Resolve revisions before binding/opening the browser so bad --from/--to fail fast.
  const defaults = await determineDefaultRevisions(
    history,
    options.mode,
    effectiveFromRev,
    effectiveToRev,
  );
  const webDir = await resolveExistingWebDir();
  const sessionId = crypto.randomUUID();
  const startedAt = new Date();
  const { targetFiles, focusDirPrefixes } = await normalizeRequestedFiles(
    workspaceRoot,
    options.files,
  );

  // Maps repo-relative path -> initial baseline content recorded on first read
  const baselines = new Map<string, string>();
  // Tracks whether a path existed on disk before the session first modified it
  const existedBeforeSession = new Map<string, boolean>();
  // Tracks files written mid-session via POST /api/save so Finish reports them or Cancel reverts them
  const savedOnDiskPaths = new Set<string>();
  let settled = false;
  let boundPort = 0;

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
        const initialFile =
          targetFiles[0] ??
          firstInFocusDir?.path ??
          firstModified?.path ??
          mergedFiles[0]?.path ??
          null;

        const payload: SessionInitPayload = {
          sessionId,
          mode: options.mode,
          workspaceRoot,
          workspaceName: path.basename(workspaceRoot) || workspaceRoot,
          isGitRepo: history.isGitRepo,
          noWrite: Boolean(options.noWrite),
          hasSavedToDisk: savedOnDiskPaths.size > 0,
          initialFile,
          targetFiles,
          files: mergedFiles,
          revisions,
          defaultFromRev: defaults.defaultFromRev,
          defaultToRev: defaults.defaultToRev,
          ...(priorSession ? { priorSession } : {}),
        };

        sendJson(res, 200, payload);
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
        const files = await history.listChangedFiles(fromRev, toRev);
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
          const changed = await history.listChangedFiles(fromRev, toRev);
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
            if (!workingSafeRel) {
              return { kind: "missing" };
            }
            return history.readFileStatusAtRevision(workingSafeRel, rev);
          }
          return history.readFileStatusAtRevision(relPath, rev);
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
          for (const edit of validated.normalizedEdits) {
            const safe = validated.editSafes.get(edit.path)!;
            const baseline = baselines.get(edit.path) ?? "";
            const currentDisk = await history.readFileAtRevision(
              safe.relPath,
              WORKING_REV,
            );
            if (
              edit.content === baseline &&
              existedBeforeSession.get(edit.path) === false
            ) {
              if (currentDisk !== null) {
                await fs.unlink(safe.absPath).catch((err) => {
                  if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw err;
                  }
                });
              }
              savedOnDiskPaths.delete(edit.path);
              savedPaths.push(edit.path);
              continue;
            }
            if (currentDisk === edit.content) {
              if (edit.content === baseline) savedOnDiskPaths.delete(edit.path);
              savedPaths.push(edit.path);
              continue;
            }
            await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
            await fs.writeFile(safe.absPath, edit.content, "utf8");
            // Back at baseline: nothing for Cancel to revert anymore.
            if (edit.content === baseline) savedOnDiskPaths.delete(edit.path);
            else savedOnDiskPaths.add(edit.path);
            savedPaths.push(edit.path);
          }

          sendJson(res, 200, {
            ok: true,
            result: { savedPaths, hasSavedToDisk: savedOnDiskPaths.size > 0 },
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
            (action === "finish" || action === "save_only") && !options.noWrite;

          // On finish/save_only, recover any files saved mid-session via /api/save
          // that weren't resent (e.g. after a browser tab reload).
          if (action === "finish" || action === "save_only") {
            for (const savedPath of savedOnDiskPaths) {
              if (editSafes.has(savedPath)) continue;
              const safe = await resolveSafePath(workspaceRoot, savedPath);
              const diskResult = await history.readFileStatusAtRevision(
                safe.relPath,
                WORKING_REV,
              );
              if (diskResult.kind === "text") {
                normalizedEdits.push({
                  path: safe.relPath,
                  content: diskResult.content,
                });
                editSafes.set(safe.relPath, safe);
              }
            }
          }

          const writtenPaths = new Set<string>();

          if (action === "cancel") {
            // Revert any files written mid-session via /api/save so Cancel leaves disk untouched
            if (!options.noWrite && savedOnDiskPaths.size > 0) {
              for (const savedPath of savedOnDiskPaths) {
                const safe = await resolveSafePath(workspaceRoot, savedPath);
                const existed = existedBeforeSession.get(safe.relPath);
                if (existed === false) {
                  await fs.unlink(safe.absPath).catch((err) => {
                    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                      throw err;
                    }
                  });
                } else {
                  const baseline = baselines.get(safe.relPath) ?? "";
                  await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                  await fs.writeFile(safe.absPath, baseline, "utf8");
                }
              }
              savedOnDiskPaths.clear();
            }
          } else if (shouldWrite) {
            for (const edit of normalizedEdits) {
              const baseline = baselines.get(edit.path) ?? "";
              const safe = editSafes.get(edit.path)!;
              const currentDisk = await history.readFileAtRevision(
                safe.relPath,
                WORKING_REV,
              );
              if (
                edit.content === baseline &&
                existedBeforeSession.get(edit.path) === false
              ) {
                if (currentDisk !== null) {
                  await fs.unlink(safe.absPath).catch((err) => {
                    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                      throw err;
                    }
                  });
                }
              } else if (currentDisk !== edit.content) {
                await fs.mkdir(path.dirname(safe.absPath), { recursive: true });
                await fs.writeFile(safe.absPath, edit.content, "utf8");
                if (edit.content !== baseline) {
                  writtenPaths.add(edit.path);
                }
              } else if (edit.content !== baseline) {
                writtenPaths.add(edit.path);
              }
            }
          }

          const normalizedPayload: FinishPayload = {
            action,
            generalNote: parsed.data.generalNote,
            edits: normalizedEdits,
            comments: normalizedComments,
          };

          const archiveConfig = await readRovancsConfig();
          const retentionEnabled = resolveArchiveEnabled(
            archiveConfig,
            options.noArchive ? false : undefined,
          ).enabled;

          let snapshotId: string | undefined;
          if (action !== "cancel" && !options.noWrite && retentionEnabled) {
            try {
              const savedSnapshot = await saveSessionSnapshot({
                workspaceRoot,
                history: baseHistory,
                editedFiles: Array.from(
                  new Set([
                    ...writtenPaths,
                    ...normalizedEdits.map((edit) => edit.path),
                  ]),
                ),
                targetFiles,
                comments: normalizedComments,
                generalNote: parsed.data.generalNote,
              });
              snapshotId = savedSnapshot.id;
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
          });

          if (action === "finish" || action === "save_only") {
            try {
              await archiveSession({
                sessionId,
                startedAt,
                mode: options.mode,
                workspaceRoot,
                fromRev: defaults.defaultFromRev,
                toRev: defaults.defaultToRev,
                baselines,
                payload: normalizedPayload,
                result,
                archiveEnabled: options.noArchive ? false : undefined,
              });
            } catch (archiveErr) {
              const msg =
                archiveErr instanceof Error
                  ? archiveErr.message
                  : String(archiveErr);
              console.error(`rovancs warning: failed to archive session: ${msg}`);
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
      if (err instanceof InvalidRevisionError) {
        sendError(res, 400, err.message);
        return;
      }
      if (err instanceof PayloadTooLargeError) {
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
