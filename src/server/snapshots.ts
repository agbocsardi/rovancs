import crypto from "node:crypto";
import { constants as fsConstants, createReadStream, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CommentAnchor,
  CommentItem,
  PriorCommentItem,
  PriorSessionContext,
  RevisionRef,
  TreeFileEntry,
} from "../shared/types.js";
import { getDefaultDataDir } from "./archive.js";
import {
  EMPTY_REV,
  InvalidRevisionError,
  UnsafePathError,
  WORKING_REV,
  readGitProjectMetadata,
  resolveLexicalRelPath,
  resolveSafePath,
  type FileReadResult,
  type HistoryProvider,
} from "./history.js";
import { assignCommentRefIds } from "./report.js";

export const SNAPSHOT_REV_PREFIX = "snapshot:";

const SNAPSHOT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SNAPSHOT_FILENAME_RE = /^[a-zA-Z0-9_-]{4,64}\.json$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_NONGIT_SNAPSHOT_FILES = 200;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_TOTAL_SNAPSHOT_BYTES = 25 * 1024 * 1024; // 25 MiB (counted on JSON-serialized content)
const MAX_SNAPSHOT_JSON_BYTES = 40 * 1024 * 1024; // 40 MiB upper bound on snapshot JSON read
const MAX_HASH_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB cap for streaming SHA-256 of omitted/binary files
const MAX_RETAINED_SNAPSHOTS = 20;

export interface SnapshotFileEntry {
  content: string | null;
  binary?: boolean;
  /** True when a regular file exceeded snapshot size caps and its full text was omitted. */
  omitted?: boolean;
  /** Streaming SHA-256 hex digest recorded for size-omitted files so unchanged ones stay clean. */
  sha256?: string;
}

export interface SnapshotCommentRecord {
  refId: string;
  id: string;
  filePath: string;
  body: string;
  anchor: CommentAnchor;
  createdAt: string;
}

export interface SessionSnapshot {
  schemaVersion: 1;
  id: string;
  timestamp: string;
  workspaceRoot: string;
  gitCommonDir: string | null;
  gitPrefix?: string | null;
  headCommit: string | null;
  /** True when a non-git workspace exceeded MAX_NONGIT_SNAPSHOT_FILES and remaining files were not captured. */
  truncated?: boolean;
  /** Lightweight path inventory of non-git workspace files at snapshot time (enables detecting newly added files even when truncated). */
  knownFiles?: string[];
  files: Record<string, SnapshotFileEntry>;
  comments: SnapshotCommentRecord[];
  generalNote?: string;
}

export interface SaveSessionSnapshotInput {
  workspaceRoot: string;
  history: HistoryProvider;
  editedFiles?: string[];
  targetFiles?: string[];
  comments?: CommentItem[];
  generalNote?: string;
  env?: NodeJS.ProcessEnv;
}

export function isSnapshotRev(rev: string): boolean {
  return parseSnapshotId(rev) !== null;
}

export function parseSnapshotId(rev: string): string | null {
  const trimmed = rev.trim();
  if (!trimmed.startsWith(SNAPSHOT_REV_PREFIX)) return null;
  const id = trimmed.slice(SNAPSHOT_REV_PREFIX.length);
  if (id === "latest" || SNAPSHOT_ID_RE.test(id)) {
    return id;
  }
  return null;
}

export function resolveSnapshotsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envDir = env.ROVANCS_SNAPSHOTS_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(getDefaultDataDir(env), "snapshots");
}

function hashTextSha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

async function readUtf8Bounded(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  let handle: fs.FileHandle | undefined;
  try {
    const nonBlockFlag =
      typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
    handle = await fs.open(filePath, fsConstants.O_RDONLY | nonBlockFlag);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    const capPlusOne = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, capPlusOne));
    while (total < capPlusOne) {
      const remaining = capPlusOne - total;
      const { bytesRead } = await handle.read(
        buf,
        0,
        Math.min(buf.length, remaining),
        null,
      );
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    if (total > maxBytes) {
      return null;
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle?.close();
  }
}

