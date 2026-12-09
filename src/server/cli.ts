#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommentRepliesMap, SessionMode } from "../shared/types.js";
import {
  extractTrainingPairs,
  formatArchiveDigest,
  formatArchiveList,
  formatArchiveStatus,
  getArchiveStatus,
  loadArchiveSessions,
  parseSinceDuration,
  readRovancsConfig,
  resolveArchiveRoot,
  writeRovancsConfig,
} from "./archive.js";
import { detectGitTopLevel } from "./history.js";
import { startMcpServer } from "./mcp.js";
import { CommentRepliesSchema } from "./replySites.js";
import { startSessionServer } from "./server.js";
import {
  formatThemeGuide,
  formatThemeStatus,
  getThemeStatus,
  initCustomThemeFile,
  resetCustomThemeFile,
  resolveThemePath,
} from "./theme.js";

interface ParsedCli {
  command:
    | "edit"
    | "review"
    | "resume"
    | "mcp"
    | "install-skill"
    | "setup"
    | "help"
    | "version";
  files: string[];
  cwd?: string;
  fromRev?: string;
  toRev?: string;
  fromSession?: string;
  replies?: string;
  resume: boolean;
  port?: number;
  dest?: string;
  project: boolean;
  pi: boolean;
  claude: boolean;
  cursor: boolean;
  openBrowser: boolean;
  json: boolean;
  noWrite: boolean;
  noArchive: boolean;
}

const HELP_TEXT = `rovancs — collaborative browser editor & diff reviewer for plain-text files

Usage:
  rovancs [files...]                Open files in edit mode
  rovancs edit [files...]           Open files in edit mode
  rovancs review [files...]         Open diff review mode
  rovancs resume                    Resume the last paused session in this workspace
  rovancs archive <subcommand>      Inspect, digest, or export archived sessions
  rovancs theme <subcommand>        Inspect, initialize, or reset custom theme CSS
  rovancs setup [options]           Install skill + configure MCP for detected agents
  rovancs mcp                       Start the MCP stdio server
  rovancs install-skill [options]   Install the bundled agent skill only

Options:
  --cwd <dir>         Workspace root directory (inferred automatically if omitted)
  --from <rev>        Base revision for review mode (alias: --base)
  --base <rev>        Alias for --from
  --to <rev>          Target revision for review mode (default: working)
  --from-session <id|latest>
                      Base review diff on a prior rovancs session snapshot
  --replies <json|@path>
                      JSON object mapping prior comment IDs (e.g. c1) to replies
                      (string or {"reply": "...", "match": {...}, "locations": [...]})
  --resume            Resume the last paused session for this workspace
  --port <n>          Port to listen on (default: ephemeral)
  --no-open           Do not automatically open the browser
  --no-write          Do not write edits to disk on finish
  --no-archive        Do not archive this session
  --json              Print full JSON SessionResult to stdout
  -h, --help          Show this help message
  -v, --version       Show version

Archive subcommands (run 'rovancs archive --help' for all options):
  rovancs archive status            Show archive location, state, and counts
  rovancs archive path              Print archive root directory
  rovancs archive enable | disable  Toggle automatic local session archiving
  rovancs archive list              List recent archived sessions
  rovancs archive digest            Markdown digest of edits & comments for rule mining
  rovancs archive export            Export JSONL sessions or flattened edit/comment pairs

Theme subcommands (run 'rovancs theme --help' for details):
  rovancs theme status              Show active theme.css path and status
  rovancs theme path                Print resolved theme.css path
  rovancs theme init [--force]      Create commented starter theme.css template
  rovancs theme guide               Print CSS token & selector reference
  rovancs theme reset               Remove custom theme.css

Setup & install-skill options:
  --pi                Configure Pi MCP (~/.pi/agent/mcp.json)
  --claude            Configure Claude Code MCP (~/.claude.json)
  --cursor            Configure Cursor MCP (~/.cursor/mcp.json)
  --dest <dir>        Parent directory for skill install (<dir>/rovancs)
  --project           Install skill into <cwd>/.agents/skills/rovancs
`;

