#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionMode } from "../shared/types.js";
import { detectGitTopLevel } from "./history.js";
import { startMcpServer } from "./mcp.js";
import { startSessionServer } from "./server.js";

interface ParsedCli {
  command: "edit" | "review" | "mcp" | "install-skill" | "help" | "version";
  files: string[];
  cwd?: string;
  fromRev?: string;
  toRev?: string;
  port?: number;
  dest?: string;
  project: boolean;
  openBrowser: boolean;
  json: boolean;
  noWrite: boolean;
}

const HELP_TEXT = `rovancs — collaborative browser editor & diff reviewer for plain-text files

Usage:
  rovancs [files...]                Open files in edit mode
  rovancs edit [files...]           Open files in edit mode
  rovancs review [files...]         Open diff review mode
  rovancs mcp                       Start the MCP stdio server
  rovancs install-skill [options]   Install the bundled agent skill

Options:
  --cwd <dir>         Workspace root directory (inferred automatically if omitted)
  --from <rev>        Base revision for review mode (alias: --base)
  --base <rev>        Alias for --from
  --to <rev>          Target revision for review mode (default: working)
  --port <n>          Port to listen on (default: ephemeral)
  --no-open           Do not automatically open the browser
  --no-write          Do not write edits to disk on finish
  --json              Print full JSON SessionResult to stdout
  -h, --help          Show this help message
  -v, --version       Show version

Install-skill options:
  --dest <dir>        Parent directory to install into (<dir>/rovancs)
  --project           Install into <cwd>/.agents/skills/rovancs instead of ~/.agents/skills/rovancs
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
  return "0.1.0";
}

function parseArgs(argv: string[]): ParsedCli {
  const args = [...argv];
  let command: ParsedCli["command"] = "edit";
  let commandSet = false;
  const files: string[] = [];
  let cwd: string | undefined;
  let fromRev: string | undefined;
  let toRev: string | undefined;
  let port: number | undefined;
  let dest: string | undefined;
  let project = false;
  let openBrowser = true;
  let json = false;
  let noWrite = false;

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
        project: false,
        openBrowser: false,
        json: false,
        noWrite: false,
      };
    }
    if (arg === "-v" || arg === "--version") {
      return {
        command: "version",
        files: [],
        project: false,
        openBrowser: false,
        json: false,
        noWrite: false,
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

    if (arg === "--no-open") {
      openBrowser = false;
      continue;
    }
    if (arg === "--no-write") {
      noWrite = true;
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
      (arg === "edit" || arg === "review" || arg === "mcp" || arg === "install-skill")
    ) {
      command = arg;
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
    port,
    dest,
    project,
    openBrowser,
    json,
    noWrite,
  };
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

  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  await fs.cp(sourceDir, targetDir, { recursive: true, force: true });
  process.stdout.write(`Installed rovancs skill to ${targetDir}\n`);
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

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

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

  const mode: SessionMode = parsed.command;
  const baseCwd = parsed.cwd ? path.resolve(parsed.cwd) : process.cwd();
  const resolvedFiles = parsed.files.map((f) => path.resolve(baseCwd, f));
  const workspaceRoot = await resolveWorkspaceRoot(parsed.cwd, resolvedFiles);
  const filteredFiles = await filterTargetFiles(workspaceRoot, resolvedFiles);

  const running = await startSessionServer({
    workspaceRoot,
    mode,
    files: filteredFiles.length > 0 ? filteredFiles : undefined,
    fromRev: parsed.fromRev,
    toRev: parsed.toRev,
    port: parsed.port,
    openBrowser: parsed.openBrowser,
    noWrite: parsed.noWrite,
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
