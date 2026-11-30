import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  FileChangeStatus,
  RevisionRef,
  TreeFileEntry,
} from "../shared/types.js";

const execFileAsync = promisify(execFile);

export const WORKING_REV = "working";
export const STAGED_REV = "staged";
export const EMPTY_REV = "EMPTY";
export const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".rovancs",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".svgz",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".zst",
  ".lz4",
  ".br",
  ".dmg",
  ".iso",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".wav",
  ".ogg",
  ".flac",
  ".webm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".dat",
  ".wasm",
  ".pyc",
  ".pyo",
  ".class",
  ".o",
  ".a",
  ".sqlite",
  ".db",
  ".pkl",
  ".pickle",
  ".pt",
  ".pth",
  ".onnx",
  ".safetensors",
  ".parquet",
  ".feather",
  ".arrow",
  ".npy",
  ".npz",
  ".h5",
  ".hdf5",
  ".xlsx",
  ".xls",
  ".docx",
  ".doc",
  ".pptx",
  ".ppt",
  ".odt",
  ".ods",
  ".odp",
  ".DS_Store",
]);

export type FileReadResult =
  | { kind: "text"; content: string }
  | { kind: "missing" }
  | { kind: "binary" }
  | { kind: "directory" };

export interface HistoryProvider {
  readonly isGitRepo: boolean;
  readonly workspaceRoot: string;
  listRevisions(limit?: number): Promise<RevisionRef[]>;
  listWorkspaceFiles(): Promise<TreeFileEntry[]>;
  listChangedFiles(fromRev: string, toRev: string): Promise<TreeFileEntry[]>;
  readFileAtRevision(relPath: string, revId: string): Promise<string | null>;
  readFileStatusAtRevision(relPath: string, revId: string): Promise<FileReadResult>;
  hasCommits(): Promise<boolean>;
  hasStagedChanges(): Promise<boolean>;
  hasWorkingChanges(): Promise<boolean>;
  resolveRevisionId(revId: string): Promise<string | null>;
}

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

export class InvalidRevisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRevisionError";
  }
}

export function normalizeRelPath(inputPath: string): string {
  const forward = inputPath.replace(/\\/g, "/");
  // Strip leading ./ segments and trailing slashes while preserving plain names
  let cleaned = path.posix.normalize(forward).replace(/^(\.\/)+/, "");
  if (cleaned.length > 1) {
    cleaned = cleaned.replace(/\/+$/, "");
  }
  if (cleaned === "." || cleaned === "/") return "";
  return cleaned;
}

function hasForbiddenGitSegment(relPath: string): boolean {
  return relPath
    .split("/")
    .some((seg) => seg.toLowerCase() === ".git");
}

async function assertPathWithinRoot(
  rootReal: string,
  targetAbs: string,
  relPath: string,
  errorLabel: string,
): Promise<void> {
  if (targetAbs === rootReal || targetAbs.startsWith(rootReal + path.sep)) {
    return;
  }
  throw new UnsafePathError(`${errorLabel}: ${relPath}`);
}

/**
 * Resolves a path component-by-component left-to-right (matching POSIX kernel
 * symlink resolution) so symlinks, dangling symlinks, relative `..` inside link
 * targets, and `ELOOP` cycles are all accurately resolved before containment checks.
 */
async function canonicalizeAllowingMissing(
  targetAbs: string,
  relLabel: string,
): Promise<{ canonicalAbs: string; exists: boolean }> {
  const parsed = path.parse(path.resolve(targetAbs));
  const queue = path
    .resolve(targetAbs)
    .slice(parsed.root.length)
    .split(path.sep)
    .filter(Boolean);

  let current = parsed.root;
  let symlinkHops = 0;
  let missingTail = false;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      // POSIX cannot traverse `..` through a missing component; allowing it here
      // would skip lstat on later segments (symlink escape via `nope/../link`).
      if (missingTail) {
        throw new UnsafePathError(`Path traverses a missing directory: ${relLabel}`);
      }
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    if (missingTail) {
      current = next;
      continue;
    }

    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingTail = true;
        current = next;
        continue;
      }
      if (code === "ELOOP") {
        throw new UnsafePathError(`Too many levels of symbolic links: ${relLabel}`);
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      symlinkHops++;
      if (symlinkHops > 40) {
        throw new UnsafePathError(`Too many levels of symbolic links: ${relLabel}`);
      }
      const linkTarget = await fs.readlink(next);
      if (path.isAbsolute(linkTarget)) {
        const linkParsed = path.parse(linkTarget);
        current = linkParsed.root;
        missingTail = false;
        const linkSegs = linkTarget
          .slice(linkParsed.root.length)
          .split(path.sep)
          .filter(Boolean);
        queue.unshift(...linkSegs);
      } else {
        const linkSegs = linkTarget.split(path.sep).filter(Boolean);
        queue.unshift(...linkSegs);
      }
    } else {
      current = next;
    }
  }

  return { canonicalAbs: current, exists: !missingTail };
}

/**
 * Validates that `relPath` is lexically safe inside a workspace without following
 * working-tree symlinks (for reading historical git revisions when the working
 * tree may have replaced a path with a symlink).
 */