const ARCHIVE_HELP_TEXT = `rovancs archive — inspect, digest, and export local session history

Usage:
  rovancs archive status
  rovancs archive path
  rovancs archive enable
  rovancs archive disable
  rovancs archive list [filters]
  rovancs archive digest [filters]
  rovancs archive export [--format jsonl|pairs] [filters]

Filters:
  --project <slug|.>    Filter to one project slug, name, or '.' for current workspace
  --ext <.tex,.md>      Filter to file extension(s) (repeatable or comma-separated)
  --since <dur|date>    Only sessions since e.g. 7d, 24h, 4w, or 2026-11-01
  --action <kind>       Filter by action: finish | save_only
  --limit <n>           Maximum number of most-recent sessions (default: 30 for list/digest)
  --format <fmt>        Export format: jsonl (default) | pairs
  -h, --help            Show this help message
`;

const THEME_HELP_TEXT = `rovancs theme — inspect, initialize, or reset custom theme CSS

Usage:
  rovancs theme [status]
  rovancs theme path
  rovancs theme init [--force]
  rovancs theme guide
  rovancs theme reset

Options:
  --force         Overwrite existing theme.css (for 'init')
  -h, --help      Show this help message

Environment:
  ROVANCS_THEME   Override the custom theme.css file path
`;

async function readPackageVersion(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../package.json"),
    path.resolve(here, "../package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = await fs.readFile(candidate, "utf8");
      const parsed = JSON.parse(raw) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      // try next
    }
  }
  return "0.2.0";
}

function parseArgs(argv: string[]): ParsedCli {
  const args = [...argv];
  let command: ParsedCli["command"] = "edit";
  let commandSet = false;
  const files: string[] = [];
  let cwd: string | undefined;
  let fromRev: string | undefined;
  let toRev: string | undefined;
  let fromSession: string | undefined;
  let replies: string | undefined;
  let port: number | undefined;
  let dest: string | undefined;
  let project = false;
  let pi = false;
  let claude = false;
  let cursor = false;
  let resume = false;
  let openBrowser = true;
  let json = false;
  let noWrite = false;
  let noArchive = false;

  const takeValue = (flag: string, idx: number): string => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      return {
        command: "help",
        files: [],
        resume: false,
        project: false,
        pi: false,
        claude: false,
        cursor: false,
        openBrowser: false,
        json: false,
        noWrite: false,
        noArchive: false,
      };
    }
    if (arg === "-v" || arg === "--version") {
      return {
        command: "version",
        files: [],
        resume: false,
        project: false,
        pi: false,
        claude: false,
        cursor: false,
        openBrowser: false,
        json: false,
        noWrite: false,
        noArchive: false,
      };
    }

    if (arg === "--") {
      files.push(...args.slice(i + 1));
      break;
    }

    if (arg === "--cwd") {
      cwd = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      cwd = arg.slice("--cwd=".length);
      continue;
    }

    if (arg === "--from" || arg === "--base") {
      fromRev = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--from=")) {
      fromRev = arg.slice("--from=".length);
      continue;
    }
    if (arg.startsWith("--base=")) {
      fromRev = arg.slice("--base=".length);
      continue;
    }

    if (arg === "--to") {
      toRev = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--to=")) {
      toRev = arg.slice("--to=".length);
      continue;
    }

    if (arg === "--from-session") {
      const val = takeValue(arg, i).trim();
      if (!val) {
        throw new Error("Missing value for --from-session");
      }
      fromSession = val;
      i++;
      continue;
    }
    if (arg.startsWith("--from-session=")) {
      const val = arg.slice("--from-session=".length).trim();
      if (!val) {
        throw new Error("Missing value for --from-session");
      }
      fromSession = val;
      continue;
    }

    if (arg === "--replies") {
      const val = takeValue(arg, i).trim();
      if (!val) {
        throw new Error("Missing value for --replies");
      }
      replies = val;
      i++;
      continue;
    }
    if (arg.startsWith("--replies=")) {
      const val = arg.slice("--replies=".length).trim();
      if (!val) {
        throw new Error("Missing value for --replies");
      }
      replies = val;
      continue;
    }

    if (arg === "--port") {
      const rawPort = takeValue(arg, i);
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid port number: ${rawPort}`);
      }
      port = parsedPort;
      i++;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const rawPort = arg.slice("--port=".length);
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid port number: ${rawPort}`);
      }
      port = parsedPort;
      continue;
    }

    if (arg === "--dest") {
      dest = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--dest=")) {
      dest = arg.slice("--dest=".length);
      continue;
    }
    if (arg === "--project") {
      project = true;
      continue;
    }
    if (arg === "--pi") {
      pi = true;
      continue;
    }
    if (arg === "--claude") {
      claude = true;
      continue;
    }
    if (arg === "--cursor") {
      cursor = true;
      continue;
    }

    if (arg === "--resume") {
      resume = true;
      continue;
    }
    if (arg === "--no-open") {
      openBrowser = false;
      continue;
    }
    if (arg === "--no-write") {
      noWrite = true;
      continue;
    }
    if (arg === "--no-archive") {
      noArchive = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (
      !commandSet &&
      files.length === 0 &&
      (arg === "edit" ||
        arg === "review" ||
        arg === "resume" ||
        arg === "mcp" ||
        arg === "install-skill" ||
        arg === "setup")
    ) {
      command = arg;
      if (arg === "resume") {
        resume = true;
      }
      commandSet = true;
      continue;
    }

    commandSet = true;
    files.push(arg);
  }

  return {
    command,
    files,
    cwd,
    fromRev,
    toRev,
    fromSession,
    replies,
    resume,
    port,
    dest,
    project,
    pi,
    claude,
    cursor,
    openBrowser,
    json,
    noWrite,
    noArchive,
  };
}

