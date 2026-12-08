import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { structuredPatch } from "diff";
import type {
  CommentAnchor,
  CommentItem,
  FinishPayload,
  SessionMode,
  SessionResult,
} from "../shared/types.js";
import { readGitProjectMetadata } from "./history.js";

const HUNK_CONTEXT_LINES = 4;

export interface RovancsConfig {
  archive?: {
    enabled?: boolean;
    dir?: string;
  };
}

export interface ArchiveHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  contextBefore: string;
  before: string;
  after: string;
  contextAfter: string;
  lines: string[];
}

export interface ArchiveFileEdit {
  path: string;
  extension: string;
  additions: number;
  deletions: number;
  written: boolean;
  beforeSha256: string;
  afterSha256: string;
  hunks: ArchiveHunk[];
}

export interface ArchiveComment {
  id: string;
  filePath: string;
  extension: string;
  body: string;
  anchor: CommentAnchor;
  createdAt: string;
}

export interface ArchiveSessionRecord {
  schemaVersion: 1;
  sessionId: string;
  timestamp: string;
  startedAt: string;
  durationMs: number;
  mode: SessionMode;
  action: "finish" | "save_only";
  projectName: string;
  projectSlug: string;
  projectRoot: string;
  workspaceRoot: string;
  git?: {
    branch: string | null;
    head: string | null;
    fromRev?: string;
    toRev?: string;
  };
  generalNote?: string;
  edits: ArchiveFileEdit[];
  comments: ArchiveComment[];
  /** SHA-256 of baseline content for commented files (enables cross-session trajectory linking). */
  commentedFileHashes?: Record<string, string>;
}

export interface ArchiveSessionInput {
  sessionId: string;
  startedAt: Date;
  finishedAt?: Date;
  mode: SessionMode;
  workspaceRoot: string;
  fromRev?: string;
  toRev?: string;
  baselines: Map<string, string>;
  payload: FinishPayload;
  result: SessionResult;
  /** Explicitly force archiving on or off for this session (e.g. CLI --no-archive). */
  archiveEnabled?: boolean;
}

export interface ArchiveQueryOptions {
  project?: string;
  cwd?: string;
  extensions?: string[];
  since?: Date;
  action?: "finish" | "save_only";
  limit?: number;
}

export interface ArchiveProjectSummary {
  slug: string;
  projectName: string;
  projectRoot: string | null;
  sessions: number;
  editHunks: number;
  comments: number;
  bytes: number;
  lastTimestamp: string | null;
}

export interface ArchiveStatus {
  enabled: boolean;
  enabledSource: "env" | "config" | "default";
  configPath: string;
  archiveRoot: string;
  projects: ArchiveProjectSummary[];
  totalSessions: number;
  totalEditHunks: number;
  totalComments: number;
  totalBytes: number;
}

export type ArchiveTrainingRecord =
  | {
      type: "edit";
      schemaVersion: 1;
      sessionId: string;
      timestamp: string;
      project: string;
      action: "finish" | "save_only";
      filePath: string;
      extension: string;
      oldStart: number;
      newStart: number;
      contextBefore: string;
      rejected: string;
      chosen: string;
      contextAfter: string;
    }
  | {
      type: "comment";
      schemaVersion: 1;
      sessionId: string;
      timestamp: string;
      project: string;
      action: "finish" | "save_only";
      filePath: string;
      extension: string;
      anchorKind: "span" | "line";
      startLine: number;
      endLine: number;
      side: "additions" | "deletions" | null;
      quote: string;
      contextBefore: string;
      contextAfter: string;
      comment: string;
    }
  | {
      type: "note";
      schemaVersion: 1;
      sessionId: string;
      timestamp: string;
      project: string;
      action: "finish" | "save_only";
      note: string;
    };

export function getDefaultConfigDir(): string {
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "rovancs");
  }
  const xdgConfig =
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, "rovancs");
}