async function hashFileSha256(absPath: string, size: number): Promise<string | undefined> {
  if (size > MAX_HASH_FILE_BYTES) return undefined;
  return new Promise((resolve) => {
    const hash = crypto.createHash("sha256");
    const stream = createReadStream(absPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", () => resolve(undefined));
  });
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => {});
  }
}

async function canonicalizePath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => path.resolve(target));
}

function isValidSnapshotFileEntry(value: unknown): value is SnapshotFileEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Partial<SnapshotFileEntry>;
  if (entry.content !== null && typeof entry.content !== "string") {
    return false;
  }
  if (entry.binary !== undefined && typeof entry.binary !== "boolean") {
    return false;
  }
  if (entry.omitted !== undefined && typeof entry.omitted !== "boolean") {
    return false;
  }
  if (entry.sha256 !== undefined && typeof entry.sha256 !== "string") {
    return false;
  }
  return true;
}

function isValidSnapshotCommentRecord(value: unknown): value is SnapshotCommentRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const c = value as Partial<SnapshotCommentRecord>;
  if (
    typeof c.refId !== "string" ||
    typeof c.id !== "string" ||
    typeof c.filePath !== "string" ||
    typeof c.body !== "string" ||
    typeof c.createdAt !== "string"
  ) {
    return false;
  }
  if (!c.anchor || typeof c.anchor !== "object" || Array.isArray(c.anchor)) {
    return false;
  }
  const a = c.anchor as Partial<CommentAnchor>;
  if (
    (a.kind !== "span" && a.kind !== "line") ||
    typeof a.startLine !== "number" ||
    typeof a.endLine !== "number" ||
    typeof a.quote !== "string"
  ) {
    return false;
  }
  return true;
}

function isValidSnapshotRecord(value: unknown): value is SessionSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Partial<SessionSnapshot>;
  if (obj.schemaVersion !== 1) return false;
  if (typeof obj.id !== "string" || !SNAPSHOT_ID_RE.test(obj.id)) return false;
  if (typeof obj.timestamp !== "string") return false;
  if (typeof obj.workspaceRoot !== "string") return false;
  if (obj.gitCommonDir !== null && typeof obj.gitCommonDir !== "string") {
    return false;
  }
  if (
    obj.gitPrefix !== undefined &&
    obj.gitPrefix !== null &&
    typeof obj.gitPrefix !== "string"
  ) {
    return false;
  }
  if (
    obj.headCommit !== null &&
    (typeof obj.headCommit !== "string" || !COMMIT_SHA_RE.test(obj.headCommit))
  ) {
    return false;
  }
  if (obj.truncated !== undefined && typeof obj.truncated !== "boolean") {
    return false;
  }
  if (
    obj.knownFiles !== undefined &&
    (!Array.isArray(obj.knownFiles) ||
      !obj.knownFiles.every((p) => typeof p === "string"))
  ) {
    return false;
  }
  if (obj.generalNote !== undefined && typeof obj.generalNote !== "string") {
    return false;
  }
  if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) {
    return false;
  }
  for (const entry of Object.values(obj.files)) {
    if (!isValidSnapshotFileEntry(entry)) return false;
  }
  if (!Array.isArray(obj.comments)) return false;
  for (const comment of obj.comments) {
    if (!isValidSnapshotCommentRecord(comment)) return false;
  }
  return true;
}

function matchesWorkspace(
  snapshot: SessionSnapshot,
  canonicalWorkspace: string,
  canonicalGitCommonDir: string | null,
  gitPrefix: string | null,
  allowCrossWorktree: boolean,
): boolean {
  if (snapshot.workspaceRoot === canonicalWorkspace) {
    return true;
  }
  if (
    allowCrossWorktree &&
    canonicalGitCommonDir !== null &&
    snapshot.gitCommonDir !== null &&
    snapshot.gitCommonDir === canonicalGitCommonDir
  ) {
    const snapPrefix = snapshot.gitPrefix ?? "";
    const currentPrefix = gitPrefix ?? "";
    return snapPrefix === currentPrefix;
  }
  return false;
}