async function runArchiveCommand(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(ARCHIVE_HELP_TEXT);
    return;
  }

  const subcommand = argv[0]!;
  const rest = argv.slice(1);

  let project: string | undefined;
  const extensions: string[] = [];
  let sinceRaw: string | undefined;
  let action: "finish" | "save_only" | undefined;
  let limit: number | undefined;
  let format: "jsonl" | "pairs" = "jsonl";

  const takeValue = (flag: string, idx: number): string => {
    const val = rest[idx + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--project") {
      project = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--project=")) {
      project = arg.slice("--project=".length);
      continue;
    }
    if (arg === "--ext") {
      const val = takeValue(arg, i);
      extensions.push(...val.split(","));
      i++;
      continue;
    }
    if (arg.startsWith("--ext=")) {
      extensions.push(...arg.slice("--ext=".length).split(","));
      continue;
    }
    if (arg === "--since") {
      sinceRaw = takeValue(arg, i);
      i++;
      continue;
    }
    if (arg.startsWith("--since=")) {
      sinceRaw = arg.slice("--since=".length);
      continue;
    }
    if (arg === "--action") {
      const val = takeValue(arg, i);
      if (val !== "finish" && val !== "save_only") {
        throw new Error(`Invalid --action "${val}". Expected "finish" or "save_only".`);
      }
      action = val;
      i++;
      continue;
    }
    if (arg.startsWith("--action=")) {
      const val = arg.slice("--action=".length);
      if (val !== "finish" && val !== "save_only") {
        throw new Error(`Invalid --action "${val}". Expected "finish" or "save_only".`);
      }
      action = val;
      continue;
    }
    if (arg === "--limit") {
      const rawLimit = takeValue(arg, i);
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw new Error(`Invalid --limit value: ${rawLimit}`);
      }
      limit = parsedLimit;
      i++;
      continue;
    }
    if (arg.startsWith("--limit=")) {
      const rawLimit = arg.slice("--limit=".length);
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw new Error(`Invalid --limit value: ${rawLimit}`);
      }
      limit = parsedLimit;
      continue;
    }
    if (arg === "--format") {
      const val = takeValue(arg, i);
      if (val !== "jsonl" && val !== "pairs") {
        throw new Error(`Invalid --format "${val}". Expected "jsonl" or "pairs".`);
      }
      format = val;
      i++;
      continue;
    }
    if (arg.startsWith("--format=")) {
      const val = arg.slice("--format=".length);
      if (val !== "jsonl" && val !== "pairs") {
        throw new Error(`Invalid --format "${val}". Expected "jsonl" or "pairs".`);
      }
      format = val;
      continue;
    }
    throw new Error(`Unknown archive option: ${arg}`);
  }

  if (subcommand === "status") {
    const status = await getArchiveStatus();
    process.stdout.write(formatArchiveStatus(status));
    return;
  }

  if (subcommand === "path") {
    const config = await readRovancsConfig();
    process.stdout.write(`${resolveArchiveRoot(config)}\n`);
    return;
  }

  if (subcommand === "enable" || subcommand === "disable") {
    const config = await readRovancsConfig();
    const enabled = subcommand === "enable";
    await writeRovancsConfig({
      ...config,
      archive: { ...config.archive, enabled },
    });
    const archiveRoot = resolveArchiveRoot(config);
    process.stdout.write(
      `Session archive ${enabled ? "enabled" : "disabled"} (${archiveRoot})\n`,
    );
    return;
  }

  const since = sinceRaw ? parseSinceDuration(sinceRaw) : undefined;

  if (subcommand === "list") {
    const sessions = await loadArchiveSessions({
      project,
      extensions,
      since,
      action,
      limit: limit ?? 30,
    });
    process.stdout.write(formatArchiveList(sessions));
    return;
  }

  if (subcommand === "digest") {
    const sessions = await loadArchiveSessions({
      project,
      extensions,
      since,
      action,
      limit: limit ?? 30,
    });
    process.stdout.write(formatArchiveDigest(sessions));
    return;
  }

  if (subcommand === "export") {
    const sessions = await loadArchiveSessions({
      project,
      extensions,
      since,
      action,
      limit,
    });
    if (format === "pairs") {
      const pairs = extractTrainingPairs(sessions);
      for (const rec of pairs) {
        process.stdout.write(`${JSON.stringify(rec)}\n`);
      }
    } else {
      for (const rec of [...sessions].reverse()) {
        process.stdout.write(`${JSON.stringify(rec)}\n`);
      }
    }
    return;
  }

  throw new Error(
    `Unknown archive subcommand "${subcommand}". Run 'rovancs archive --help' for usage.`,
  );
}

