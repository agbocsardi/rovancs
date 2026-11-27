import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { detectGitTopLevel } from "./history.js";
import { runSession } from "./server.js";

function resolveInputFiles(
  explicitWorkspace: string | undefined,
  files: string[] | undefined,
): string[] | undefined {
  if (!files || files.length === 0) return undefined;
  const baseDir = explicitWorkspace ? path.resolve(explicitWorkspace) : process.cwd();
  return files.map((f) => path.resolve(baseDir, f));
}

async function inferWorkspaceRoot(
  explicitWorkspace: string | undefined,
  resolvedFiles: string[] | undefined,
): Promise<string> {
  if (explicitWorkspace) {
    return fs.realpath(path.resolve(explicitWorkspace));
  }

  if (resolvedFiles && resolvedFiles.length > 0) {
    const first = resolvedFiles[0]!;
    const gitTop = await detectGitTopLevel(first);
    if (gitTop) return gitTop;
    try {
      const stat = await fs.stat(first);
      return await fs.realpath(stat.isDirectory() ? first : path.dirname(first));
    } catch {
      return await fs.realpath(path.dirname(first)).catch(() => process.cwd());
    }
  }

  const cwdTop = await detectGitTopLevel(process.cwd());
  if (cwdTop) return cwdTop;
  return fs.realpath(process.cwd());
}

export async function startMcpServer(): Promise<void> {
  const server = new McpServer({
    name: "rovancs",
    version: "0.1.0",
  });

  server.registerTool(
    "rovancs_open",
    {
      title: "Open files in Rovancs",
      description:
        "Open one or more plain-text files in the browser for collaborative editing and text-anchored commenting. Blocks until the user clicks Save & Send to Agent, Save & Done (no follow-up agent edits needed), or Cancel, writes approved edits to disk, and returns a structured diff and anchored comments report.",
      inputSchema: {
        files: z
          .array(z.string())
          .optional()
          .describe("Optional file paths to open and focus in the editor."),
        workspace: z
          .string()
          .optional()
          .describe("Optional workspace root directory path."),
        openBrowser: z
          .boolean()
          .optional()
          .describe("Whether to automatically open the browser (default: true)."),
      },
    },
    async ({ files, workspace, openBrowser }) => {
      try {
        const resolvedFiles = resolveInputFiles(workspace, files);
        const workspaceRoot = await inferWorkspaceRoot(workspace, resolvedFiles);
        const result = await runSession({
          workspaceRoot,
          mode: "edit",
          files: resolvedFiles,
          openBrowser: openBrowser ?? true,
          onListening: (url) => {
            console.error(`[rovancs] edit session listening at ${url}`);
          },
        });

        return {
          content: [
            {
              type: "text",
              text: result.formattedReport,
            },
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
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
        "Open a diff review session over git commits or working tree changes where the user can anchor comments to diff lines and edit the current version. Blocks until the user finishes or cancels and returns a structured report.",
      inputSchema: {
        workspace: z
          .string()
          .optional()
          .describe("Optional workspace root directory path."),
        fromRev: z
          .string()
          .optional()
          .describe("Starting git revision (commit hash, HEAD, HEAD~1, staged, or EMPTY)."),
        toRev: z
          .string()
          .optional()
          .describe("Target git revision (default: working)."),
        files: z
          .array(z.string())
          .optional()
          .describe("Optional file paths to focus in the review."),
        openBrowser: z
          .boolean()
          .optional()
          .describe("Whether to automatically open the browser (default: true)."),
      },
    },
    async ({ workspace, fromRev, toRev, files, openBrowser }) => {
      try {
        const resolvedFiles = resolveInputFiles(workspace, files);
        const workspaceRoot = await inferWorkspaceRoot(workspace, resolvedFiles);
        const result = await runSession({
          workspaceRoot,
          mode: "review",
          files: resolvedFiles,
          fromRev,
          toRev,
          openBrowser: openBrowser ?? true,
          onListening: (url) => {
            console.error(`[rovancs] review session listening at ${url}`);
          },
        });

        return {
          content: [
            {
              type: "text",
              text: result.formattedReport,
            },
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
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