export function resolveLexicalRelPath(relPath: string): string {
  if (!relPath || relPath.includes("\0")) {
    throw new UnsafePathError(`Invalid path: ${relPath}`);
  }

  const forward = relPath.replace(/\\/g, "/");
  if (path.posix.isAbsolute(forward) || path.win32.isAbsolute(relPath)) {
    throw new UnsafePathError(`Absolute paths are not allowed: ${relPath}`);
  }

  const stripped = forward.replace(/\/+$/, "");
  if (!stripped) {
    throw new UnsafePathError(`Invalid path: ${relPath}`);
  }

  const normalized = path.posix.normalize(stripped).replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new UnsafePathError(`Path traversal is not allowed: ${relPath}`);
  }

  const cleanRel = normalized.replace(/^\/+/, "");
  if (!cleanRel || cleanRel === "." || hasForbiddenGitSegment(cleanRel)) {
    throw new UnsafePathError(`Forbidden path: ${relPath}`);
  }

  return cleanRel;
}

/**
 * Validates that `relPath` stays strictly inside `workspaceRoot`.
 * Rejects empty paths, absolute paths, `..` traversal, `.git` segments, NUL bytes,
 * and symlink escapes (including dangling symlinks and relative `..` inside symlink targets).
 * Returns both the canonical workspace-relative POSIX path and the resolved absolute path.
 */
export async function resolveSafePath(
  workspaceRoot: string,
  relPath: string,
  options: { allowMissing?: boolean } = {},
): Promise<{ relPath: string; absPath: string }> {
  const { allowMissing = true } = options;
  const cleanRel = resolveLexicalRelPath(relPath);

  const rootReal = await fs.realpath(workspaceRoot);
  const candidateAbs = path.resolve(rootReal, ...cleanRel.split("/"));

  // Lexical containment check
  await assertPathWithinRoot(
    rootReal,
    candidateAbs,
    relPath,
    "Path escapes workspace root",
  );

  // Full POSIX component-by-component symlink canonicalization check
  const { canonicalAbs, exists } = await canonicalizeAllowingMissing(
    candidateAbs,
    relPath,
  );
  await assertPathWithinRoot(
    rootReal,
    canonicalAbs,
    relPath,
    "Symlink target escapes workspace root",
  );

  const canonicalRel = normalizeRelPath(path.relative(rootReal, canonicalAbs));
  if (
    !canonicalRel ||
    canonicalRel === "." ||
    canonicalRel === ".." ||
    canonicalRel.startsWith("../") ||
    hasForbiddenGitSegment(canonicalRel)
  ) {
    throw new UnsafePathError(`Forbidden resolved path: ${relPath}`);
  }

  if (!exists && !allowMissing) {
    const enoent = new Error(
      `ENOENT: no such file or directory, open '${candidateAbs}'`,
    ) as NodeJS.ErrnoException;
    enoent.code = "ENOENT";
    throw enoent;
  }

  return { relPath: canonicalRel, absPath: canonicalAbs };
}

function isLikelyBinaryPath(filePath: string): boolean {
  const base = path.posix.basename(filePath);
  if (base === ".DS_Store") return true;
  const ext = path.posix.extname(base).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

const strictUtf8Decoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export function decodeUtf8TextOrNull(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  try {
    return strictUtf8Decoder.decode(buf);
  } catch {
    return null;
  }
}

async function readWorkingFileStatus(absPath: string): Promise<FileReadResult> {
  try {
    const stat = await fs.stat(absPath);
    if (stat.isDirectory()) {
      return { kind: "directory" };
    }
    const buf = await fs.readFile(absPath);
    const decoded = decodeUtf8TextOrNull(buf);
    if (decoded === null) {
      return { kind: "binary" };
    }
    return { kind: "text", content: decoded };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    if (code === "EISDIR") {
      return { kind: "directory" };
    }
    throw err;
  }
}

async function isEditableWorkspaceFile(
  rootReal: string,
  relPath: string,
  options: { allowMissing?: boolean } = {},
): Promise<boolean> {
  if (!relPath || isLikelyBinaryPath(relPath) || hasForbiddenGitSegment(relPath)) {
    return false;
  }
  const candidateAbs = path.resolve(rootReal, ...relPath.split("/"));
  let lstat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstat = await fs.lstat(candidateAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && options.allowMissing) {
      return true;
    }
    return false;
  }

  if (lstat.isDirectory()) {
    return false;
  }

  // Symlinks are not offered as editable entries: the server canonicalizes them
  // to their target, so listing both would give the client two buffers for one file.
  return lstat.isFile();
}

async function runGit(
  cwd: string,
  args: string[],
  options: { maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    // Pin configs that would change output format/paths under us.
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-c", "diff.relative=false", "-c", "status.showUntrackedFiles=all", ...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const execErr = err as Error & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    if (typeof execErr.code === "number") {
      return {
        stdout: execErr.stdout ?? "",
        stderr: execErr.stderr ?? "",
        exitCode: execErr.code,
      };
    }
    throw err;
  }
}

async function runGitBuffer(
  cwd: string,
  args: string[],
): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      stdout,
      stderr: stderr.toString("utf8"),
      exitCode: 0,
    };
  } catch (err) {
    const execErr = err as Error & {
      code?: number | string;
      stdout?: Buffer;
      stderr?: Buffer | string;
    };
    if (typeof execErr.code === "number") {
      return {
        stdout: execErr.stdout ?? Buffer.alloc(0),
        stderr:
          typeof execErr.stderr === "string"
            ? execErr.stderr
            : (execErr.stderr?.toString("utf8") ?? ""),
        exitCode: execErr.code,
      };
    }
    throw err;
  }
}

