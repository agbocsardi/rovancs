import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  CommentItem,
  PausedSessionDraft,
  SessionMode,
} from "../shared/types.js";
import { getDefaultDataDir } from "./archive.js";
import { resolveLexicalRelPath } from "./history.js";

export const MAX_DRAFT_JSON_BYTES = 4 * 1024 * 1024; // 4 MiB cap on paused draft files

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 2_000;
const STALE_LOCK_MS = 10_000;

export class DraftTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftTooLargeError";
  }
}

export class InvalidDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDraftError";
  }
}

export class DraftConflictError extends Error {
  readonly currentDraftId?: string;
  constructor(message: string, currentDraftId?: string) {
    super(message);
    this.name = "DraftConflictError";
    this.currentDraftId = currentDraftId;
  }
}

export class DraftBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftBusyError";
  }
}

const PausedCommentAnchorSchema = z.object({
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

const PausedCommentItemSchema = z.object({
  id: z.string().min(1),
  filePath: z.string().min(1),
  body: z.string(),
  anchor: PausedCommentAnchorSchema,
  createdAt: z.string(),
});

const PausedSessionDraftSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(128),
  pausedAt: z.string().min(1),
  workspaceRoot: z.string().min(1),
  mode: z.enum(["edit", "review"]),
  selectedFile: z.string().min(1).nullable(),
  targetFiles: z.array(z.string().min(1)),
  editedFiles: z.array(z.string().min(1)).optional(),
  fromRev: z.string().min(1).max(128),
  toRev: z.string().min(1).max(128),
  fromSession: z.string().min(1).max(128).optional(),
  commentReplies: z.record(z.string(), z.string()).optional(),
  comments: z.array(PausedCommentItemSchema),
  generalNote: z.string().optional(),
  verifiedPriorIds: z.array(z.string().min(1)),
});

export interface SavePausedDraftInput {
  workspaceRoot: string;
  mode: SessionMode;
  selectedFile: string | null;
  targetFiles: string[];
  editedFiles?: string[];
  fromRev: string;
  toRev: string;
  fromSession?: string;
  commentReplies?: Record<string, string>;
  comments: CommentItem[];
  generalNote?: string;
  verifiedPriorIds: string[];
  env?: NodeJS.ProcessEnv;
}

export interface PreparedPausedDraft {
  draft: PausedSessionDraft;
  payload: string;
  destPath: string;
  dir: string;
  workspaceHash: string;
  env: NodeJS.ProcessEnv;
}

export interface WritePausedDraftOptions {
  /** Expected on-disk draft ID (or null if caller expects no draft). Ignored when forceReplace is true. */
  expectedDraftId?: string | null;
  /** Skip CAS check when user explicitly confirmed replacing an existing draft. */
  forceReplace?: boolean;
}

export type LoadPausedDraftResult =
  | { status: "ok"; draft: PausedSessionDraft }
  | { status: "missing" }
  | { status: "invalid"; reason: string };

export function resolveDraftsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envDir = env.ROVANCS_DRAFTS_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(getDefaultDataDir(env), "drafts");
}

function workspaceDraftHash(workspaceRoot: string): string {
  return crypto
    .createHash("sha256")
    .update(workspaceRoot, "utf8")
    .digest("hex")
    .slice(0, 24);
}

export function resolveDraftFilePath(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(
    resolveDraftsDir(env),
    `${workspaceDraftHash(workspaceRoot)}.json`,
  );
}

