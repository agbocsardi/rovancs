import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CommentRepliesMap, SessionResult } from "../shared/types.js";
import { detectGitTopLevel } from "./history.js";
import { CommentRepliesSchema } from "./replySites.js";
import { startSessionServer, type SessionOptions } from "./server.js";

const PROGRESS_HEARTBEAT_MS = 15_000;

function isWithinDir(parentReal: string, childReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal + path.sep);
}

function resolveInputFiles(
  explicitWorkspace: string | undefined,
  files: string[] | undefined,
): string[] {
  if (!files || files.length === 0) return [];
  const baseDir = explicitWorkspace ? path.resolve(explicitWorkspace) : process.cwd();
  return files.map((f) => path.resolve(baseDir, f));
}

async function inferWorkspaceRoot(
  explicitWorkspace: string | undefined,
  resolvedFiles: string[],
): Promise<string> {
  if (explicitWorkspace) {
    return fs.realpath(path.resolve(explicitWorkspace));
  }

  const cwdReal = await fs.realpath(process.cwd());
  const cwdGitTop = await detectGitTopLevel(cwdReal);

  if (resolvedFiles.length > 0) {
    const first = resolvedFiles[0]!;
    let firstReal: string;
    try {
      firstReal = await fs.realpath(first);
    } catch {
      const parentReal = await fs
        .realpath(path.dirname(first))
        .catch(() => path.dirname(first));
      firstReal = path.join(parentReal, path.basename(first));
    }

    const baseScope = cwdGitTop ?? cwdReal;
    if (!isWithinDir(baseScope, firstReal)) {
      const fileGitTop = await detectGitTopLevel(first);
      if (fileGitTop) return fileGitTop;
      try {
        const stat = await fs.stat(first);
        return await fs.realpath(stat.isDirectory() ? first : path.dirname(first));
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
    if (realTarget === rootReal) continue;
    kept.push(filePath);
  }
  return kept;
}

async function runManagedMcpSession(
  options: SessionOptions,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
): Promise<SessionResult> {
  if (extra.signal.aborted) {
    throw new Error("MCP request was cancelled before the session started");
  }

  const running = await startSessionServer(options);
  const progressToken = extra._meta?.progressToken;
  let step = 0;

  const sendHeartbeat = () => {
    if (progressToken === undefined || extra.signal.aborted) return;
    step += 1;
    void extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: step,
          message: `Waiting for user in rovancs (${running.url})`,
        },
      })
      .catch(() => {});
  };

  sendHeartbeat();
  const heartbeat =
    progressToken !== undefined
      ? setInterval(sendHeartbeat, PROGRESS_HEARTBEAT_MS)
      : null;
  heartbeat?.unref();

  const onAbort = () => {
    void running.close().catch(() => {});
  };
  const onStdioClose = () => {
    void running.close().catch(() => {});
  };

  extra.signal.addEventListener("abort", onAbort, { once: true });
  process.stdin.once("end", onStdioClose);
  process.stdin.once("close", onStdioClose);

  try {
    return await running.resultPromise;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    extra.signal.removeEventListener("abort", onAbort);
    process.stdin.removeListener("end", onStdioClose);
    process.stdin.removeListener("close", onStdioClose);
  }
}

async function readPackageVersion(): Promise<string> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = await fs.readFile(path.resolve(here, "../../package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version) return parsed.version;
  } catch {
    // fallback
  }
  return "0.2.0";
}

export async function startMcpServer(): Promise<void> {
  const version = await readPackageVersion();
  const server = new McpServer(
    {
      name: "rovancs",
      version,
    },
    {
      instructions:
        "Local browser UI for collaborative text editing, anchored comments, and diff review.",
    },
  );

  server.registerTool(
    "rovancs_open",
    {
      title: "Open files in Rovancs",
      description:
        "Open files in browser for direct user edits & anchored comments. Blocks until Send/Done/Pause/Cancel; writes approved edits and returns report.",
      inputSchema: {
        files: z.array(z.string()).optional().describe("File paths to open."),
        workspace: z.string().optional().describe("Workspace root dir."),
        resume: z.boolean().optional().describe("Resume last paused session."),
        openBrowser: z.boolean().optional().describe("Auto-open browser (default true)."),
      },
    },
    async ({ files, workspace, resume, openBrowser }, extra) => {
      try {
        const resolvedFiles = resolveInputFiles(workspace, files);
        const workspaceRoot = await inferWorkspaceRoot(workspace, resolvedFiles);
        const filteredFiles = await filterTargetFiles(workspaceRoot, resolvedFiles);
        const result = await runManagedMcpSession(
          {
            workspaceRoot,
            mode: "edit",
            files: filteredFiles.length > 0 ? filteredFiles : undefined,
            resume: Boolean(resume),
            openBrowser: openBrowser ?? true,
            onListening: (url) => {
              console.error(`[rovancs] edit session listening at ${url}`);
            },
          },
          extra,
        );

        return {
          content: [
            {
              type: "text",
              text: result.formattedReport,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `rovancs_open failed: ${message}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "rovancs_review",
    {
      title: "Review diff in Rovancs",
      description:
        "Review git/snapshot diffs in browser with anchored comments & edits. Use fromSession for single-turn diffs. Blocks until Send/Done/Pause/Cancel.",
      inputSchema: {
        workspace: z.string().optional().describe("Workspace root dir."),
        fromRev: z
          .string()
          .optional()
          .describe("Base rev (commit, HEAD, staged, EMPTY, snapshot:<id>)."),
        toRev: z.string().optional().describe("Target rev (default working)."),
        fromSession: z
          .string()
          .optional()
          .describe('Prior "Session:" ID or "latest" for single-turn diff.'),
        commentReplies: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Map "c1"→"note", or {reply, match?:{removed?,added?,regex?,caseSensitive?,files?}, locations?:[{file,line,endLine?,quote?,side?}]} for multi-site stepping.',
          ),
        resume: z.boolean().optional().describe("Resume last paused session."),
        files: z.array(z.string()).optional().describe("File paths to focus."),
        openBrowser: z.boolean().optional().describe("Auto-open browser (default true)."),
      },
    },
    async (
      {
        workspace,
        fromRev,
        toRev,
        fromSession,
        commentReplies,
        resume,
        files,
        openBrowser,
      },
      extra,
    ) => {
      try {
        let parsedReplies: CommentRepliesMap | undefined;
        if (commentReplies !== undefined) {
          const checked = CommentRepliesSchema.safeParse(commentReplies);
          if (!checked.success) {
            const detail = checked.error.issues
              .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
              .join("; ");
            throw new Error(`Invalid commentReplies: ${detail}`);
          }
          parsedReplies = checked.data;
        }
        const resolvedFiles = resolveInputFiles(workspace, files);
        const workspaceRoot = await inferWorkspaceRoot(workspace, resolvedFiles);
        const filteredFiles = await filterTargetFiles(workspaceRoot, resolvedFiles);
        const result = await runManagedMcpSession(
          {
            workspaceRoot,
            mode: "review",
            files: filteredFiles.length > 0 ? filteredFiles : undefined,
            fromRev,
            toRev,
            fromSession,
            commentReplies: parsedReplies,
            resume: Boolean(resume),
            openBrowser: openBrowser ?? true,
            onListening: (url) => {
              console.error(`[rovancs] review session listening at ${url}`);
            },
          },
          extra,
        );

        return {
          content: [
            {
              type: "text",
              text: result.formattedReport,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `rovancs_review failed: ${message}`,
            },
          ],
        };
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[rovancs] MCP stdio server ready");
}