function validateRevisionToken(revId: string): string {
  const trimmed = revId.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    /[\s\0]/.test(trimmed) ||
    trimmed.includes("..")
  ) {
    throw new InvalidRevisionError(`Invalid revision identifier: ${revId}`);
  }
  return trimmed;
}

function mapPorcelainStatus(xy: string): FileChangeStatus {
  if (xy === "??") return "untracked";
  // Prefer index/worktree signal
  if (xy.includes("R")) return "renamed";
  if (xy.includes("A")) return "added";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("M") || xy.includes("T") || xy.includes("U") || xy.includes("C")) {
    return "modified";
  }
  return "unchanged";
}

function mapDiffStatusChar(code: string): FileChangeStatus {
  const ch = code.charAt(0).toUpperCase();
  switch (ch) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "M":
    case "T":
    case "C":
    case "U":
      return "modified";
    default:
      return "modified";
  }
}

function parseNullSeparatedNameStatus(raw: string): TreeFileEntry[] {
  const tokens = raw.split("\0").filter((t) => t.length > 0);
  const entries: TreeFileEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i++]!;
    const ch = statusToken.charAt(0).toUpperCase();
    if (ch === "R" || ch === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (newPath) {
        const normNew = normalizeRelPath(newPath);
        const normOld = oldPath ? normalizeRelPath(oldPath) : undefined;
        entries.push({
          path: normNew,
          ...(normOld && normOld !== normNew ? { oldPath: normOld } : {}),
          status: ch === "R" ? "renamed" : "added",
        });
      } else if (oldPath) {
        entries.push({
          path: normalizeRelPath(oldPath),
          status: mapDiffStatusChar(statusToken),
        });
      }
    } else {
      const filePath = tokens[i++];
      if (filePath) {
        entries.push({
          path: normalizeRelPath(filePath),
          status: mapDiffStatusChar(statusToken),
        });
      }
    }
  }
  return entries;
}

function mergeFileEntries(
  base: TreeFileEntry[],
  extra: TreeFileEntry[],
): TreeFileEntry[] {
  const map = new Map<string, TreeFileEntry>();
  for (const entry of base) {
    map.set(entry.path, entry);
  }
  for (const entry of extra) {
    const existing = map.get(entry.path);
    if (!existing) {
      map.set(entry.path, entry);
    } else if (existing.status === "unchanged") {
      map.set(entry.path, entry);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path));
}

export class GitHistoryProvider implements HistoryProvider {
  readonly isGitRepo = true;
  readonly workspaceRoot: string;
  private readonly gitPrefix: string;

  constructor(workspaceRoot: string, gitPrefix = "") {
    this.workspaceRoot = workspaceRoot;
    this.gitPrefix = gitPrefix;
  }

  private toRepoRelPath(relPath: string): string {
    const clean = normalizeRelPath(relPath);
    if (!this.gitPrefix) return clean;
    return `${this.gitPrefix}${clean}`;
  }

  private fromRepoRelPath(repoPath: string): string | null {
    const norm = normalizeRelPath(repoPath);
    if (!this.gitPrefix) return norm;
    if (!norm.startsWith(this.gitPrefix)) return null;
    return norm.slice(this.gitPrefix.length);
  }

  private filterAndStripPrefix(entries: TreeFileEntry[]): TreeFileEntry[] {
    const out: TreeFileEntry[] = [];
    for (const entry of entries) {
      const localPath = this.fromRepoRelPath(entry.path);
      if (!localPath) continue;
      if (isLikelyBinaryPath(localPath) || hasForbiddenGitSegment(localPath)) continue;
      let oldPath: string | undefined;
      if (entry.oldPath) {
        const strippedOld = this.fromRepoRelPath(entry.oldPath);
        if (strippedOld && !hasForbiddenGitSegment(strippedOld)) {
          oldPath = strippedOld;
        }
      }
      out.push({
        ...entry,
        path: localPath,
        ...(oldPath ? { oldPath } : { oldPath: undefined }),
      });
    }
    return out;
  }