async function runThemeCommand(argv: string[]): Promise<void> {
  if (argv.includes("-h") || argv.includes("--help") || argv[0] === "help") {
    process.stdout.write(THEME_HELP_TEXT);
    return;
  }

  const subcommand = argv[0] ?? "status";
  const rest = argv.slice(1);

  if (subcommand === "status") {
    if (rest.length > 0) {
      throw new Error(`Unknown theme option: ${rest[0]}`);
    }
    const status = await getThemeStatus();
    process.stdout.write(formatThemeStatus(status));
    return;
  }

  if (subcommand === "path") {
    if (rest.length > 0) {
      throw new Error(`Unknown theme option: ${rest[0]}`);
    }
    process.stdout.write(`${resolveThemePath()}\n`);
    return;
  }

  if (subcommand === "init") {
    let force = false;
    for (const arg of rest) {
      if (arg === "--force" || arg === "-f") {
        force = true;
        continue;
      }
      throw new Error(`Unknown theme option: ${arg}`);
    }
    const result = await initCustomThemeFile({ force });
    if (result.created) {
      process.stdout.write(
        `${force ? "Wrote" : "Created"} starter theme at ${result.path}\nEdit it and refresh your browser to apply changes.\n`,
      );
    } else {
      process.stdout.write(
        `Theme file already exists at ${result.path}. Use --force to overwrite.\n`,
      );
    }
    return;
  }

  if (subcommand === "guide") {
    if (rest.length > 0) {
      throw new Error(`Unknown theme option: ${rest[0]}`);
    }
    const status = await getThemeStatus();
    process.stdout.write(formatThemeGuide(status));
    return;
  }

  if (subcommand === "reset") {
    if (rest.length > 0) {
      throw new Error(`Unknown theme option: ${rest[0]}`);
    }
    const result = await resetCustomThemeFile();
    if (result.removed) {
      process.stdout.write(`Removed custom theme at ${result.path}\n`);
    } else {
      process.stdout.write(`No custom theme file existed at ${result.path}\n`);
    }
    return;
  }

  throw new Error(
    `Unknown theme subcommand "${subcommand}". Run 'rovancs theme --help' for usage.`,
  );
}

async function resolveBundledSkillDir(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "../../skills/rovancs");
  await fs.access(path.join(candidate, "SKILL.md"));
  return candidate;
}

async function runInstallSkill(parsed: ParsedCli): Promise<void> {
  const sourceDir = await resolveBundledSkillDir();
  const baseCwd = parsed.cwd ? path.resolve(parsed.cwd) : process.cwd();

  let targetDir: string;
  if (parsed.dest) {
    targetDir = path.join(path.resolve(baseCwd, parsed.dest), "rovancs");
  } else if (parsed.project) {
    targetDir = path.join(baseCwd, ".agents", "skills", "rovancs");
  } else {
    targetDir = path.join(os.homedir(), ".agents", "skills", "rovancs");
  }

  const existingStat = await fs.lstat(targetDir).catch(() => null);
  if (existingStat?.isSymbolicLink()) {
    const existingReal = await fs.realpath(targetDir).catch(() => null);
    const sourceReal = await fs.realpath(sourceDir).catch(() => sourceDir);
    if (existingReal === sourceReal) {
      process.stdout.write(`Skill already linked at ${targetDir}\n`);
      return;
    }
    await fs.unlink(targetDir);
  }

  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  await fs.cp(sourceDir, targetDir, { recursive: true, force: true });
  process.stdout.write(`Installed rovancs skill to ${targetDir}\n`);
}

