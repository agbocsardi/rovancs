import { execFile } from "node:child_process";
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
  ".texnotator",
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
  ".DS_Store",
]);

export interface HistoryProvider {
  readonly isGitRepo: boolean;
  readonly workspaceRoot: string;
  listRevisions(limit?: number): Promise<RevisionRef[]>;
  listWorkspaceFiles(): Promise<TreeFileEntry[]>;
  listChangedFiles(fromRev: string, toRev: string): Promise<TreeFileEntry[]>;
  readFileAtRevision(relPath: string, revId: string): Promise<string | null>;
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

export function normalizeRelPath(inputPath: string): string {
  const forward = inputPath.replace(/\\/g, "/");
  // Strip leading ./ segments while preserving plain names
  const cleaned = path.posix.normalize(forward).replace(/^(\.\/)+/, "");
  if (cleaned === ".") return "";
  return cleaned;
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
 * Resolves a path (which may not exist yet) against the realpath of its nearest
 * existing ancestor, detecting symlink escapes even through dangling symlinks.
 */
async function resolveThroughNearestExisting(
  rootReal: string,
  targetAbs: string,
  relPath: string,
  depth = 0,
): Promise<string> {
  if (depth > 40) {
    throw new UnsafePathError(`Too many levels of symbolic links: ${relPath}`);
  }

  try {
    return await fs.realpath(targetAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  // If the path itself is a dangling symlink, resolve its link target and check recursively
  try {
    const stat = await fs.lstat(targetAbs);
    if (stat.isSymbolicLink()) {
      const linkTarget = await fs.readlink(targetAbs);
      const nextTarget = path.resolve(path.dirname(targetAbs), linkTarget);
      const resolvedLink = await resolveThroughNearestExisting(
        rootReal,
        nextTarget,
        relPath,
        depth + 1,
      );
      await assertPathWithinRoot(
        rootReal,
        resolvedLink,
        relPath,
        "Symlink target escapes workspace root",
      );
      return resolvedLink;
    }
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const parent = path.dirname(targetAbs);
  if (parent === targetAbs) {
    return targetAbs;
  }
  const parentResolved = await resolveThroughNearestExisting(
    rootReal,
    parent,
    relPath,
    depth + 1,
  );
  return path.resolve(parentResolved, path.basename(targetAbs));
}

/**
 * Validates that `relPath` stays strictly inside `workspaceRoot`.
 * Rejects empty paths, absolute paths, `..` traversal, NUL bytes, and symlink escapes
 * (including dangling symlinks).
 * Returns both the normalized POSIX relative path and the resolved absolute path.
 */
export async function resolveSafePath(
  workspaceRoot: string,
  relPath: string,
  options: { allowMissing?: boolean } = {},
): Promise<{ relPath: string; absPath: string }> {
  const { allowMissing = true } = options;
  if (!relPath || relPath.includes("\0")) {
    throw new UnsafePathError(`Invalid path: ${relPath}`);
  }

  const forward = relPath.replace(/\\/g, "/");
  if (path.posix.isAbsolute(forward) || path.win32.isAbsolute(relPath)) {
    throw new UnsafePathError(`Absolute paths are not allowed: ${relPath}`);
  }

  const normalized = path.posix.normalize(forward);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new UnsafePathError(`Path traversal is not allowed: ${relPath}`);
  }

  const cleanRel = normalized.replace(/^\/+/, "");
  const rootReal = await fs.realpath(workspaceRoot);
  const candidateAbs = path.resolve(rootReal, ...cleanRel.split("/"));

  // Lexical containment check
  await assertPathWithinRoot(
    rootReal,
    candidateAbs,
    relPath,
    "Path escapes workspace root",
  );

  // Symlink escape check (handles existing targets, dangling symlinks, and symlinked ancestors)
  try {
    const targetReal = await fs.realpath(candidateAbs);
    await assertPathWithinRoot(
      rootReal,
      targetReal,
      relPath,
      "Symlink target escapes workspace root",
    );
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw err;
    }
    if (!allowMissing) {
      // Still reject dangling symlinks escaping root with UnsafePathError before ENOENT
      const resolvedMissing = await resolveThroughNearestExisting(
        rootReal,
        candidateAbs,
        relPath,
      );
      await assertPathWithinRoot(
        rootReal,
        resolvedMissing,
        relPath,
        "Symlink target escapes workspace root",
      );
      throw err;
    }
    const resolvedMissing = await resolveThroughNearestExisting(
      rootReal,
      candidateAbs,
      relPath,
    );
    await assertPathWithinRoot(
      rootReal,
      resolvedMissing,
      relPath,
      "Symlink target escapes workspace root",
    );
  }

  return { relPath: cleanRel, absPath: candidateAbs };
}

function isLikelyBinaryPath(filePath: string): boolean {
  const base = path.posix.basename(filePath);
  if (base === ".DS_Store") return true;
  const ext = path.posix.extname(base).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function isProbablyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function runGit(
  cwd: string,
  args: string[],
  options: { maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    });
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
    throw new Error(`Invalid revision identifier: ${revId}`);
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
        entries.push({
          path: normalizeRelPath(newPath),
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
      if (isLikelyBinaryPath(localPath)) continue;
      out.push({ ...entry, path: localPath });
    }
    return out;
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
    if (!hasHead) {
      return revisions;
    }

    // Use ASCII record/unit separators so subjects with tabs/pipes parse cleanly
    const format = "%H%x1f%h%x1f%s%x1f%aI%x1f%P%x1e";
    const res = await runGit(this.workspaceRoot, [
      "log",
      `-n`,
      String(limit),
      `--format=${format}`,
    ]);

    if (res.exitCode !== 0) {
      return revisions;
    }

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
        statusMap.set(localPath, status);
      }
    }
    return statusMap;
  }

  async listWorkspaceFiles(): Promise<TreeFileEntry[]> {
    const [lsRes, statusMap] = await Promise.all([
      runGit(this.workspaceRoot, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        ".",
      ]),
      this.getPorcelainStatusMap(),
    ]);

    const entries = new Map<string, TreeFileEntry>();

    if (lsRes.exitCode === 0) {
      const files = lsRes.stdout.split("\0").filter((f) => f.length > 0);
      for (const file of files) {
        const localPath = normalizeRelPath(file);
        if (!localPath || isLikelyBinaryPath(localPath)) continue;
        entries.set(localPath, {
          path: localPath,
          status: statusMap.get(localPath) ?? "unchanged",
        });
      }
    }

    // Ensure deleted files still appear in the tree with "deleted" status
    for (const [filePath, status] of statusMap.entries()) {
      if (status === "deleted" && !isLikelyBinaryPath(filePath)) {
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
    return res.stdout
      .split("\0")
      .filter((p) => p.length > 0)
      .map((p) => normalizeRelPath(p))
      .filter((p) => p.length > 0 && !isLikelyBinaryPath(p))
      .map((p) => ({ path: p, status: "untracked" as const }));
  }

  async listChangedFiles(
    fromRev: string,
    toRev: string,
  ): Promise<TreeFileEntry[]> {
    const from = validateRevisionToken(fromRev);
    const to = validateRevisionToken(toRev);

    if (from === to) {
      return [];
    }

    const fromTreeish = from === EMPTY_REV ? EMPTY_TREE_HASH : from;
    const hasHead = await this.hasCommits();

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
        return mergeFileEntries(tracked, untracked);
      }

      if (from === EMPTY_REV || !hasHead) {
        // Everything in working tree vs empty
        const ws = await this.listWorkspaceFiles();
        return ws.map((e) => ({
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
      return mergeFileEntries(tracked, untracked);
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
        return mergeFileEntries(tracked, untrackedDeleted);
      }
      if (!hasHead && from === "HEAD") {
        const diffRes = await runGit(this.workspaceRoot, [
          "diff",
          "--cached",
          "--name-status",
          "-M",
          "-z",
          EMPTY_TREE_HASH,
          "--",
          ".",
        ]);
        return diffRes.exitCode === 0
          ? this.filterAndStripPrefix(
              parseNullSeparatedNameStatus(diffRes.stdout),
            )
          : [];
      }
      const args = [
        "diff",
        "--cached",
        "--name-status",
        "-M",
        "-z",
        ...(from === EMPTY_REV ? [EMPTY_TREE_HASH] : [fromTreeish]),
        "--",
        ".",
      ];
      const diffRes = await runGit(this.workspaceRoot, args);
      return diffRes.exitCode === 0
        ? this.filterAndStripPrefix(
            parseNullSeparatedNameStatus(diffRes.stdout),
          )
        : [];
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
        to,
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
      return mergeFileEntries(tracked, untrackedDeleted);
    }

    if (from === STAGED_REV) {
      const targetTreeish = to === EMPTY_REV ? EMPTY_TREE_HASH : to;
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
      return diffRes.exitCode === 0
        ? this.filterAndStripPrefix(
            parseNullSeparatedNameStatus(diffRes.stdout),
          )
        : [];
    }

    // Case: commit A (or EMPTY) -> commit B
    if (to === EMPTY_REV) {
      const diffRes = await runGit(this.workspaceRoot, [
        "diff",
        "--name-status",
        "-M",
        "-z",
        fromTreeish,
        EMPTY_TREE_HASH,
        "--",
        ".",
      ]);
      return diffRes.exitCode === 0
        ? this.filterAndStripPrefix(
            parseNullSeparatedNameStatus(diffRes.stdout),
          )
        : [];
    }

    const diffRes = await runGit(this.workspaceRoot, [
      "diff",
      "--name-status",
      "-M",
      "-z",
      fromTreeish,
      to,
      "--",
      ".",
    ]);
    return diffRes.exitCode === 0
      ? this.filterAndStripPrefix(parseNullSeparatedNameStatus(diffRes.stdout))
      : [];
  }

  async readFileAtRevision(
    relPath: string,
    revId: string,
  ): Promise<string | null> {
    const safe = await resolveSafePath(this.workspaceRoot, relPath);
    const rev = validateRevisionToken(revId);

    if (rev === EMPTY_REV) {
      return null;
    }

    if (rev === WORKING_REV) {
      try {
        const buf = await fs.readFile(safe.absPath);
        if (isProbablyBinaryBuffer(buf)) return null;
        return buf.toString("utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EISDIR") return null;
        throw err;
      }
    }

    const repoRel = this.toRepoRelPath(safe.relPath);
    const spec = rev === STAGED_REV ? `:${repoRel}` : `${rev}:${repoRel}`;
    const res = await runGitBuffer(this.workspaceRoot, ["show", spec]);
    if (res.exitCode !== 0) {
      return null;
    }
    if (isProbablyBinaryBuffer(res.stdout)) {
      return null;
    }
    return res.stdout.toString("utf8");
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
    if (revId === WORKING_REV || revId === EMPTY_REV) return revId;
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
    const walk = async (dirAbs: string, prefixRel: string): Promise<void> => {
      const dirents = await fs.readdir(dirAbs, { withFileTypes: true });
      for (const d of dirents) {
        if (IGNORED_DIRS.has(d.name)) continue;
        const rel = prefixRel ? `${prefixRel}/${d.name}` : d.name;
        const abs = path.join(dirAbs, d.name);
        if (d.isDirectory()) {
          await walk(abs, rel);
        } else if (d.isFile()) {
          if (isLikelyBinaryPath(rel)) continue;
          entries.push({ path: rel, status: "unchanged" });
        }
      }
    };
    await walk(this.workspaceRoot, "");
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async listChangedFiles(
    _fromRev: string,
    _toRev: string,
  ): Promise<TreeFileEntry[]> {
    return [];
  }

  async readFileAtRevision(
    relPath: string,
    revId: string,
  ): Promise<string | null> {
    if (revId !== WORKING_REV) return null;
    const safe = await resolveSafePath(this.workspaceRoot, relPath);
    try {
      const buf = await fs.readFile(safe.absPath);
      if (isProbablyBinaryBuffer(buf)) return null;
      return buf.toString("utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR") return null;
      throw err;
    }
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