  private async ensureCommitRevisionExists(
    revToken: string,
    hasHead: boolean,
  ): Promise<string> {
    if (
      revToken === WORKING_REV ||
      revToken === STAGED_REV ||
      revToken === EMPTY_REV
    ) {
      return revToken;
    }
    if (!hasHead && revToken === "HEAD") {
      return EMPTY_TREE_HASH;
    }
    const res = await runGit(this.workspaceRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${revToken}^{commit}`,
    ]);
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new InvalidRevisionError(`Unknown revision: ${revToken}`);
    }
    return res.stdout.trim();
  }

  async hasCommits(): Promise<boolean> {
    const res = await runGit(this.workspaceRoot, [
      "rev-parse",
      "--verify",
      "HEAD",
    ]);
    return res.exitCode === 0;
  }

  async hasStagedChanges(): Promise<boolean> {
    const hasHead = await this.hasCommits();
    if (hasHead) {
      const res = await runGit(this.workspaceRoot, [
        "diff",
        "--cached",
        "--quiet",
        "--",
        ".",
      ]);
      // exitCode 1 means there are differences
      return res.exitCode === 1;
    }
    const res = await runGit(this.workspaceRoot, [
      "ls-files",
      "--cached",
      "--",
      ".",
    ]);
    return res.exitCode === 0 && res.stdout.trim().length > 0;
  }

  async hasWorkingChanges(): Promise<boolean> {
    const res = await runGit(this.workspaceRoot, [
      "status",
      "--porcelain",
      "-z",
      "--",
      ".",
    ]);
    return res.exitCode === 0 && res.stdout.length > 0;
  }

  async resolveRevisionId(revId: string): Promise<string | null> {
    if (revId === WORKING_REV || revId === STAGED_REV || revId === EMPTY_REV) {
      return revId;
    }
    const token = validateRevisionToken(revId);
    const res = await runGit(this.workspaceRoot, [
      "rev-parse",
      "--verify",
      `${token}^{commit}`,
    ]);
    if (res.exitCode !== 0) return null;
    return res.stdout.trim() || null;
  }

  async listRevisions(limit = 40): Promise<RevisionRef[]> {
    const revisions: RevisionRef[] = [
      {
        id: WORKING_REV,
        label: "Working tree",
        kind: "working",
      },
    ];

    if (await this.hasStagedChanges()) {
      revisions.push({
        id: STAGED_REV,
        label: "Staged changes",
        kind: "staged",
      });
    }

    const hasHead = await this.hasCommits();
    if (hasHead) {
      // Use ASCII record/unit separators so subjects with tabs/pipes parse cleanly
      const format = "%H%x1f%h%x1f%s%x1f%aI%x1f%P%x1e";
      const res = await runGit(this.workspaceRoot, [
        "log",
        `-n`,
        String(limit),
        `--format=${format}`,
      ]);

      if (res.exitCode === 0) {
        const records = res.stdout.split("\x1e");
        for (const record of records) {
          const trimmed = record.replace(/^\n+/, "");
          if (!trimmed) continue;
          const [id, shortHash, subject, timestamp, parentsStr] = trimmed.split("\x1f");
          if (!id || !shortHash) continue;
          const firstParent = parentsStr?.trim().split(/\s+/)[0] || null;
          revisions.push({
            id,
            shortHash,
            label: `${shortHash} ${subject ?? ""}`.trim(),
            summary: subject ?? "",
            timestamp: timestamp ?? "",
            kind: "commit",
            parentId: firstParent,
          });
        }
      }
    }

    revisions.push({
      id: EMPTY_REV,
      label: "Empty tree (initial)",
      kind: "empty",
    });

    return revisions;
  }

  private async getPorcelainStatusMap(): Promise<Map<string, FileChangeStatus>> {
    const statusMap = new Map<string, FileChangeStatus>();
    const res = await runGit(this.workspaceRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
    ]);
    if (res.exitCode !== 0) return statusMap;

    const parts = res.stdout.split("\0");
    let i = 0;
    while (i < parts.length) {
      const item = parts[i++];
      if (!item || item.length < 4) continue;
      const xy = item.slice(0, 2);
      const rawPath = item.slice(3);
      const status = mapPorcelainStatus(xy);
      // In porcelain v1 -z, renames/copies include a second path entry (the orig path)
      if (xy.includes("R") || xy.includes("C")) {
        i++; // skip original path
      }
      const localPath = this.fromRepoRelPath(rawPath);
      if (localPath) {
        const prev = statusMap.get(localPath);
        // When `git rm --cached <file>` is run, git emits both `D  file` and `?? file`.
        // The file still exists on disk as untracked rather than deleted from working tree.
        if ((prev === "deleted" && status === "untracked") || (prev === "untracked" && status === "deleted")) {
          statusMap.set(localPath, "untracked");
        } else {
          statusMap.set(localPath, status);
        }
      }
    }
    return statusMap;
  }

  async listWorkspaceFiles(): Promise<TreeFileEntry[]> {
    const [stageRes, othersRes, statusMap] = await Promise.all([
      runGit(this.workspaceRoot, [
        "ls-files",
        "--stage",
        "-z",
        "--",
        ".",
      ]),
      runGit(this.workspaceRoot, [
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        "--",
        ".",
      ]),
      this.getPorcelainStatusMap(),
    ]);

    const entries = new Map<string, TreeFileEntry>();
    const submodulePaths = new Set<string>();
    const cachedCandidates: string[] = [];

    if (stageRes.exitCode === 0) {
      const records = stageRes.stdout.split("\0").filter((r) => r.length > 0);
      for (const record of records) {
        const tabIdx = record.indexOf("\t");
        if (tabIdx === -1) continue;
        const meta = record.slice(0, tabIdx);
        const file = record.slice(tabIdx + 1);
        const mode = meta.split(/\s+/)[0];
        const localPath = normalizeRelPath(file);
        if (!localPath) continue;
        if (mode === "160000") {
          submodulePaths.add(localPath);
          continue;
        }
        if (isLikelyBinaryPath(localPath) || hasForbiddenGitSegment(localPath)) {
          continue;
        }
        cachedCandidates.push(localPath);
      }
    }

    const othersCandidates: string[] = [];
    if (othersRes.exitCode === 0) {
      const files = othersRes.stdout.split("\0").filter((f) => f.length > 0);
      for (const file of files) {
        const localPath = normalizeRelPath(file);
        if (!localPath || submodulePaths.has(localPath)) continue;
        if (isLikelyBinaryPath(localPath) || hasForbiddenGitSegment(localPath)) {
          continue;
        }
        othersCandidates.push(localPath);
      }
    }

    for (const localPath of cachedCandidates) {
      if (entries.has(localPath)) continue;
      const status = statusMap.get(localPath) ?? "unchanged";
      const editable = await isEditableWorkspaceFile(this.workspaceRoot, localPath, {
        allowMissing: status === "deleted",
      });
      if (!editable) continue;
      entries.set(localPath, { path: localPath, status });
    }

    for (const localPath of othersCandidates) {
      if (entries.has(localPath)) continue;
      const editable = await isEditableWorkspaceFile(this.workspaceRoot, localPath);
      if (!editable) continue;
      entries.set(localPath, {
        path: localPath,
        status: statusMap.get(localPath) ?? "untracked",
      });
    }

    // Ensure deleted files still appear in the tree with "deleted" status
    for (const [filePath, status] of statusMap.entries()) {
      if (
        status === "deleted" &&
        !entries.has(filePath) &&
        !submodulePaths.has(filePath) &&
        !isLikelyBinaryPath(filePath) &&
        !hasForbiddenGitSegment(filePath)
      ) {
        entries.set(filePath, { path: filePath, status });
      }
    }

    return Array.from(entries.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  private async listUntrackedEntries(): Promise<TreeFileEntry[]> {
    const res = await runGit(this.workspaceRoot, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
      "--",
      ".",
    ]);
    if (res.exitCode !== 0) return [];
    const rawPaths = res.stdout
      .split("\0")
      .filter((p) => p.length > 0)
      .map((p) => normalizeRelPath(p));
    const entries: TreeFileEntry[] = [];
    for (const p of rawPaths) {
      if (!p) continue;
      const editable = await isEditableWorkspaceFile(this.workspaceRoot, p);
      if (!editable) continue;
      entries.push({ path: p, status: "untracked" });
    }
    return entries;
  }

  private async getSubmodulePathsAtTree(treeish: string): Promise<Set<string>> {
    const res = await runGit(this.workspaceRoot, [
      "ls-tree",
      "-r",
      "-z",
      treeish,
      "--",
      ".",
    ]);
    const out = new Set<string>();
    if (res.exitCode !== 0) return out;
    for (const rec of res.stdout.split("\0")) {
      if (!rec) continue;
      const tabIdx = rec.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = rec.slice(0, tabIdx);
      const mode = meta.split(/\s+/)[0];
      if (mode === "160000") {
        const local = normalizeRelPath(rec.slice(tabIdx + 1));
        if (local) out.add(local);
      }
    }
    return out;
  }

  private async getIndexSubmodulePaths(): Promise<Set<string>> {
    const res = await runGit(this.workspaceRoot, [
      "ls-files",
      "--stage",
      "-z",
      "--",
      ".",
    ]);
    const out = new Set<string>();
    if (res.exitCode !== 0) return out;
    for (const rec of res.stdout.split("\0")) {
      if (!rec) continue;
      const tabIdx = rec.indexOf("\t");
      if (tabIdx === -1) continue;
      const mode = rec.slice(0, tabIdx).split(/\s+/)[0];
      if (mode === "160000") {
        const local = normalizeRelPath(rec.slice(tabIdx + 1));
        if (local) out.add(local);
      }
    }
    return out;
  }

  private async excludeSubmodules(
    entries: TreeFileEntry[],
    revs: string[],
  ): Promise<TreeFileEntry[]> {
    if (entries.length === 0) return entries;
    const subSets = await Promise.all(
      revs.map(async (r) => {
        if (r === EMPTY_REV || r === EMPTY_TREE_HASH) return new Set<string>();
        if (r === WORKING_REV || r === STAGED_REV) {
          return this.getIndexSubmodulePaths();
        }
        return this.getSubmodulePathsAtTree(r);
      }),
    );
    const allSubs = new Set<string>();
    for (const s of subSets) {
      for (const p of s) allSubs.add(p);
    }
    if (allSubs.size === 0) return entries;
    return entries.filter((e) => !allSubs.has(e.path));
  }

  private async readBlobBufferAtCommitOrIndex(
    relPath: string,
    rev: string,
  ): Promise<Buffer | null> {
    const repoRel = this.toRepoRelPath(relPath);
    const spec = rev === STAGED_REV ? `:${repoRel}` : `${rev}:${repoRel}`;
    const res = await runGitBuffer(this.workspaceRoot, ["cat-file", "blob", spec]);
    if (res.exitCode !== 0) return null;
    return res.stdout;
  }

  private async reconcileRmCachedWithWorking(
    tracked: TreeFileEntry[],
    untracked: TreeFileEntry[],
    commitRev: string,
    reverse: boolean,
  ): Promise<TreeFileEntry[]> {
    const untrackedSet = new Set(untracked.map((u) => u.path));
    const adjustedTracked: TreeFileEntry[] = [];
    const handledUntracked = new Set<string>();

    for (const entry of tracked) {
      // `git rm --cached <file>` causes `git diff <commit>` to emit `D <file>`
      // (or `A <file>` with `-R`) even though `<file>` still exists untracked on disk.
      const isRmCachedCandidate =
        (!reverse && entry.status === "deleted" && untrackedSet.has(entry.path)) ||
        (reverse && entry.status === "added" && untrackedSet.has(entry.path));

      if (isRmCachedCandidate) {
        handledUntracked.add(entry.path);
        const safe = await resolveSafePath(this.workspaceRoot, entry.path).catch(
          () => null,
        );
        if (!safe) continue;
        let diskBuf: Buffer | null = null;
        try {
          const stat = await fs.stat(safe.absPath);
          if (stat.isFile()) {
            diskBuf = await fs.readFile(safe.absPath);
          }
        } catch {
          diskBuf = null;
        }
        if (diskBuf === null) {
          adjustedTracked.push(entry);
          continue;
        }
        const commitBuf = await this.readBlobBufferAtCommitOrIndex(
          safe.relPath,
          commitRev,
        );
        if (commitBuf !== null && commitBuf.equals(diskBuf)) {
          // Content on disk is identical to commitRev — not changed between commitRev and working
          continue;
        }
        adjustedTracked.push({ path: entry.path, status: "modified" });
        continue;
      }

      adjustedTracked.push(entry);
    }

    const remainingUntracked = untracked
      .filter((u) => !handledUntracked.has(u.path))
      .map((u) =>
        reverse ? { path: u.path, status: "deleted" as const } : u,
      );

    return mergeFileEntries(adjustedTracked, remainingUntracked);
  }

  async listChangedFiles(
    fromRev: string,
    toRev: string,
  ): Promise<TreeFileEntry[]> {
    const from = validateRevisionToken(fromRev);
    const to = validateRevisionToken(toRev);

    const hasHead = await this.hasCommits();
    const resolvedFrom = await this.ensureCommitRevisionExists(from, hasHead);
    const resolvedTo = await this.ensureCommitRevisionExists(to, hasHead);

    if (from === to) {
      return [];
    }

    const fromTreeish = from === EMPTY_REV ? EMPTY_TREE_HASH : resolvedFrom;

    // Case: toRev === "working"
    if (to === WORKING_REV) {
      if (from === STAGED_REV) {
        const diffRes = await runGit(this.workspaceRoot, [
          "diff",
          "--name-status",
          "-M",
          "-z",
          "--",
          ".",
        ]);
        const tracked =
          diffRes.exitCode === 0
            ? this.filterAndStripPrefix(
                parseNullSeparatedNameStatus(diffRes.stdout),
              )
            : [];
        const untracked = await this.listUntrackedEntries();
        const merged = mergeFileEntries(tracked, untracked);
        return this.excludeSubmodules(merged, [STAGED_REV]);
      }

      if (from === EMPTY_REV || !hasHead) {
        // Everything in working tree vs empty (exclude deleted entries)
        const ws = await this.listWorkspaceFiles();
        return ws
          .filter((e) => e.status !== "deleted")
          .map((e) => ({
            path: e.path,
            status: e.status === "untracked" ? "untracked" : "added",
          }));
      }

      const diffRes = await runGit(this.workspaceRoot, [
        "diff",
        "--name-status",
        "-M",
        "-z",
        fromTreeish,
        "--",
        ".",
      ]);
      const tracked =
        diffRes.exitCode === 0
          ? this.filterAndStripPrefix(
              parseNullSeparatedNameStatus(diffRes.stdout),
            )
          : [];
      const untracked = await this.listUntrackedEntries();
      const reconciled = await this.reconcileRmCachedWithWorking(
        tracked,
        untracked,
        fromTreeish,
        false,
      );
      return this.excludeSubmodules(reconciled, [fromTreeish, WORKING_REV]);
    }

    // Case: toRev === "staged"
    if (to === STAGED_REV) {
      if (from === WORKING_REV) {
        // Reverse of staged -> working: use -R and treat untracked files as deleted
        const diffRes = await runGit(this.workspaceRoot, [
          "diff",
          "-R",
          "--name-status",
          "-M",
          "-z",
          "--",
          ".",
        ]);
        const tracked =
          diffRes.exitCode === 0
            ? this.filterAndStripPrefix(
                parseNullSeparatedNameStatus(diffRes.stdout),
              )
            : [];
        const untrackedDeleted = (await this.listUntrackedEntries()).map(
          (entry) => ({ path: entry.path, status: "deleted" as const }),
        );
        const merged = mergeFileEntries(tracked, untrackedDeleted);
        return this.excludeSubmodules(merged, [STAGED_REV]);
      }
      const args = [
        "diff",
        "--cached",
        "--name-status",
        "-M",
        "-z",
        fromTreeish,
        "--",
        ".",
      ];
      const diffRes = await runGit(this.workspaceRoot, args);
      const tracked =
        diffRes.exitCode === 0
          ? this.filterAndStripPrefix(
              parseNullSeparatedNameStatus(diffRes.stdout),
            )
          : [];
      return this.excludeSubmodules(tracked, [fromTreeish, STAGED_REV]);
    }

    // Case: fromRev === "working" or "staged" -> commit B (or EMPTY)
    if (from === WORKING_REV) {
      if (to === EMPTY_REV || !hasHead) {
        const ws = await this.listWorkspaceFiles();
        return ws
          .filter((e) => e.status !== "deleted")
          .map((e) => ({ path: e.path, status: "deleted" as const }));
      }
      const diffRes = await runGit(this.workspaceRoot, [
        "diff",
        "-R",
        "--name-status",
        "-M",
        "-z",
        resolvedTo,
        "--",
        ".",
      ]);
      const tracked =
        diffRes.exitCode === 0
          ? this.filterAndStripPrefix(
              parseNullSeparatedNameStatus(diffRes.stdout),
            )
          : [];
      const untracked = await this.listUntrackedEntries();
      const reconciled = await this.reconcileRmCachedWithWorking(
        tracked,
        untracked,
        resolvedTo,
        true,
      );
      return this.excludeSubmodules(reconciled, [WORKING_REV, resolvedTo]);
    }

    if (from === STAGED_REV) {
      const targetTreeish = to === EMPTY_REV ? EMPTY_TREE_HASH : resolvedTo;
      const diffRes = await runGit(this.workspaceRoot, [
        "diff",
        "-R",
        "--cached",
        "--name-status",
        "-M",
        "-z",
        targetTreeish,
        "--",
        ".",
      ]);
      const tracked =
        diffRes.exitCode === 0
          ? this.filterAndStripPrefix(
              parseNullSeparatedNameStatus(diffRes.stdout),
            )
          : [];
      return this.excludeSubmodules(tracked, [STAGED_REV, targetTreeish]);
    }

    // Case: commit A (or EMPTY) -> commit B (or EMPTY)
    const toTreeish = to === EMPTY_REV ? EMPTY_TREE_HASH : resolvedTo;
    const diffRes = await runGit(this.workspaceRoot, [
      "diff",
      "--name-status",
      "-M",
      "-z",
      fromTreeish,
      toTreeish,
      "--",
      ".",
    ]);
    const tracked =
      diffRes.exitCode === 0
        ? this.filterAndStripPrefix(parseNullSeparatedNameStatus(diffRes.stdout))
        : [];
    return this.excludeSubmodules(tracked, [fromTreeish, toTreeish]);
  }

  async readFileStatusAtRevision(
    relPath: string,
    revId: string,
  ): Promise<FileReadResult> {
    const rev = validateRevisionToken(revId);

    if (rev === WORKING_REV) {
      const safe = await resolveSafePath(this.workspaceRoot, relPath);
      return readWorkingFileStatus(safe.absPath);
    }

    const cleanRel = resolveLexicalRelPath(relPath);

    if (rev === EMPTY_REV) {
      return { kind: "missing" };
    }

    const hasHead = await this.hasCommits();
    const resolvedRev = await this.ensureCommitRevisionExists(rev, hasHead);
    if (resolvedRev === EMPTY_TREE_HASH) {
      return { kind: "missing" };
    }

    const repoRel = this.toRepoRelPath(cleanRel);
    const spec =
      resolvedRev === STAGED_REV ? `:${repoRel}` : `${resolvedRev}:${repoRel}`;
    // Use `git cat-file blob <spec>` so trees/submodules are never dumped as text
    const res = await runGitBuffer(this.workspaceRoot, [
      "cat-file",
      "blob",
      spec,
    ]);
    if (res.exitCode !== 0) {
      return { kind: "missing" };
    }
    const decoded = decodeUtf8TextOrNull(res.stdout);
    if (decoded === null) {
      return { kind: "binary" };
    }
    return { kind: "text", content: decoded };
  }

  async readFileAtRevision(
    relPath: string,
    revId: string,
  ): Promise<string | null> {
    const result = await this.readFileStatusAtRevision(relPath, revId);
    return result.kind === "text" ? result.content : null;
  }
}

export class NoGitHistoryProvider implements HistoryProvider {
  readonly isGitRepo = false;
  readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  async hasCommits(): Promise<boolean> {
    return false;
  }

  async hasStagedChanges(): Promise<boolean> {
    return false;
  }

  async hasWorkingChanges(): Promise<boolean> {
    return false;
  }

  async resolveRevisionId(revId: string): Promise<string | null> {
    const token = validateRevisionToken(revId);
    if (token === WORKING_REV || token === EMPTY_REV) return token;
    return null;
  }

  async listRevisions(): Promise<RevisionRef[]> {
    return [
      {
        id: WORKING_REV,
        label: "Working tree",
        kind: "working",
      },
    ];
  }

  async listWorkspaceFiles(): Promise<TreeFileEntry[]> {
    const entries: TreeFileEntry[] = [];
    const seen = new Set<string>();
    const walk = async (dirAbs: string, prefixRel: string): Promise<void> => {
      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(dirAbs, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM" || code === "ENOENT") {
          return;
        }
        throw err;
      }

      for (const d of dirents) {
        if (IGNORED_DIRS.has(d.name)) continue;
        const rel = prefixRel ? `${prefixRel}/${d.name}` : d.name;
        const abs = path.join(dirAbs, d.name);
        if (d.isDirectory()) {
          await walk(abs, rel);
        } else if (d.isFile()) {
          if (isLikelyBinaryPath(rel) || hasForbiddenGitSegment(rel)) continue;
          if (!seen.has(rel)) {
            seen.add(rel);
            entries.push({ path: rel, status: "unchanged" });
          }
        } else if (d.isSymbolicLink()) {
          continue;
        }
      }
    };
    await walk(this.workspaceRoot, "");
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async listChangedFiles(
    fromRev: string,
    toRev: string,
  ): Promise<TreeFileEntry[]> {
    const from = validateRevisionToken(fromRev);
    const to = validateRevisionToken(toRev);
    if (
      (from !== WORKING_REV && from !== EMPTY_REV) ||
      (to !== WORKING_REV && to !== EMPTY_REV)
    ) {
      throw new InvalidRevisionError(
        `Invalid revision for non-git workspace: ${from !== WORKING_REV && from !== EMPTY_REV ? from : to}`,
      );
    }
    if (from === to) return [];
    if (from === EMPTY_REV && to === WORKING_REV) {
      const ws = await this.listWorkspaceFiles();
      return ws.map((e) => ({ path: e.path, status: "added" as const }));
    }
    if (from === WORKING_REV && to === EMPTY_REV) {
      const ws = await this.listWorkspaceFiles();
      return ws.map((e) => ({ path: e.path, status: "deleted" as const }));
    }
    return [];
  }

  async readFileStatusAtRevision(
    relPath: string,
    revId: string,
  ): Promise<FileReadResult> {
    const safe = await resolveSafePath(this.workspaceRoot, relPath);
    const rev = validateRevisionToken(revId);
    if (rev === EMPTY_REV) {
      return { kind: "missing" };
    }
    if (rev !== WORKING_REV) {
      throw new InvalidRevisionError(
        `Invalid revision for non-git workspace: ${revId}`,
      );
    }
    return readWorkingFileStatus(safe.absPath);
  }

  async readFileAtRevision(
    relPath: string,
    revId: string,
  ): Promise<string | null> {
    const result = await this.readFileStatusAtRevision(relPath, revId);
    return result.kind === "text" ? result.content : null;
  }
}

export async function createHistoryProvider(
  workspaceRoot: string,
): Promise<HistoryProvider> {
  const absRoot = await fs.realpath(workspaceRoot);
  const res = await runGit(absRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (res.exitCode !== 0 || res.stdout.trim() !== "true") {
    return new NoGitHistoryProvider(absRoot);
  }
  const prefixRes = await runGit(absRoot, ["rev-parse", "--show-prefix"]);
  const gitPrefix =
    prefixRes.exitCode === 0 ? normalizeRelPath(prefixRes.stdout.trim()) : "";
  const normalizedPrefix = gitPrefix
    ? gitPrefix.endsWith("/")
      ? gitPrefix
      : `${gitPrefix}/`
    : "";
  return new GitHistoryProvider(absRoot, normalizedPrefix);
}

export async function detectGitTopLevel(
  targetPath: string,
): Promise<string | null> {
  try {
    const stat = await fs.stat(targetPath);
    const cwd = stat.isDirectory() ? targetPath : path.dirname(targetPath);
    const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (res.exitCode === 0) {
      const top = res.stdout.trim();
      if (top) return await fs.realpath(top);
    }
  } catch {
    // Ignore errors and return null
  }
  return null;
}

export interface GitProjectMetadata {
  isGitRepo: boolean;
  /** Canonical project root (shared across git worktrees when inside a git repo). */
  projectRoot: string;
  /** Canonical path to git common dir (shared across worktrees), or null outside git. */
  gitCommonDir: string | null;
  /** Normalized workspace prefix inside the git worktree ("" at repo root, e.g. "sub/dir/"), or null outside git. */
  gitPrefix: string | null;
  branch: string | null;
  head: string | null;
}

export async function readGitProjectMetadata(
  workspaceRoot: string,
): Promise<GitProjectMetadata> {
  const canonicalWorkspace = await fs
    .realpath(workspaceRoot)
    .catch(() => path.resolve(workspaceRoot));

  const insideRes = await runGit(canonicalWorkspace, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (insideRes.exitCode !== 0 || insideRes.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      projectRoot: canonicalWorkspace,
      gitCommonDir: null,
      gitPrefix: null,
      branch: null,
      head: null,
    };
  }

  let projectRoot = canonicalWorkspace;
  let gitCommonDir: string | null = null;
  const commonRes = await runGit(canonicalWorkspace, [
    "rev-parse",
    "--git-common-dir",
  ]);
  if (commonRes.exitCode === 0 && commonRes.stdout.trim()) {
    const rawCommon = commonRes.stdout.trim();
    const absCommon = path.isAbsolute(rawCommon)
      ? rawCommon
      : path.resolve(canonicalWorkspace, rawCommon);
    const realCommon = await fs.realpath(absCommon).catch(() => absCommon);
    gitCommonDir = realCommon;
    projectRoot =
      path.basename(realCommon) === ".git"
        ? path.dirname(realCommon)
        : realCommon;
  }

  const [prefixRes, branchRes, headRes] = await Promise.all([
    runGit(canonicalWorkspace, ["rev-parse", "--show-prefix"]),
    runGit(canonicalWorkspace, ["symbolic-ref", "--short", "HEAD"]),
    runGit(canonicalWorkspace, ["rev-parse", "--verify", "HEAD"]),
  ]);

  const gitPrefix =
    prefixRes.exitCode === 0
      ? prefixRes.stdout.replace(/\r?\n$/, "").replace(/\\/g, "/")
      : "";
  const branch =
    branchRes.exitCode === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : null;
  const head =
    headRes.exitCode === 0 && headRes.stdout.trim()
      ? headRes.stdout.trim()
      : null;

  return {
    isGitRepo: true,
    projectRoot,
    gitCommonDir,
    gitPrefix,
    branch,
    head,
  };
}