async function isBinaryOnPath(binName: string): Promise<boolean> {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    try {
      await fs.access(candidate);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

async function upsertMcpServerInJsonFile(
  configPath: string,
  entry: Record<string, unknown>,
): Promise<void> {
  let root: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object in ${configPath}`);
    }
    root = parsed as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }

  const existingServers = root.mcpServers;
  const mcpServers: Record<string, unknown> =
    existingServers && typeof existingServers === "object" && !Array.isArray(existingServers)
      ? { ...(existingServers as Record<string, unknown>) }
      : {};

  mcpServers.rovancs = entry;
  root.mcpServers = mcpServers;

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

async function dirOrFileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function runSetup(parsed: ParsedCli): Promise<void> {
  await runInstallSkill(parsed);

  const onPath = await isBinaryOnPath("rovancs");
  const baseCommand = onPath
    ? { command: "rovancs", args: ["mcp"] }
    : { command: "npx", args: ["-y", "rovancs", "mcp"] };

  const home = os.homedir();
  const explicit = parsed.pi || parsed.claude || parsed.cursor;

  const wantPi =
    parsed.pi || (!explicit && (await dirOrFileExists(path.join(home, ".pi", "agent"))));
  const wantClaude =
    parsed.claude ||
    (!explicit &&
      ((await dirOrFileExists(path.join(home, ".claude.json"))) ||
        (await dirOrFileExists(path.join(home, ".claude")))));
  const wantCursor =
    parsed.cursor || (!explicit && (await dirOrFileExists(path.join(home, ".cursor"))));

  const configured: string[] = [];

  if (wantPi) {
    const piConfig = path.join(home, ".pi", "agent", "mcp.json");
    await upsertMcpServerInJsonFile(piConfig, {
      ...baseCommand,
      exposure: "direct",
      timeout: 86400,
      description:
        "Open plain-text files or git diffs in a local browser workspace for human editing and text-anchored comments",
    });
    configured.push(`Pi (${piConfig})`);
  }

  if (wantClaude) {
    const claudeConfig = path.join(home, ".claude.json");
    await upsertMcpServerInJsonFile(claudeConfig, baseCommand);
    configured.push(`Claude Code (${claudeConfig})`);
  }

  if (wantCursor) {
    const cursorConfig = path.join(home, ".cursor", "mcp.json");
    await upsertMcpServerInJsonFile(cursorConfig, baseCommand);
    configured.push(`Cursor (${cursorConfig})`);
  }

  if (configured.length > 0) {
    process.stdout.write(`Configured rovancs MCP server for: ${configured.join(", ")}\n`);
  } else {
    process.stdout.write(
      "No global Pi / Claude Code / Cursor config directory detected; pass --pi, --claude, or --cursor to create one explicitly.\n",
    );
  }
}

function isWithinDir(parentReal: string, childReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal + path.sep);
}

async function resolveWorkspaceRoot(
  explicitCwd: string | undefined,
  files: string[],
): Promise<string> {
  if (explicitCwd) {
    return fs.realpath(path.resolve(explicitCwd));
  }

  const cwdReal = await fs.realpath(process.cwd());
  const cwdGitTop = await detectGitTopLevel(cwdReal);

  if (files.length > 0) {
    const firstResolved = path.resolve(files[0]!);
    let firstReal: string;
    try {
      firstReal = await fs.realpath(firstResolved);
    } catch {
      const parentReal = await fs
        .realpath(path.dirname(firstResolved))
        .catch(() => path.dirname(firstResolved));
      firstReal = path.join(parentReal, path.basename(firstResolved));
    }

    // If the file/dir is outside cwd (and outside cwd's git root), infer workspace from it
    const baseScope = cwdGitTop ?? cwdReal;
    if (!isWithinDir(baseScope, firstReal)) {
      const fileGitTop = await detectGitTopLevel(firstResolved);
      if (fileGitTop) return fileGitTop;
      try {
        const stat = await fs.stat(firstResolved);
        return await fs.realpath(
          stat.isDirectory() ? firstResolved : path.dirname(firstResolved),
        );
      } catch {
        return path.dirname(firstReal);
      }
    }
  }

  if (cwdGitTop) return cwdGitTop;
  return cwdReal;
}

async function filterTargetFiles(
  workspaceRoot: string,
  resolvedFiles: string[],
): Promise<string[]> {
  if (resolvedFiles.length === 0) return [];
  const rootReal = await fs.realpath(workspaceRoot);
  const kept: string[] = [];
  for (const filePath of resolvedFiles) {
    let realTarget: string;
    try {
      realTarget = await fs.realpath(filePath);
    } catch {
      kept.push(filePath);
      continue;
    }
    if (realTarget === rootReal) {
      // Passing the workspace root directory itself (e.g. `rovancs .` or `rovancs /tmp/otherDir`)
      continue;
    }
    kept.push(filePath);
  }
  return kept;
}

const MAX_REPLIES_FILE_BYTES = 1024 * 1024; // 1 MiB

async function parseCommentRepliesArg(
  raw: string,
): Promise<CommentRepliesMap> {
  let jsonText: string;
  if (raw.startsWith("@")) {
    const filePath = raw.slice(1).trim();
    if (!filePath) {
      throw new Error("Missing file path after '@' in --replies");
    }
    const resolvedPath = path.resolve(process.cwd(), filePath);
    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`--replies file is not a regular file: ${resolvedPath}`);
    }
    if (stat.size > MAX_REPLIES_FILE_BYTES) {
      throw new Error(
        `--replies file exceeds ${MAX_REPLIES_FILE_BYTES} bytes: ${resolvedPath}`,
      );
    }
    jsonText = await fs.readFile(resolvedPath, "utf8");
  } else {
    jsonText = raw;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON for --replies: ${msg}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      'Invalid --replies value: expected a JSON object mapping comment IDs to strings or { reply, match?, locations? } objects (e.g. \'{"c1":"Fixed"}\')',
    );
  }

  const validated = CommentRepliesSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue?.path?.length ? ` at "${issue.path.join(".")}"` : "";
    throw new Error(
      `Invalid --replies value${where}: ${issue?.message ?? validated.error.message}`,
    );
  }
  return validated.data;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "archive") {
    await runArchiveCommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "theme") {
    await runThemeCommand(rawArgs.slice(1));
    return;
  }

  const parsed = parseArgs(rawArgs);

  if (parsed.command === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (parsed.command === "version") {
    const version = await readPackageVersion();
    process.stdout.write(`${version}\n`);
    return;
  }

  if (parsed.command === "mcp") {
    await startMcpServer();
    return;
  }

  if (parsed.command === "install-skill") {
    await runInstallSkill(parsed);
    return;
  }

  if (parsed.command === "setup") {
    await runSetup(parsed);
    return;
  }

  const mode: SessionMode = parsed.command === "review" ? "review" : "edit";
  const baseCwd = parsed.cwd ? path.resolve(parsed.cwd) : process.cwd();
  const resolvedFiles = parsed.files.map((f) => path.resolve(baseCwd, f));
  const workspaceRoot = await resolveWorkspaceRoot(parsed.cwd, resolvedFiles);
  const filteredFiles = await filterTargetFiles(workspaceRoot, resolvedFiles);
  const commentReplies = parsed.replies
    ? await parseCommentRepliesArg(parsed.replies)
    : undefined;

  const running = await startSessionServer({
    workspaceRoot,
    mode,
    files: filteredFiles.length > 0 ? filteredFiles : undefined,
    fromRev: parsed.fromRev,
    toRev: parsed.toRev,
    fromSession: parsed.fromSession,
    commentReplies,
    resume: parsed.resume,
    port: parsed.port,
    openBrowser: parsed.openBrowser,
    noWrite: parsed.noWrite,
    noArchive: parsed.noArchive,
    onListening: (url) => {
      console.error(`rovancs listening on ${url}`);
    },
  });

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`\nReceived ${signal}, closing rovancs session...`);
    void running.close().finally(() => {
      process.exit(130);
    });
  };

  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));

  const result = await running.resultPromise;
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(result.formattedReport);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`rovancs error: ${message}`);
  process.exit(1);
});