export function getDefaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (process.platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "rovancs");
  }
  const xdgData =
    env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdgData, "rovancs");
}

export function getConfigPath(): string {
  return path.join(getDefaultConfigDir(), "config.json");
}

export async function readRovancsConfig(): Promise<RovancsConfig> {
  const configPath = getConfigPath();
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as RovancsConfig;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(
        `rovancs warning: could not read config at ${configPath}: ${(err as Error).message}`,
      );
    }
  }
  return {};
}

export async function writeRovancsConfig(config: RovancsConfig): Promise<void> {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function resolveArchiveRoot(config: RovancsConfig): string {
  const envDir = process.env.ROVANCS_ARCHIVE_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const cfgDir = config.archive?.dir?.trim();
  if (cfgDir) {
    return path.resolve(cfgDir);
  }
  return path.join(getDefaultDataDir(), "archive");
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no") {
    return false;
  }
  return undefined;
}

export function resolveArchiveEnabled(
  config: RovancsConfig,
  explicitOverride?: boolean,
): { enabled: boolean; source: "env" | "config" | "default" } {
  if (explicitOverride === false) {
    return { enabled: false, source: "env" };
  }
  const envVal = parseBoolEnv(process.env.ROVANCS_ARCHIVE);
  if (envVal !== undefined) {
    return { enabled: envVal, source: "env" };
  }
  if (explicitOverride === true) {
    return { enabled: true, source: "env" };
  }
  if (typeof config.archive?.enabled === "boolean") {
    return { enabled: config.archive.enabled, source: "config" };
  }
  return { enabled: true, source: "default" };
}

export function sanitizeProjectSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);
  return cleaned || "workspace";
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ext;
}

interface ProjectMarker {
  projectRoot: string;
  projectName: string;
  slug: string;
  createdAt: string;
}

async function readProjectMarker(dir: string): Promise<ProjectMarker | null> {
  try {
    const raw = await fs.readFile(path.join(dir, "project.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<ProjectMarker>;
    if (typeof parsed.projectRoot === "string" && typeof parsed.projectName === "string") {
      return {
        projectRoot: parsed.projectRoot,
        projectName: parsed.projectName,
        slug: typeof parsed.slug === "string" ? parsed.slug : path.basename(dir),
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      };
    }
  } catch {
    // missing or malformed
  }
  return null;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => {});
  }
}