async function pruneOldSnapshots(snapshotsDir: string): Promise<void> {
  try {
    const entries = await fs.readdir(snapshotsDir, { withFileTypes: true });
    const snapshotFiles = entries
      .filter((entry) => entry.isFile() && SNAPSHOT_FILENAME_RE.test(entry.name))
      .map((entry) => path.join(snapshotsDir, entry.name));

    if (snapshotFiles.length <= MAX_RETAINED_SNAPSHOTS) {
      return;
    }

    const withStats = await Promise.all(
      snapshotFiles.map(async (filePath) => {
        const stat = await fs.stat(filePath).catch(() => null);
        return stat ? { filePath, mtimeMs: stat.mtimeMs } : null;
      }),
    );

    const existing = withStats.filter(
      (item): item is { filePath: string; mtimeMs: number } => item !== null,
    );
    if (existing.length <= MAX_RETAINED_SNAPSHOTS) {
      return;
    }

    existing.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.filePath.localeCompare(a.filePath);
    });

    const toDelete = existing.slice(MAX_RETAINED_SNAPSHOTS);
    await Promise.all(
      toDelete.map((item) => fs.unlink(item.filePath).catch(() => {})),
    );
  } catch {
    // Best-effort pruning; never fail snapshot save
  }
}

export async function saveSessionSnapshot(
  input: SaveSessionSnapshotInput,
): Promise<SessionSnapshot> {
  const {
    history,
    editedFiles = [],
    targetFiles = [],
    comments = [],
    generalNote,
    env = process.env,
  } = input;

  const workspaceRoot = await canonicalizePath(input.workspaceRoot);
  const gitMeta = await readGitProjectMetadata(workspaceRoot);
  const headCommit =
    history.isGitRepo && gitMeta.head && COMMIT_SHA_RE.test(gitMeta.head)
      ? gitMeta.head
      : null;
  const gitCommonDir = history.isGitRepo ? gitMeta.gitCommonDir : null;
  const gitPrefix = history.isGitRepo ? gitMeta.gitPrefix : null;

  const candidatePaths: string[] = [];
  const candidateSet = new Set<string>();
  const addCandidate = (rawPath: string): void => {
    try {
      const clean = resolveLexicalRelPath(rawPath);
      if (!candidateSet.has(clean)) {
        candidateSet.add(clean);
        candidatePaths.push(clean);
      }
    } catch {
      // Skip invalid or forbidden paths
    }
  };

  // 1. Always capture edited, commented, and explicitly focused files first
  for (const p of editedFiles) addCandidate(p);
  for (const c of comments) addCandidate(c.filePath);
  for (const p of targetFiles) addCandidate(p);

  // 2. Capture repo-wide dirty/staged/untracked files in git, or workspace text files outside git
  let truncated = false;
  let knownFiles: string[] | undefined;
  if (history.isGitRepo) {
    const changed = await history.listChangedFiles(
      headCommit ?? EMPTY_REV,
      WORKING_REV,
    );
    for (const entry of changed) {
      addCandidate(entry.path);
      if (entry.oldPath) {
        addCandidate(entry.oldPath);
      }
    }
  } else {
    const wsFiles = await history.listWorkspaceFiles();
    knownFiles = wsFiles.map((entry) => entry.path);
    for (const entry of wsFiles) {
      if (candidateSet.has(entry.path)) continue;
      if (candidatePaths.length >= MAX_NONGIT_SNAPSHOT_FILES) {
        truncated = true;
        break;
      }
      addCandidate(entry.path);
    }
  }

  const files: Record<string, SnapshotFileEntry> = {};
  let totalBytes = 0;

  for (const relPath of candidatePaths) {
    let safe: { relPath: string; absPath: string };
    try {
      safe = await resolveSafePath(workspaceRoot, relPath);
    } catch {
      // Skip paths that escape workspace via working-tree symlinks
      continue;
    }

    // Check file type & size upfront so FIFOs/devices never hang and giant files stay bounded
    let preStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
    try {
      preStat = await fs.stat(safe.absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        files[relPath] = { content: null };
        continue;
      }
      throw err;
    }

    if (preStat.isDirectory()) {
      // Record absence of a regular file so a tracked file replaced by a directory
      // doesn't fall back to headCommit and falsely show as deleted next turn.
      files[relPath] = { content: null };
      continue;
    }

    if (!preStat.isFile()) {
      continue;
    }

    if (
      preStat.size > MAX_SINGLE_FILE_BYTES ||
      totalBytes + preStat.size > MAX_TOTAL_SNAPSHOT_BYTES
    ) {
      const sha256 = await hashFileSha256(safe.absPath, preStat.size);
      files[relPath] = {
        content: null,
        omitted: true,
        ...(sha256 ? { sha256 } : {}),
      };
      continue;
    }

    const readStatus = await history.readFileStatusAtRevision(
      relPath,
      WORKING_REV,
    );
    if (readStatus.kind === "directory" || readStatus.kind === "missing") {
      files[relPath] = { content: null };
      continue;
    }
    if (readStatus.kind === "binary") {
      const sha256 = await hashFileSha256(safe.absPath, preStat.size);
      files[relPath] = {
        content: null,
        binary: true,
        ...(sha256 ? { sha256 } : {}),
      };
      continue;
    }

    const serializedBytes = Buffer.byteLength(
      JSON.stringify(readStatus.content),
      "utf8",
    );
    if (
      serializedBytes > MAX_SINGLE_FILE_BYTES ||
      totalBytes + serializedBytes > MAX_TOTAL_SNAPSHOT_BYTES
    ) {
      files[relPath] = {
        content: null,
        omitted: true,
        sha256: hashTextSha256(readStatus.content),
      };
      continue;
    }

    totalBytes += serializedBytes;
    files[relPath] = { content: readStatus.content };
  }

  const numberedComments: SnapshotCommentRecord[] = assignCommentRefIds(
    comments,
  ).map(({ refId, comment }) => ({
    refId,
    id: comment.id,
    filePath: comment.filePath,
    body: comment.body,
    anchor: comment.anchor,
    createdAt: comment.createdAt,
  }));

  const id = crypto.randomBytes(6).toString("hex");
  const trimmedNote = generalNote?.trim() || undefined;
  const snapshot: SessionSnapshot = {
    schemaVersion: 1,
    id,
    timestamp: new Date().toISOString(),
    workspaceRoot,
    gitCommonDir,
    gitPrefix,
    headCommit,
    ...(truncated ? { truncated: true } : {}),
    ...(knownFiles ? { knownFiles } : {}),
    files,
    comments: numberedComments,
    ...(trimmedNote ? { generalNote: trimmedNote } : {}),
  };

  const snapshotsDir = resolveSnapshotsDir(env);
  await ensurePrivateDir(snapshotsDir);

  const finalPath = path.join(snapshotsDir, `${id}.json`);
  const tmpPath = path.join(
    snapshotsDir,
    `.${id}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );

  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      await fs.chmod(tmpPath, 0o600).catch(() => {});
    }
    await fs.rename(tmpPath, finalPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  await pruneOldSnapshots(snapshotsDir);
  return snapshot;
}

export async function loadSessionSnapshot(
  idOrLatest: string,
  workspaceRoot: string,
  gitCommonDir: string | null,
  gitPrefix: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionSnapshot> {
  const trimmed = idOrLatest.trim();
  const canonicalWorkspace = await canonicalizePath(workspaceRoot);
  const canonicalGitCommonDir = gitCommonDir
    ? await canonicalizePath(gitCommonDir)
    : null;
  const snapshotsDir = resolveSnapshotsDir(env);

  if (trimmed === "latest") {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(snapshotsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new InvalidRevisionError(
          `No prior rovancs session snapshots found for workspace: ${canonicalWorkspace}`,
        );
      }
      throw err;
    }

    // Stat files first and sort newest-first by mtimeMs so we avoid reading stale snapshots unnecessarily
    const regularFiles = entries
      .filter((entry) => entry.isFile() && SNAPSHOT_FILENAME_RE.test(entry.name))
      .map((entry) => path.join(snapshotsDir, entry.name));

    const statResults = await Promise.all(
      regularFiles.map(async (filePath) => {
        const stat = await fs.lstat(filePath).catch(() => null);
        return stat && stat.isFile() && stat.size <= MAX_SNAPSHOT_JSON_BYTES
          ? { filePath, mtimeMs: stat.mtimeMs }
          : null;
      }),
    );

    const sortedFiles = statResults
      .filter((item): item is { filePath: string; mtimeMs: number } => item !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    let best: { snapshot: SessionSnapshot; mtimeMs: number } | null = null;
    for (const item of sortedFiles) {
      // Once we have a matching workspace snapshot and have moved >2s older in mtime,
      // stop reading older snapshot payloads.
      if (best !== null && best.mtimeMs - item.mtimeMs > 2_000) {
        break;
      }
      try {
        const raw = await readUtf8Bounded(item.filePath, MAX_SNAPSHOT_JSON_BYTES);
        if (raw === null) continue;
        const parsed = JSON.parse(raw) as unknown;
        if (!isValidSnapshotRecord(parsed)) continue;
        // Restrict "latest" strictly to the current workspaceRoot so parallel worktrees
        // never silently load each other's snapshots.
        if (
          matchesWorkspace(
            parsed,
            canonicalWorkspace,
            canonicalGitCommonDir,
            gitPrefix,
            false,
          )
        ) {
          if (best === null) {
            best = { snapshot: parsed, mtimeMs: item.mtimeMs };
          } else {
            const curTime = Date.parse(parsed.timestamp);
            const bestTime = Date.parse(best.snapshot.timestamp);
            const isNewer =
              !Number.isNaN(curTime) && !Number.isNaN(bestTime) && curTime !== bestTime
                ? curTime > bestTime
                : parsed.timestamp.localeCompare(best.snapshot.timestamp) > 0 ||
                  (parsed.timestamp === best.snapshot.timestamp &&
                    item.mtimeMs > best.mtimeMs);
            if (isNewer) {
              best = { snapshot: parsed, mtimeMs: item.mtimeMs };
            }
          }
        }
      } catch {
        // Ignore unreadable or malformed snapshot files during scan
      }
    }

    if (best === null) {
      throw new InvalidRevisionError(
        `No prior rovancs session snapshots found for workspace: ${canonicalWorkspace}`,
      );
    }

    return best.snapshot;
  }

  if (!SNAPSHOT_ID_RE.test(trimmed)) {
    throw new InvalidRevisionError(`Invalid session snapshot ID: ${idOrLatest}`);
  }

  const filePath = path.join(snapshotsDir, `${trimmed}.json`);
  let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    fileStat = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new InvalidRevisionError(`Session snapshot not found: ${trimmed}`);
    }
    throw err;
  }
  if (!fileStat.isFile()) {
    throw new UnsafePathError(
      `Session snapshot "${trimmed}" is not a regular file`,
    );
  }
  if (fileStat.size > MAX_SNAPSHOT_JSON_BYTES) {
    throw new InvalidRevisionError(
      `Session snapshot "${trimmed}" exceeds maximum allowed size`,
    );
  }

  let raw: string | null;
  try {
    raw = await readUtf8Bounded(filePath, MAX_SNAPSHOT_JSON_BYTES);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new InvalidRevisionError(`Session snapshot not found: ${trimmed}`);
    }
    throw err;
  }
  if (raw === null) {
    throw new InvalidRevisionError(
      `Session snapshot "${trimmed}" exceeds maximum allowed size`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidRevisionError(`Corrupted session snapshot: ${trimmed}`);
  }

  if (!isValidSnapshotRecord(parsed) || parsed.id !== trimmed) {
    throw new InvalidRevisionError(`Invalid session snapshot format: ${trimmed}`);
  }

  if (
    !matchesWorkspace(
      parsed,
      canonicalWorkspace,
      canonicalGitCommonDir,
      gitPrefix,
      true,
    )
  ) {
    throw new UnsafePathError(
      `Session snapshot "${trimmed}" does not belong to this workspace`,
    );
  }

  return parsed;
}

export function buildPriorSessionContext(
  snapshot: SessionSnapshot,
  commentReplies?: Record<string, string>,
): PriorSessionContext {
  const comments: PriorCommentItem[] = snapshot.comments.map((c) => {
    let trimmedReply = "";
    if (commentReplies) {
      const byRef = Object.prototype.hasOwnProperty.call(commentReplies, c.refId)
        ? commentReplies[c.refId]
        : undefined;
      const byId = Object.prototype.hasOwnProperty.call(commentReplies, c.id)
        ? commentReplies[c.id]
        : undefined;
      const refTrimmed = typeof byRef === "string" ? byRef.trim() : "";
      const idTrimmed = typeof byId === "string" ? byId.trim() : "";
      trimmedReply = refTrimmed || idTrimmed;
    }

    return {
      refId: c.refId,
      id: c.id,
      filePath: c.filePath,
      body: c.body,
      anchor: c.anchor,
      createdAt: c.createdAt,
      ...(trimmedReply ? { agentReply: trimmedReply } : {}),
    };
  });

  return {
    sessionId: snapshot.id,
    snapshotRev: `${SNAPSHOT_REV_PREFIX}${snapshot.id}`,
    timestamp: snapshot.timestamp,
    ...(snapshot.generalNote ? { generalNote: snapshot.generalNote } : {}),
    comments,
  };
}

export interface WrapHistoryOptions {
  allowLatestAlias?: boolean;
}

export function wrapHistoryWithSnapshot(
  base: HistoryProvider,
  snapshot: SessionSnapshot,
  options: WrapHistoryOptions = {},
): HistoryProvider {
  const snapshotRev = `${SNAPSHOT_REV_PREFIX}${snapshot.id}`;
  const latestRevAlias = `${SNAPSHOT_REV_PREFIX}latest`;
  const allowLatestAlias = Boolean(options.allowLatestAlias);

  const isThisSnapshotRev = (revId: string): boolean => {
    const trimmed = revId.trim();
    return (
      trimmed === snapshotRev ||
      (allowLatestAlias && trimmed === latestRevAlias)
    );
  };

  let fallbackHeadPromise: Promise<string | null> | null = null;
  const resolveFallbackHeadCommit = async (): Promise<string | null> => {
    if (!base.isGitRepo || !snapshot.headCommit) {
      return null;
    }
    if (!COMMIT_SHA_RE.test(snapshot.headCommit)) {
      throw new InvalidRevisionError(
        `Session snapshot "${snapshot.id}" has an invalid base commit reference`,
      );
    }
    if (!fallbackHeadPromise) {
      fallbackHeadPromise = base
        .resolveRevisionId(snapshot.headCommit)
        .catch(() => null);
    }
    const resolved = await fallbackHeadPromise;
    if (!resolved) {
      throw new InvalidRevisionError(
        `Session snapshot "${snapshot.id}" references git commit ${snapshot.headCommit.slice(0, 7)}, which is no longer available in this repository`,
      );
    }
    return resolved;
  };

  const wrapped: HistoryProvider = {
    isGitRepo: base.isGitRepo,
    workspaceRoot: base.workspaceRoot,

    async listRevisions(limit?: number): Promise<RevisionRef[]> {
      const baseRevs = await base.listRevisions(limit);
      const snapshotEntry: RevisionRef = {
        id: snapshotRev,
        label: `Prior session (${snapshot.id.slice(0, 6)})`,
        kind: "turn",
        shortHash: snapshot.id.slice(0, 6),
        timestamp: snapshot.timestamp,
      };
      return [snapshotEntry, ...baseRevs];
    },

    async listWorkspaceFiles(): Promise<TreeFileEntry[]> {
      return base.listWorkspaceFiles();
    },

    async hasCommits(): Promise<boolean> {
      return base.hasCommits();
    },

    async hasStagedChanges(): Promise<boolean> {
      return base.hasStagedChanges();
    },

    async hasWorkingChanges(): Promise<boolean> {
      return base.hasWorkingChanges();
    },

    async resolveRevisionId(revId: string): Promise<string | null> {
      if (isThisSnapshotRev(revId)) {
        await resolveFallbackHeadCommit();
        return snapshotRev;
      }
      return base.resolveRevisionId(revId);
    },

    async readFileStatusAtRevision(
      relPath: string,
      revId: string,
    ): Promise<FileReadResult> {
      if (isThisSnapshotRev(revId)) {
        const cleanRel = resolveLexicalRelPath(relPath);
        if (Object.prototype.hasOwnProperty.call(snapshot.files, cleanRel)) {
          const entry = snapshot.files[cleanRel]!;
          if (entry.binary || entry.omitted) {
            return { kind: "binary" };
          }
          if (entry.content === null) {
            return { kind: "missing" };
          }
          return { kind: "text", content: entry.content };
        }
        if (
          !base.isGitRepo &&
          snapshot.truncated &&
          snapshot.knownFiles &&
          snapshot.knownFiles.includes(cleanRel)
        ) {
          // Pre-existing non-git file omitted due to snapshot file cap: do not treat as newly added
          return { kind: "binary" };
        }
        const fallbackHead = await resolveFallbackHeadCommit();
        if (fallbackHead) {
          return base.readFileStatusAtRevision(cleanRel, fallbackHead);
        }
        return { kind: "missing" };
      }
      return base.readFileStatusAtRevision(relPath, revId);
    },

    async readFileAtRevision(
      relPath: string,
      revId: string,
    ): Promise<string | null> {
      const result = await wrapped.readFileStatusAtRevision(relPath, revId);
      return result.kind === "text" ? result.content : null;
    },

    async listChangedFiles(
      fromRev: string,
      toRev: string,
    ): Promise<TreeFileEntry[]> {
      const fromIsSnap = isThisSnapshotRev(fromRev);
      const toIsSnap = isThisSnapshotRev(toRev);

      if (!fromIsSnap && !toIsSnap) {
        return base.listChangedFiles(fromRev, toRev);
      }
      if (fromIsSnap && toIsSnap) {
        return [];
      }

      const otherRev = fromIsSnap ? toRev.trim() : fromRev.trim();
      const candidates = new Set<string>(Object.keys(snapshot.files));
      const baseChangedSet = new Set<string>();

      const knownNonGitFiles =
        !base.isGitRepo && snapshot.knownFiles
          ? new Set(snapshot.knownFiles)
          : null;

      if (base.isGitRepo) {
        const fallbackHead = await resolveFallbackHeadCommit();
        const baseChanged = await base.listChangedFiles(
          fallbackHead ?? EMPTY_REV,
          otherRev,
        );
        for (const entry of baseChanged) {
          candidates.add(entry.path);
          baseChangedSet.add(entry.path);
          if (entry.oldPath) {
            candidates.add(entry.oldPath);
            baseChangedSet.add(entry.oldPath);
          }
        }
      } else {
        if (otherRev !== WORKING_REV && otherRev !== EMPTY_REV) {
          throw new InvalidRevisionError(
            `Invalid revision for non-git workspace: ${otherRev}`,
          );
        }
        if (otherRev === WORKING_REV) {
          const wsFiles = await base.listWorkspaceFiles();
          for (const entry of wsFiles) {
            if (!snapshot.truncated) {
              candidates.add(entry.path);
            } else if (
              knownNonGitFiles &&
              !knownNonGitFiles.has(entry.path)
            ) {
              // Newly created file since the truncated snapshot: always report as added
              candidates.add(entry.path);
            }
          }
        }
      }

      const sortedCandidates = Array.from(candidates).sort((a, b) =>
        a.localeCompare(b),
      );
      const effectiveFrom = fromIsSnap ? snapshotRev : otherRev;
      const effectiveTo = toIsSnap ? snapshotRev : otherRev;
      const changed: TreeFileEntry[] = [];

      const safeRead = async (
        relPath: string,
        rev: string,
      ): Promise<FileReadResult> => {
        try {
          return await wrapped.readFileStatusAtRevision(relPath, rev);
        } catch (err) {
          if (err instanceof UnsafePathError) {
            return { kind: "missing" };
          }
          throw err;
        }
      };

      const checkWorkingOmittedOrBinary = async (
        relPath: string,
        expectedSha256: string | undefined,
      ): Promise<"missing" | "unchanged" | "modified"> => {
        let safe: { relPath: string; absPath: string };
        try {
          safe = await resolveSafePath(base.workspaceRoot, relPath);
        } catch {
          return "missing";
        }
        let st: Awaited<ReturnType<typeof fs.stat>>;
        try {
          st = await fs.stat(safe.absPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") {
            return "missing";
          }
          return "modified";
        }
        if (!st.isFile()) {
          return st.isDirectory() ? "missing" : "modified";
        }
        if (!expectedSha256) {
          // Cannot verify equality without a digest; surface conservatively instead of silently hiding
          return "modified";
        }
        const workingHash = await hashFileSha256(safe.absPath, st.size);
        if (!workingHash) {
          return "modified";
        }
        return workingHash === expectedSha256 ? "unchanged" : "modified";
      };

      for (const relPath of sortedCandidates) {
        const snapEntry = Object.prototype.hasOwnProperty.call(
          snapshot.files,
          relPath,
        )
          ? snapshot.files[relPath]!
          : undefined;

        // Handle size-omitted and captured binary files WITHOUT loading large working files into RAM
        if (snapEntry?.omitted || snapEntry?.binary) {
          if (otherRev === WORKING_REV) {
            const verdict = await checkWorkingOmittedOrBinary(
              relPath,
              snapEntry.sha256,
            );
            if (verdict === "missing") {
              changed.push({
                path: relPath,
                status: fromIsSnap ? "deleted" : "added",
              });
            } else if (verdict === "modified") {
              changed.push({ path: relPath, status: "modified" });
            }
            continue;
          }

          // Non-working endpoint (e.g. git commit/staged/EMPTY)
          let otherRes: FileReadResult;
          try {
            otherRes = await safeRead(relPath, otherRev);
          } catch {
            // Subprocess buffer overflow or git read failure: report conservatively rather than crashing summary
            changed.push({ path: relPath, status: "modified" });
            continue;
          }
          const otherAbsent =
            otherRes.kind === "missing" || otherRes.kind === "directory";
          if (otherAbsent) {
            changed.push({
              path: relPath,
              status: fromIsSnap ? "deleted" : "added",
            });
            continue;
          }
          if (snapEntry.sha256 && otherRes.kind === "text") {
            const otherHash = hashTextSha256(otherRes.content);
            if (otherHash === snapEntry.sha256) {
              continue;
            }
          }
          changed.push({ path: relPath, status: "modified" });
          continue;
        }

        const [oldRes, newRes] = await Promise.all([
          safeRead(relPath, effectiveFrom),
          safeRead(relPath, effectiveTo),
        ]);

        const oldAbsent =
          oldRes.kind === "missing" || oldRes.kind === "directory";
        const newAbsent =
          newRes.kind === "missing" || newRes.kind === "directory";

        if (oldAbsent && newAbsent) {
          continue;
        }

        if (oldAbsent && !newAbsent) {
          changed.push({ path: relPath, status: "added" });
          continue;
        }

        if (!oldAbsent && newAbsent) {
          changed.push({ path: relPath, status: "deleted" });
          continue;
        }

        if (oldRes.kind === "binary" && newRes.kind === "binary") {
          const wasSnapshotted = Object.prototype.hasOwnProperty.call(
            snapshot.files,
            relPath,
          );
          if (base.isGitRepo && !wasSnapshotted && baseChangedSet.has(relPath)) {
            changed.push({ path: relPath, status: "modified" });
          }
          continue;
        }

        if (oldRes.kind === "binary" || newRes.kind === "binary") {
          changed.push({ path: relPath, status: "modified" });
          continue;
        }

        if (oldRes.kind === "text" && newRes.kind === "text") {
          if (oldRes.content === newRes.content) {
            continue;
          }
          changed.push({ path: relPath, status: "modified" });
        }
      }

      return changed;
    },
  };

  return wrapped;
}