async function ensureDraftsDirSafe(dir: string, createIfMissing: boolean): Promise<boolean> {
  try {
    const dirStat = await fs.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new InvalidDraftError(`Drafts directory is not a regular directory: ${dir}`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (!createIfMissing) return false;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return true;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists (different user); ESRCH means it is dead.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const OWNER_MARKER_RE = /^(\d+)\.[0-9a-f-]+\.owner$/i;

function parseMarkerPid(fileName: string): number | null {
  const match = OWNER_MARKER_RE.exec(fileName);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Race-free dead-lock reclamation for a directory lock (`lockDir`) containing
 * unique per-owner marker files (`<pid>.<uuid>.owner`).
 *
 * - Live owners' markers are NEVER unlinked (`isPidAlive(pid) === true`).
 * - Dead owners' markers are unlinked strictly by their unique `<deadPid>.<uuid>.owner`
 *   filename, so concurrent reclaimers can NEVER unlink a successor's live marker.
 * - `fs.rmdir(lockDir)` is kernel-atomic: it ONLY removes `lockDir` when empty, so a
 *   concurrent reclaimer can NEVER remove a successor's live lock directory once its
 *   marker exists inside.
 * - No secondary `.reclaim` lockfile is needed, eliminating `.reclaim` deadlocks and races.
 */
async function tryReclaimDeadDirLock(lockDir: string): Promise<boolean> {
  let dirStat;
  try {
    dirStat = await fs.lstat(lockDir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return false;
  }

  let entries: string[];
  try {
    entries = await fs.readdir(lockDir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }

  if (entries.length === 0) {
    // Empty lock directory (owner crashed before writing marker or after unlinking marker).
    // Only remove after STALE_LOCK_MS so a freshly mkdir'd lock is never raced prematurely.
    if (Date.now() - dirStat.mtimeMs <= STALE_LOCK_MS) {
      return false;
    }
    try {
      await fs.rmdir(lockDir);
      return true;
    } catch {
      // ENOTEMPTY (new live owner wrote its marker) or ENOENT (already removed)
      return false;
    }
  }

  let removedAny = false;
  for (const entry of entries) {
    const entryPath = path.join(lockDir, entry);
    const ownerPid = parseMarkerPid(entry);
    if (ownerPid !== null) {
      if (isPidAlive(ownerPid)) {
        // Lock is held by a live process — NEVER touch it
        return false;
      }
      // Owner PID is dead — unlink strictly this dead owner's unique marker filename
      await fs.unlink(entryPath).catch(() => {});
      removedAny = true;
    } else {
      // Unexpected/malformed entry: clean up only if aged past STALE_LOCK_MS
      try {
        const est = await fs.lstat(entryPath);
        if (!est.isSymbolicLink() && est.isFile() && Date.now() - est.mtimeMs > STALE_LOCK_MS) {
          await fs.unlink(entryPath).catch(() => {});
          removedAny = true;
        } else {
          return false;
        }
      } catch {
        // Already removed
      }
    }
  }

  if (!removedAny) {
    return false;
  }

  try {
    await fs.rmdir(lockDir);
    return true;
  } catch {
    // ENOTEMPTY if a live successor already placed its marker inside
    return false;
  }
}

async function withDraftLock<T>(
  dir: string,
  hash: string,
  fn: (assertLockHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const lockDir = path.join(dir, `.${hash}.lock`);
  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const markerName = `${process.pid}.${crypto.randomUUID()}.owner`;
  const markerPath = path.join(lockDir, markerName);

  let acquiredDirIno: number | null = null;
  while (true) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      const reclaimed = await tryReclaimDeadDirLock(lockDir);
      if (reclaimed) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new DraftBusyError(
          "Another rovancs session is currently updating the paused draft for this workspace. Please try again.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      continue;
    }

    // Directory created by us — immediately stamp our unique owner marker and verify sole ownership
    let handle: fs.FileHandle | undefined;
    try {
      const dirStatBefore = await fs.lstat(lockDir);
      if (dirStatBefore.isSymbolicLink() || !dirStatBefore.isDirectory()) {
        throw new DraftBusyError("Lock path changed unexpectedly.");
      }
      handle = await fs.open(
        markerPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollowFlag,
        0o600,
      );
      await handle.writeFile(`${markerName}\n`, "utf8");
      await handle.close();
      handle = undefined;

      const dirStatAfter = await fs.lstat(lockDir);
      const entries = await fs.readdir(lockDir);
      if (
        !dirStatAfter.isSymbolicLink() &&
        dirStatAfter.isDirectory() &&
        dirStatAfter.ino === dirStatBefore.ino &&
        entries.length === 1 &&
        entries[0] === markerName
      ) {
        acquiredDirIno = dirStatAfter.ino;
        break;
      }
      // Lost a rare stall race before stamping our marker — clean up strictly our own marker and retry
      await fs.unlink(markerPath).catch(() => {});
      await fs.rmdir(lockDir).catch(() => {});
    } catch {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.unlink(markerPath).catch(() => {});
      await fs.rmdir(lockDir).catch(() => {});
    }

    if (Date.now() >= deadline) {
      throw new DraftBusyError(
        "Another rovancs session is currently updating the paused draft for this workspace. Please try again.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }

  let releasing = false;

  const assertLockHeld = async (): Promise<void> => {
    if (releasing || acquiredDirIno === null) {
      throw new DraftBusyError(
        "Paused draft lock is no longer held for this workspace. Please try again.",
      );
    }
    try {
      const dirStat = await fs.lstat(lockDir);
      if (
        dirStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        dirStat.ino !== acquiredDirIno
      ) {
        throw new DraftBusyError(
          "Paused draft lock was lost while this operation was in progress. Please try again.",
        );
      }
      const markerStat = await fs.lstat(markerPath);
      if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
        throw new DraftBusyError(
          "Paused draft lock marker was lost while this operation was in progress. Please try again.",
        );
      }
    } catch (err) {
      if (err instanceof DraftBusyError) throw err;
      throw new DraftBusyError(
        "Paused draft lock was lost while this operation was in progress. Please try again.",
      );
    }
  };

  try {
    return await fn(assertLockHeld);
  } finally {
    releasing = true;
    // Unlink strictly our unique marker filename, then rmdir (fails harmlessly with ENOTEMPTY if non-empty)
    await fs.unlink(markerPath).catch(() => {});
    await fs.rmdir(lockDir).catch(() => {});
  }
}

export async function withWorkspaceDraftLock<T>(
  workspaceRoot: string,
  fn: (assertLockHeld: () => Promise<void>) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const workspaceReal = await fs
    .realpath(workspaceRoot)
    .catch(() => path.resolve(workspaceRoot));
  const dir = resolveDraftsDir(env);
  await ensureDraftsDirSafe(dir, true);
  const hash = workspaceDraftHash(workspaceReal);
  return withDraftLock(dir, hash, fn);
}

async function readDraftFileBounded(
  filePath: string,
  maxBytes: number,
): Promise<
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
> {
  let handle: fs.FileHandle | undefined;
  try {
    const nonBlockFlag =
      typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
    const noFollowFlag =
      typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

    if (noFollowFlag === 0) {
      const lst = await fs.lstat(filePath);
      if (lst.isSymbolicLink()) {
        return { kind: "invalid", reason: "Draft path is a symlink" };
      }
    }

    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | nonBlockFlag | noFollowFlag,
    );
    const st = await handle.stat();
    if (!st.isFile()) {
      return { kind: "invalid", reason: "Draft path is not a regular file" };
    }
    if (st.size > maxBytes) {
      return {
        kind: "invalid",
        reason: `Draft file exceeds ${maxBytes} byte limit`,
      };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, st.size || 4096));
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return {
          kind: "invalid",
          reason: `Draft file exceeds ${maxBytes} byte limit`,
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { kind: "ok", content: Buffer.concat(chunks, total).toString("utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    if (code === "ELOOP") {
      return { kind: "invalid", reason: "Draft path is a symlink" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "invalid", reason: msg };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function sanitizeCommentReplies(
  replies: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!replies) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(replies)) {
    const key = k.trim();
    const val = v.trim();
    if (key && val) {
      cleaned[key] = val;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function sanitizeDraftRelPaths(draft: PausedSessionDraft): PausedSessionDraft | null {
  try {
    const selectedFile = draft.selectedFile
      ? resolveLexicalRelPath(draft.selectedFile)
      : null;
    const targetFiles = Array.from(
      new Set(draft.targetFiles.map((p) => resolveLexicalRelPath(p))),
    );
    const editedFiles =
      draft.editedFiles && draft.editedFiles.length > 0
        ? Array.from(new Set(draft.editedFiles.map((p) => resolveLexicalRelPath(p))))
        : undefined;
    const comments: CommentItem[] = draft.comments.map((c) => ({
      ...c,
      filePath: resolveLexicalRelPath(c.filePath),
    }));
    const verifiedPriorIds = Array.from(
      new Set(draft.verifiedPriorIds.map((id) => id.trim()).filter(Boolean)),
    );
    const commentReplies = sanitizeCommentReplies(draft.commentReplies);
    const generalNote = draft.generalNote?.trim() ? draft.generalNote.trim() : undefined;
    const fromSession = draft.fromSession?.trim() ? draft.fromSession.trim() : undefined;

    return {
      schemaVersion: 1,
      id: draft.id,
      pausedAt: draft.pausedAt,
      workspaceRoot: draft.workspaceRoot,
      mode: draft.mode,
      selectedFile,
      targetFiles,
      ...(editedFiles ? { editedFiles } : {}),
      fromRev: draft.fromRev.trim(),
      toRev: draft.toRev.trim(),
      ...(fromSession ? { fromSession } : {}),
      ...(commentReplies ? { commentReplies } : {}),
      comments,
      ...(generalNote ? { generalNote } : {}),
      verifiedPriorIds,
    };
  } catch {
    return null;
  }
}

/**
 * Validates paths, schema, and the 4 MiB byte cap before any disk writes occur.
 */
export async function preparePausedDraft(
  input: SavePausedDraftInput,
): Promise<PreparedPausedDraft> {
  const env = input.env ?? process.env;
  const workspaceReal = await fs
    .realpath(input.workspaceRoot)
    .catch(() => path.resolve(input.workspaceRoot));

  const candidate: PausedSessionDraft = {
    schemaVersion: 1,
    id: crypto.randomBytes(6).toString("hex"),
    pausedAt: new Date().toISOString(),
    workspaceRoot: workspaceReal,
    mode: input.mode,
    selectedFile: input.selectedFile,
    targetFiles: input.targetFiles,
    ...(input.editedFiles && input.editedFiles.length > 0
      ? { editedFiles: input.editedFiles }
      : {}),
    fromRev: input.fromRev,
    toRev: input.toRev,
    fromSession: input.fromSession,
    commentReplies: input.commentReplies,
    comments: input.comments,
    generalNote: input.generalNote,
    verifiedPriorIds: input.verifiedPriorIds,
  };

  const sanitized = sanitizeDraftRelPaths(candidate);
  if (!sanitized) {
    throw new InvalidDraftError(
      "Paused draft contained invalid workspace-relative paths",
    );
  }

  const schemaCheck = PausedSessionDraftSchema.safeParse(sanitized);
  if (!schemaCheck.success) {
    throw new InvalidDraftError(
      `Paused draft failed validation: ${schemaCheck.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }

  const payload = JSON.stringify(schemaCheck.data, null, 2);
  const byteLen = Buffer.byteLength(payload, "utf8");
  if (byteLen > MAX_DRAFT_JSON_BYTES) {
    throw new DraftTooLargeError(
      `Paused draft (${byteLen} bytes) exceeds maximum size of ${MAX_DRAFT_JSON_BYTES} bytes`,
    );
  }

  const dir = resolveDraftsDir(env);
  const hash = workspaceDraftHash(workspaceReal);
  const destPath = path.join(dir, `${hash}.json`);
  return { draft: schemaCheck.data, payload, destPath, dir, workspaceHash: hash, env };
}

/**
 * Must be called while holding `withWorkspaceDraftLock` for `prepared.draft.workspaceRoot`.
 */
export async function verifyDraftCasUnlocked(
  workspaceRoot: string,
  options: WritePausedDraftOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (options.forceReplace || options.expectedDraftId === undefined) {
    return;
  }
  const current = await loadPausedDraftStatus(workspaceRoot, env);
  if (current.status === "ok") {
    if (options.expectedDraftId === null || current.draft.id !== options.expectedDraftId) {
      throw new DraftConflictError(
        "A newer paused draft already exists for this workspace. Confirm replacement to overwrite it.",
        current.draft.id,
      );
    }
  }
}

/**
 * Must be called while holding `withWorkspaceDraftLock` for `prepared.draft.workspaceRoot`.
 */
export async function commitPreparedPausedDraftUnlocked(
  prepared: PreparedPausedDraft,
  verifyBeforeCommit?: () => Promise<void>,
): Promise<PausedSessionDraft> {
  const { dir, destPath, payload, draft } = prepared;
  await ensureDraftsDirSafe(dir, true);

  // Refuse to overwrite a symlink at the destination path
  try {
    const destStat = await fs.lstat(destPath);
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      throw new InvalidDraftError(`Refusing to overwrite non-regular draft file: ${destPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(destPath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollowFlag,
      0o600,
    );
    await handle.writeFile(payload, "utf8");
    await handle.close();
    handle = undefined;
    if (verifyBeforeCommit) {
      await verifyBeforeCommit();
    }
    await fs.rename(tmpPath, destPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  return draft;
}

export async function writePreparedPausedDraft(
  prepared: PreparedPausedDraft,
  options: WritePausedDraftOptions = {},
): Promise<PausedSessionDraft> {
  const { dir, draft, workspaceHash, env } = prepared;
  await ensureDraftsDirSafe(dir, true);

  return withDraftLock(dir, workspaceHash, async (assertLockHeld) => {
    await verifyDraftCasUnlocked(draft.workspaceRoot, options, env);
    return commitPreparedPausedDraftUnlocked(prepared, async () => {
      await assertLockHeld();
      await verifyDraftCasUnlocked(draft.workspaceRoot, options, env);
    });
  });
}

export async function savePausedDraft(
  input: SavePausedDraftInput,
  options: WritePausedDraftOptions = {},
): Promise<PausedSessionDraft> {
  const prepared = await preparePausedDraft(input);
  return writePreparedPausedDraft(prepared, options);
}

export async function loadPausedDraftStatus(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadPausedDraftResult> {
  const workspaceReal = await fs
    .realpath(workspaceRoot)
    .catch(() => path.resolve(workspaceRoot));
  const dir = resolveDraftsDir(env);
  try {
    const dirStat = await fs.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { status: "invalid", reason: "Drafts directory is not a regular directory" };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "invalid", reason: msg };
  }

  const filePath = resolveDraftFilePath(workspaceReal, env);
  const read = await readDraftFileBounded(filePath, MAX_DRAFT_JSON_BYTES);
  if (read.kind === "missing") return { status: "missing" };
  if (read.kind === "invalid") return { status: "invalid", reason: read.reason };

  let json: unknown;
  try {
    json = JSON.parse(read.content);
  } catch {
    return { status: "invalid", reason: "Draft file is not valid JSON" };
  }

  const parsed = PausedSessionDraftSchema.safeParse(json);
  if (!parsed.success) {
    return { status: "invalid", reason: "Draft file schema is invalid" };
  }
  if (parsed.data.workspaceRoot !== workspaceReal) {
    return { status: "invalid", reason: "Draft workspace mismatch" };
  }

  const sanitized = sanitizeDraftRelPaths(parsed.data);
  if (!sanitized) {
    return { status: "invalid", reason: "Draft contains invalid file paths" };
  }
  return { status: "ok", draft: sanitized };
}

export async function loadPausedDraft(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PausedSessionDraft | null> {
  const result = await loadPausedDraftStatus(workspaceRoot, env);
  return result.status === "ok" ? result.draft : null;
}

export async function deletePausedDraft(
  workspaceRoot: string,
  expectedDraftId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!expectedDraftId.trim()) {
    return false;
  }
  const workspaceReal = await fs
    .realpath(workspaceRoot)
    .catch(() => path.resolve(workspaceRoot));
  const dir = resolveDraftsDir(env);
  try {
    const dirStat = await fs.lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }

  const hash = workspaceDraftHash(workspaceReal);
  const filePath = path.join(dir, `${hash}.json`);

  return withDraftLock(dir, hash, async () => {
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return false;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }

    const current = await loadPausedDraftStatus(workspaceReal, env);
    if (current.status !== "ok" || current.draft.id !== expectedDraftId) {
      return false;
    }

    try {
      await fs.unlink(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  });
}