async function resolveProjectArchiveDir(
  archiveRoot: string,
  projectRoot: string,
  projectName: string,
): Promise<{ slug: string; dir: string }> {
  await ensurePrivateDir(archiveRoot);
  const baseSlug = sanitizeProjectSlug(projectName);
  const baseDir = path.join(archiveRoot, baseSlug);
  const existing = await readProjectMarker(baseDir);

  if (!existing || existing.projectRoot === projectRoot) {
    await ensurePrivateDir(baseDir);
    if (!existing) {
      const marker: ProjectMarker = {
        projectRoot,
        projectName,
        slug: baseSlug,
        createdAt: new Date().toISOString(),
      };
      await fs.writeFile(
        path.join(baseDir, "project.json"),
        `${JSON.stringify(marker, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }
    return { slug: baseSlug, dir: baseDir };
  }

  const suffix = sha256Hex(projectRoot).slice(0, 6);
  const disambiguatedSlug = `${baseSlug}-${suffix}`;
  const disambiguatedDir = path.join(archiveRoot, disambiguatedSlug);
  await ensurePrivateDir(disambiguatedDir);
  const existingDisambiguated = await readProjectMarker(disambiguatedDir);
  if (!existingDisambiguated) {
    const marker: ProjectMarker = {
      projectRoot,
      projectName,
      slug: disambiguatedSlug,
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(disambiguatedDir, "project.json"),
      `${JSON.stringify(marker, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
  return { slug: disambiguatedSlug, dir: disambiguatedDir };
}

export function extractArchiveHunks(
  filePath: string,
  oldContent: string,
  newContent: string,
  contextLines = HUNK_CONTEXT_LINES,
): ArchiveHunk[] {
  const normOld = oldContent.replace(/\r\n/g, "\n");
  const normNew = newContent.replace(/\r\n/g, "\n");
  const structured = structuredPatch(
    `a/${filePath}`,
    `b/${filePath}`,
    normOld,
    normNew,
    "before",
    "after",
    { context: contextLines },
  );

  const hunks: ArchiveHunk[] = [];
  for (const hunk of structured.hunks) {
    const contentLines = hunk.lines.filter((line) => !line.startsWith("\\"));
    const firstChange = contentLines.findIndex(
      (line) => line.startsWith("-") || line.startsWith("+"),
    );
    if (firstChange === -1) continue;

    let lastChange = contentLines.length - 1;
    while (
      lastChange > firstChange &&
      !contentLines[lastChange].startsWith("-") &&
      !contentLines[lastChange].startsWith("+")
    ) {
      lastChange--;
    }

    const contextBefore = contentLines
      .slice(0, firstChange)
      .filter((line) => line.startsWith(" "))
      .map((line) => line.slice(1))
      .join("\n");

    const contextAfter = contentLines
      .slice(lastChange + 1)
      .filter((line) => line.startsWith(" "))
      .map((line) => line.slice(1))
      .join("\n");

    const middle = contentLines.slice(firstChange, lastChange + 1);
    const before = middle
      .filter((line) => line.startsWith(" ") || line.startsWith("-"))
      .map((line) => line.slice(1))
      .join("\n");
    const after = middle
      .filter((line) => line.startsWith(" ") || line.startsWith("+"))
      .map((line) => line.slice(1))
      .join("\n");

    hunks.push({
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      contextBefore,
      before,
      after,
      contextAfter,
      lines: hunk.lines,
    });
  }

  return hunks;
}

export async function archiveSession(
  input: ArchiveSessionInput,
): Promise<string | null> {
  if (input.payload.action === "cancel" || input.payload.action === "pause") {
    return null;
  }

  const config = await readRovancsConfig();
  const { enabled } = resolveArchiveEnabled(config, input.archiveEnabled);
  if (!enabled) {
    return null;
  }

  const editMap = new Map<string, string>();
  for (const edit of input.payload.edits) {
    editMap.set(edit.path, edit.content);
  }

  const archiveEdits: ArchiveFileEdit[] = [];
  for (const summary of input.result.editedFiles) {
    const oldContent = input.baselines.get(summary.path) ?? "";
    const newContent = editMap.get(summary.path) ?? oldContent;
    if (oldContent === newContent) continue;

    const hunks = extractArchiveHunks(summary.path, oldContent, newContent);
    archiveEdits.push({
      path: summary.path,
      extension: normalizeExtension(summary.path),
      additions: summary.additions,
      deletions: summary.deletions,
      written: summary.written,
      beforeSha256: sha256Hex(oldContent),
      afterSha256: sha256Hex(newContent),
      hunks,
    });
  }

  const archiveComments: ArchiveComment[] = input.result.comments.map(
    (comment: CommentItem) => ({
      id: comment.id,
      filePath: comment.filePath,
      extension: normalizeExtension(comment.filePath),
      body: comment.body,
      anchor: comment.anchor,
      createdAt: comment.createdAt,
    }),
  );

  const generalNote = input.result.generalNote?.trim() || undefined;

  // Drop empty sessions (no edits, no comments, no general note)
  if (archiveEdits.length === 0 && archiveComments.length === 0 && !generalNote) {
    return null;
  }

  const commentedFileHashes: Record<string, string> = {};
  for (const comment of archiveComments) {
    if (
      !(comment.filePath in commentedFileHashes) &&
      input.baselines.has(comment.filePath)
    ) {
      commentedFileHashes[comment.filePath] = sha256Hex(
        input.baselines.get(comment.filePath)!,
      );
    }
  }

  const gitMeta = await readGitProjectMetadata(input.workspaceRoot);
  const projectName = path.basename(gitMeta.projectRoot) || "workspace";
  const archiveRoot = resolveArchiveRoot(config);
  const { slug, dir } = await resolveProjectArchiveDir(
    archiveRoot,
    gitMeta.projectRoot,
    projectName,
  );

  const finishedAt = input.finishedAt ?? new Date();
  const durationMs = Math.max(
    0,
    finishedAt.getTime() - input.startedAt.getTime(),
  );

  const record: ArchiveSessionRecord = {
    schemaVersion: 1,
    sessionId: input.sessionId,
    timestamp: finishedAt.toISOString(),
    startedAt: input.startedAt.toISOString(),
    durationMs,
    mode: input.mode,
    action: input.payload.action,
    projectName,
    projectSlug: slug,
    projectRoot: gitMeta.projectRoot,
    workspaceRoot: input.workspaceRoot,
    ...(gitMeta.isGitRepo
      ? {
          git: {
            branch: gitMeta.branch,
            head: gitMeta.head,
            ...(input.fromRev ? { fromRev: input.fromRev } : {}),
            ...(input.toRev ? { toRev: input.toRev } : {}),
          },
        }
      : {}),
    ...(generalNote ? { generalNote } : {}),
    edits: archiveEdits,
    comments: archiveComments,
    ...(Object.keys(commentedFileHashes).length > 0
      ? { commentedFileHashes }
      : {}),
  };

  const sessionsPath = path.join(dir, "sessions.jsonl");
  await fs.appendFile(sessionsPath, `${JSON.stringify(record)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    await fs.chmod(sessionsPath, 0o600).catch(() => {});
  }

  return sessionsPath;
}

export function parseSinceDuration(raw: string): Date {
  const trimmed = raw.trim();
  const relMatch = /^(\d+)\s*([hdwmy])$/i.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const now = Date.now();
    const msPerUnit: Record<string, number> = {
      h: 3_600_000,
      d: 86_400_000,
      w: 7 * 86_400_000,
      m: 30 * 86_400_000,
      y: 365 * 86_400_000,
    };
    return new Date(now - amount * msPerUnit[unit]);
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid --since value "${raw}". Use a duration like 7d, 24h, 4w, or an ISO date like 2026-11-01.`,
    );
  }
  return parsed;
}

async function listArchiveProjectDirs(archiveRoot: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(archiveRoot, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => path.join(archiveRoot, e.name))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function readSessionsFromFile(
  sessionsPath: string,
): Promise<ArchiveSessionRecord[]> {
  let raw: string;
  try {
    raw = await fs.readFile(sessionsPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const records: ArchiveSessionRecord[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as ArchiveSessionRecord;
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.sessionId === "string") {
        records.push(parsed);
      }
    } catch {
      console.error(
        `rovancs warning: skipping malformed JSONL line ${i + 1} in ${sessionsPath}`,
      );
    }
  }
  return records;
}

export async function getArchiveStatus(): Promise<ArchiveStatus> {
  const config = await readRovancsConfig();
  const { enabled, source } = resolveArchiveEnabled(config);
  const archiveRoot = resolveArchiveRoot(config);
  const dirs = await listArchiveProjectDirs(archiveRoot);

  const projects: ArchiveProjectSummary[] = [];
  let totalSessions = 0;
  let totalEditHunks = 0;
  let totalComments = 0;
  let totalBytes = 0;

  for (const dir of dirs) {
    const slug = path.basename(dir);
    const sessionsPath = path.join(dir, "sessions.jsonl");
    const marker = await readProjectMarker(dir);
    const stat = await fs.stat(sessionsPath).catch(() => null);
    if (!stat) continue;

    const records = await readSessionsFromFile(sessionsPath);
    let editHunks = 0;
    let comments = 0;
    let lastTimestamp: string | null = null;
    for (const r of records) {
      for (const e of r.edits) editHunks += e.hunks.length;
      comments += r.comments.length;
      if (!lastTimestamp || r.timestamp > lastTimestamp) {
        lastTimestamp = r.timestamp;
      }
    }

    projects.push({
      slug,
      projectName: marker?.projectName ?? records[0]?.projectName ?? slug,
      projectRoot: marker?.projectRoot ?? records[0]?.projectRoot ?? null,
      sessions: records.length,
      editHunks,
      comments,
      bytes: stat.size,
      lastTimestamp,
    });

    totalSessions += records.length;
    totalEditHunks += editHunks;
    totalComments += comments;
    totalBytes += stat.size;
  }

  projects.sort((a, b) => (b.lastTimestamp ?? "").localeCompare(a.lastTimestamp ?? ""));

  return {
    enabled,
    enabledSource: source,
    configPath: getConfigPath(),
    archiveRoot,
    projects,
    totalSessions,
    totalEditHunks,
    totalComments,
    totalBytes,
  };
}

export async function loadArchiveSessions(
  options: ArchiveQueryOptions = {},
): Promise<ArchiveSessionRecord[]> {
  const config = await readRovancsConfig();
  const archiveRoot = resolveArchiveRoot(config);
  const dirs = await listArchiveProjectDirs(archiveRoot);

  let projectFilterRoot: string | null = null;
  let projectFilterSlug: string | null = null;
  if (options.project) {
    if (options.project === "." || options.project.includes(path.sep) || options.project.includes("/")) {
      const resolved = path.resolve(options.cwd ?? process.cwd(), options.project);
      const gitMeta = await readGitProjectMetadata(resolved);
      projectFilterRoot = gitMeta.projectRoot;
    } else {
      projectFilterSlug = options.project.toLowerCase();
    }
  }

  const extFilter =
    options.extensions && options.extensions.length > 0
      ? new Set(
          options.extensions
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean)
            .map((e) => (e.startsWith(".") ? e : `.${e}`)),
        )
      : null;

  const exactSlugMatchExists =
    projectFilterSlug !== null &&
    dirs.some((d) => path.basename(d).toLowerCase() === projectFilterSlug);

  const sinceMs = options.since ? options.since.getTime() : null;
  const matched: ArchiveSessionRecord[] = [];

  for (const dir of dirs) {
    const slug = path.basename(dir);
    const marker = await readProjectMarker(dir);
    if (projectFilterRoot) {
      if (marker && marker.projectRoot !== projectFilterRoot) continue;
    } else if (projectFilterSlug) {
      const slugMatch = slug.toLowerCase() === projectFilterSlug;
      if (exactSlugMatchExists) {
        if (!slugMatch) continue;
      } else {
        const nameMatch =
          marker?.projectName.toLowerCase() === projectFilterSlug ||
          sanitizeProjectSlug(marker?.projectName ?? "") === projectFilterSlug;
        if (!slugMatch && !nameMatch) continue;
      }
    }

    const records = await readSessionsFromFile(path.join(dir, "sessions.jsonl"));
    for (const rec of records) {
      if (projectFilterRoot && rec.projectRoot !== projectFilterRoot) continue;
      if (options.action && rec.action !== options.action) continue;
      if (sinceMs !== null) {
        const ts = Date.parse(rec.timestamp);
        if (Number.isNaN(ts) || ts < sinceMs) continue;
      }

      if (extFilter) {
        const filteredEdits = rec.edits.filter((e) => extFilter.has(e.extension));
        const filteredComments = rec.comments.filter((c) => extFilter.has(c.extension));
        if (filteredEdits.length === 0 && filteredComments.length === 0) {
          continue;
        }
        matched.push({
          ...rec,
          edits: filteredEdits,
          comments: filteredComments,
        });
      } else {
        matched.push(rec);
      }
    }
  }

  // Sort newest first
  matched.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  if (options.limit !== undefined && options.limit > 0) {
    return matched.slice(0, options.limit);
  }
  return matched;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatArchiveStatus(status: ArchiveStatus): string {
  const lines: string[] = [];
  lines.push(
    `Archive: ${status.enabled ? "enabled" : "disabled"} (${status.enabledSource})`,
  );
  lines.push(`Root:    ${status.archiveRoot}`);
  lines.push(`Config:  ${status.configPath}`);
  lines.push(
    `Totals:  ${status.totalSessions} session(s), ${status.totalEditHunks} edit hunk(s), ${status.totalComments} comment(s), ${formatBytes(status.totalBytes)} across ${status.projects.length} project(s)`,
  );

  if (status.projects.length > 0) {
    lines.push("");
    lines.push("Projects:");
    for (const p of status.projects) {
      const date = p.lastTimestamp ? p.lastTimestamp.slice(0, 10) : "-";
      lines.push(
        `  ${p.slug}  (${p.sessions} sessions, ${p.editHunks} hunks, ${p.comments} comments, ${formatBytes(p.bytes)}, last ${date})`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatArchiveList(sessions: ArchiveSessionRecord[]): string {
  if (sessions.length === 0) {
    return "No archived sessions matched.\n";
  }

  const lines: string[] = [];
  for (const s of sessions) {
    const date = s.timestamp.slice(0, 16).replace("T", " ");
    const hunkCount = s.edits.reduce((acc, e) => acc + e.hunks.length, 0);
    const files = new Set([
      ...s.edits.map((e) => e.path),
      ...s.comments.map((c) => c.filePath),
    ]);
    const filePreview = [...files].slice(0, 3).join(", ") + (files.size > 3 ? ` (+${files.size - 3})` : "");
    const noteFlag = s.generalNote ? " +note" : "";
    lines.push(
      `${date}  ${s.projectSlug}  [${s.action}/${s.mode}]  ${hunkCount} hunk(s), ${s.comments.length} comment(s)${noteFlag}  ${filePreview}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatBlockquote(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function formatInlineCode(text: string): string {
  const singleLine = text.replace(/\r?\n/g, " ");
  let maxBackticks = 0;
  const matches = singleLine.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const delimiter = "`".repeat(maxBackticks + 1);
  const needsPadding =
    singleLine.startsWith("`") ||
    singleLine.endsWith("`") ||
    (singleLine.startsWith(" ") &&
      singleLine.endsWith(" ") &&
      singleLine.trim().length > 0);
  return needsPadding
    ? `${delimiter} ${singleLine} ${delimiter}`
    : `${delimiter}${singleLine}${delimiter}`;
}

export function formatArchiveDigest(sessions: ArchiveSessionRecord[]): string {
  if (sessions.length === 0) {
    return "# Rovancs Session Archive Digest\n\nNo archived sessions matched.\n";
  }

  const projects = [...new Set(sessions.map((s) => s.projectSlug))];
  const totalHunks = sessions.reduce(
    (sum, s) => sum + s.edits.reduce((h, e) => h + e.hunks.length, 0),
    0,
  );
  const totalComments = sessions.reduce((sum, s) => sum + s.comments.length, 0);

  const lines: string[] = [];
  lines.push("# Rovancs Session Archive Digest");
  lines.push(
    `Sessions: ${sessions.length} | Projects: ${projects.join(", ")} | Edit hunks: ${totalHunks} | Comments: ${totalComments}`,
  );
  lines.push("");

  // Show oldest -> newest inside digest so progression over time is natural to read
  const chronological = [...sessions].reverse();

  for (const s of chronological) {
    const date = s.timestamp.slice(0, 16).replace("T", " ");
    const branchInfo = s.git?.branch ? ` · ${s.git.branch}` : "";
    lines.push(`## ${date} · ${s.projectSlug}${branchInfo} (\`${s.action}\`, ${s.mode})`);
    if (s.generalNote) {
      lines.push(`**General note:** ${s.generalNote}`);
      lines.push("");
    }

    const allFiles = new Set<string>([
      ...s.edits.map((e) => e.path),
      ...s.comments.map((c) => c.filePath),
    ]);

    for (const filePath of allFiles) {
      const edit = s.edits.find((e) => e.path === filePath);
      const fileComments = s.comments.filter((c) => c.filePath === filePath);
      const stats = edit ? ` (+${edit.additions} / -${edit.deletions})` : "";
      lines.push(`### \`${filePath}\`${stats}`);
      lines.push("");

      if (edit && edit.hunks.length > 0) {
        for (let i = 0; i < edit.hunks.length; i++) {
          const h = edit.hunks[i];
          const range =
            h.newLines <= 1
              ? `L${h.newStart}`
              : `L${h.newStart}–L${h.newStart + h.newLines - 1}`;
          lines.push(`**Edit hunk ${i + 1} (${range}):**`);
          if (h.contextBefore.trim()) {
            lines.push(`Context before: ${formatInlineCode(h.contextBefore.split("\n").slice(-2).join(" "))}`);
          }
          if (h.before) {
            lines.push("Before:");
            lines.push(formatBlockquote(h.before));
          }
          if (h.after) {
            lines.push("After:");
            lines.push(formatBlockquote(h.after));
          }
          if (h.contextAfter.trim()) {
            lines.push(`Context after: ${formatInlineCode(h.contextAfter.split("\n").slice(0, 2).join(" "))}`);
          }
          lines.push("");
        }
      }

      if (fileComments.length > 0) {
        lines.push("**Comments:**");
        for (const c of fileComments) {
          const range =
            c.anchor.endLine <= c.anchor.startLine
              ? `L${c.anchor.startLine}`
              : `L${c.anchor.startLine}–L${c.anchor.endLine}`;
          const side = c.anchor.side ? ` [${c.anchor.side}]` : "";
          const quotePart = c.anchor.quote
            ? ` on ${formatInlineCode(c.anchor.quote)}`
            : "";
          lines.push(`- **${range}${side}**${quotePart}: ${c.body}`);
        }
        lines.push("");
      }
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function extractTrainingPairs(
  sessions: ArchiveSessionRecord[],
): ArchiveTrainingRecord[] {
  const records: ArchiveTrainingRecord[] = [];
  const chronological = [...sessions].reverse();

  for (const s of chronological) {
    for (const edit of s.edits) {
      for (const hunk of edit.hunks) {
        records.push({
          type: "edit",
          schemaVersion: 1,
          sessionId: s.sessionId,
          timestamp: s.timestamp,
          project: s.projectSlug,
          action: s.action,
          filePath: edit.path,
          extension: edit.extension,
          oldStart: hunk.oldStart,
          newStart: hunk.newStart,
          contextBefore: hunk.contextBefore,
          rejected: hunk.before,
          chosen: hunk.after,
          contextAfter: hunk.contextAfter,
        });
      }
    }

    for (const c of s.comments) {
      records.push({
        type: "comment",
        schemaVersion: 1,
        sessionId: s.sessionId,
        timestamp: s.timestamp,
        project: s.projectSlug,
        action: s.action,
        filePath: c.filePath,
        extension: c.extension,
        anchorKind: c.anchor.kind,
        startLine: c.anchor.startLine,
        endLine: c.anchor.endLine,
        side: c.anchor.side ?? null,
        quote: c.anchor.quote,
        contextBefore: c.anchor.contextBefore ?? "",
        contextAfter: c.anchor.contextAfter ?? "",
        comment: c.body,
      });
    }

    if (s.generalNote) {
      records.push({
        type: "note",
        schemaVersion: 1,
        sessionId: s.sessionId,
        timestamp: s.timestamp,
        project: s.projectSlug,
        action: s.action,
        note: s.generalNote,
      });
    }
  }

  return records;
}
