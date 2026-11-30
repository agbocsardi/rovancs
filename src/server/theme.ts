import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultConfigDir } from "./archive.js";

const MAX_THEME_CSS_BYTES = 512 * 1024; // 512 KiB

const NO_THEME_CSS =
  "/* No custom rovancs theme configured. Run `rovancs theme init` to create one. */\n";

const ERROR_FALLBACK_CSS =
  "/* Custom rovancs theme could not be loaded. */\n";

const warnedThemePaths = new Set<string>();

function warnThemeOnce(themePath: string, reason: string): void {
  if (warnedThemePaths.has(themePath)) return;
  warnedThemePaths.add(themePath);
  console.error(
    `rovancs warning: could not load custom theme at ${themePath}: ${reason}`,
  );
}

export interface CustomThemeResult {
  path: string;
  exists: boolean;
  css: string;
}

export interface ThemeStatus {
  path: string;
  exists: boolean;
  bytes: number | null;
  source: "env" | "default";
}

export const STARTER_THEME_CSS = `/*
 * rovancs custom theme stylesheet
 *
 * Served live at /theme.css with Cache-Control: no-store.
 * Edits take effect immediately on browser refresh — no rebuild or restart needed.
 *
 * Uncomment any --tx-* custom properties below to override defaults for dark
 * and/or light mode. You can also write arbitrary CSS rules targeting UI
 * selectors such as .tx-topbar, .tx-sidebar, .tx-center, .tx-comment-card,
 * .tx-diff-container, or .cm-editor.
 */

html[data-theme="dark"] {
  /* Surfaces */
  /* --tx-bg: #111214; */
  /* --tx-bg-canvas: #0b0c0e; */
  /* --tx-bg-subtle: #16181b; */
  /* --tx-bg-elevated: #1c1e22; */
  /* --tx-bg-card: #181a1e; */
  /* --tx-hover: rgba(255, 255, 255, 0.05); */
  /* --tx-tree-selected: rgba(87, 194, 136, 0.14); */

  /* Ink */
  /* --tx-fg: #dcdde0; */
  /* --tx-fg-strong: #f4f5f7; */
  /* --tx-fg-muted: #9095a0; */
  /* --tx-fg-subtle: #626773; */

  /* Borders */
  /* --tx-border: #25282e; */
  /* --tx-border-subtle: #1d1f24; */

  /* Accent */
  /* --tx-accent: #57c288; */
  /* --tx-accent-hover: #6fd19c; */
  /* --tx-accent-fg: #071a10; */
  /* --tx-accent-soft: rgba(87, 194, 136, 0.14); */
  /* --tx-focus-ring: rgba(87, 194, 136, 0.36); */

  /* Semantic status */
  /* --tx-danger: #f87171; */
  /* --tx-danger-soft: rgba(248, 113, 113, 0.12); */
  /* --tx-success: #4ade80; */
  /* --tx-success-soft: rgba(74, 222, 128, 0.12); */
  /* --tx-success-ring: rgba(74, 222, 128, 0.16); */
  /* --tx-warning: #fbbf24; */

  /* Comment highlights */
  /* --tx-comment-bg: rgba(245, 189, 65, 0.14); */
  /* --tx-comment-border: rgba(245, 189, 65, 0.45); */
  /* --tx-comment-active-bg: rgba(245, 189, 65, 0.28); */
  /* --tx-comment-active-border: rgba(245, 189, 65, 0.85); */

  /* Editor */
  /* --tx-editor-active-line: rgba(255, 255, 255, 0.03); */
  /* --tx-editor-selection: rgba(87, 194, 136, 0.22); */

  /* Syntax highlighting */
  /* --tx-syn-heading: #72d4a0; */
  /* --tx-syn-comment: #737c77; */
  /* --tx-syn-keyword: #a7ce7c; */
  /* --tx-syn-string: #dfb074; */
  /* --tx-syn-number: #df8e78; */
  /* --tx-syn-meta: #6bc4bc; */

  /* Elevation */
  /* --tx-shadow-popover: 0 12px 32px rgba(0, 0, 0, 0.48), 0 0 0 1px var(--tx-border); */

  /* Typography */
  /* --tx-font-ui: "Newsreader Variable", "Newsreader", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; */
  /* --tx-font-editor: "iA Writer Mono", "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; */
  /* --tx-font-mono: "iA Writer Mono", "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; */
}

html[data-theme="light"] {
  /* Surfaces */
  /* --tx-bg: #faf9f6; */
  /* --tx-bg-canvas: #ece9e1; */
  /* --tx-bg-subtle: #f4f2ed; */
  /* --tx-bg-elevated: #ffffff; */
  /* --tx-bg-card: #ffffff; */
  /* --tx-hover: rgba(20, 26, 22, 0.045); */
  /* --tx-tree-selected: rgba(31, 111, 74, 0.12); */

  /* Ink */
  /* --tx-fg: #26272b; */
  /* --tx-fg-strong: #111215; */
  /* --tx-fg-muted: #646873; */
  /* --tx-fg-subtle: #989ca6; */

  /* Borders */
  /* --tx-border: #e5e2db; */
  /* --tx-border-subtle: #edeae3; */

  /* Accent */
  /* --tx-accent: #1f6f4a; */
  /* --tx-accent-hover: #175739; */
  /* --tx-accent-fg: #ffffff; */
  /* --tx-accent-soft: rgba(31, 111, 74, 0.11); */
  /* --tx-focus-ring: rgba(31, 111, 74, 0.28); */

  /* Semantic status */
  /* --tx-danger: #dc2626; */
  /* --tx-danger-soft: rgba(220, 38, 38, 0.1); */
  /* --tx-success: #15803d; */
  /* --tx-success-soft: rgba(21, 128, 61, 0.11); */
  /* --tx-success-ring: rgba(21, 128, 61, 0.16); */
  /* --tx-warning: #d97706; */

  /* Comment highlights */
  /* --tx-comment-bg: rgba(245, 158, 11, 0.14); */
  /* --tx-comment-border: rgba(217, 119, 6, 0.45); */
  /* --tx-comment-active-bg: rgba(245, 158, 11, 0.28); */
  /* --tx-comment-active-border: rgba(217, 119, 6, 0.85); */

  /* Editor */
  /* --tx-editor-active-line: rgba(20, 26, 22, 0.03); */
  /* --tx-editor-selection: rgba(31, 111, 74, 0.16); */

  /* Syntax highlighting */
  /* --tx-syn-heading: #1b6442; */
  /* --tx-syn-comment: #7d857f; */
  /* --tx-syn-keyword: #4d6b22; */
  /* --tx-syn-string: #8a5a19; */
  /* --tx-syn-number: #a8492e; */
  /* --tx-syn-meta: #1d6b66; */

  /* Elevation */
  /* --tx-shadow-popover: 0 12px 28px rgba(20, 26, 22, 0.12), 0 0 0 1px var(--tx-border); */

  /* Typography */
  /* --tx-font-ui: "Newsreader Variable", "Newsreader", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; */
  /* --tx-font-editor: "iA Writer Mono", "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; */
  /* --tx-font-mono: "iA Writer Mono", "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; */
}

/* Optional selector overrides (examples):
.tx-topbar { }
.tx-sidebar { }
.cm-editor { }
*/
`;

export const THEME_GUIDE_TEXT = `# rovancs Custom Theme Guide

Custom CSS is served live at /theme.css with Cache-Control: no-store.
Edits take effect on browser refresh — no rebuild or session restart required.
Override the file path with the ROVANCS_THEME environment variable.

## Theme Selectors
  html[data-theme="dark"]   Dark mode overrides
  html[data-theme="light"]  Light mode overrides

## CSS Custom Properties (--tx-*)
  Surfaces:  --tx-bg, --tx-bg-canvas, --tx-bg-subtle, --tx-bg-elevated,
             --tx-bg-card, --tx-hover, --tx-tree-selected
  Ink:       --tx-fg, --tx-fg-strong, --tx-fg-muted, --tx-fg-subtle
  Borders:   --tx-border, --tx-border-subtle, --tx-shadow-popover
  Accent:    --tx-accent, --tx-accent-hover, --tx-accent-fg, --tx-accent-soft,
             --tx-focus-ring
  Status:    --tx-danger, --tx-danger-soft, --tx-success, --tx-success-soft,
             --tx-success-ring, --tx-warning
  Comments:  --tx-comment-bg, --tx-comment-border, --tx-comment-active-bg,
             --tx-comment-active-border
  Editor:    --tx-editor-active-line, --tx-editor-selection
  Syntax:    --tx-syn-heading, --tx-syn-comment, --tx-syn-keyword,
             --tx-syn-string, --tx-syn-number, --tx-syn-meta
  Fonts:     --tx-font-ui, --tx-font-editor, --tx-font-mono

## Common Layout & Component Selectors
  .tx-topbar, .tx-sidebar, .tx-sidebar-left, .tx-sidebar-right,
  .tx-center, .tx-pane-toolbar, .tx-comment-card, .tx-diff-container,
  .cm-editor, .cm-content, .cm-gutters

## Commands
  rovancs theme init [--force]   Write commented starter template
  rovancs theme path             Print resolved theme.css path
  rovancs theme status           Show active path and file status
  rovancs theme reset            Delete custom theme.css
`;

export function resolveThemePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ROVANCS_THEME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getDefaultConfigDir(), "theme.css");
}

export async function readCustomThemeCss(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CustomThemeResult> {
  const themePath = resolveThemePath(env);
  let handle: fs.FileHandle | undefined;
  try {
    const nonBlockFlag =
      typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
    handle = await fs.open(themePath, fsConstants.O_RDONLY | nonBlockFlag);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      warnThemeOnce(themePath, "path is not a regular file");
      return { path: themePath, exists: false, css: ERROR_FALLBACK_CSS };
    }
    if (stat.size > MAX_THEME_CSS_BYTES) {
      warnThemeOnce(
        themePath,
        `file exceeds ${MAX_THEME_CSS_BYTES} bytes (${stat.size} bytes)`,
      );
      return { path: themePath, exists: true, css: ERROR_FALLBACK_CSS };
    }
    // Bounded read (cap + 1 byte) so a file growing after stat() cannot cause unbounded allocation
    const maxRead = MAX_THEME_CSS_BYTES + 1;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxRead));
    while (totalBytes < maxRead) {
      const remaining = maxRead - totalBytes;
      const { bytesRead } = await handle.read(
        chunkBuf,
        0,
        Math.min(chunkBuf.length, remaining),
        null,
      );
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_THEME_CSS_BYTES) {
      warnThemeOnce(
        themePath,
        `file exceeds ${MAX_THEME_CSS_BYTES} bytes (>${MAX_THEME_CSS_BYTES} bytes)`,
      );
      return { path: themePath, exists: true, css: ERROR_FALLBACK_CSS };
    }
    warnedThemePaths.delete(themePath);
    return {
      path: themePath,
      exists: true,
      css: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      warnedThemePaths.delete(themePath);
      return { path: themePath, exists: false, css: NO_THEME_CSS };
    }
    const message = err instanceof Error ? err.message : String(err);
    warnThemeOnce(themePath, message);
    return { path: themePath, exists: false, css: ERROR_FALLBACK_CSS };
  } finally {
    await handle?.close();
  }
}

export async function initCustomThemeFile(options?: {
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ path: string; created: boolean }> {
  const themePath = resolveThemePath(options?.env);
  const force = Boolean(options?.force);

  await fs.mkdir(path.dirname(themePath), { recursive: true, mode: 0o700 });

  if (!force) {
    try {
      await fs.writeFile(themePath, STARTER_THEME_CSS, {
        encoding: "utf8",
        flag: "wx",
      });
      return { path: themePath, created: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return { path: themePath, created: false };
      }
      throw err;
    }
  }

  await fs.writeFile(themePath, STARTER_THEME_CSS, "utf8");
  return { path: themePath, created: true };
}

export async function resetCustomThemeFile(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; removed: boolean }> {
  const themePath = resolveThemePath(env);
  try {
    await fs.unlink(themePath);
    return { path: themePath, removed: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: themePath, removed: false };
    }
    throw err;
  }
}

export async function getThemeStatus(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ThemeStatus> {
  const themePath = resolveThemePath(env);
  const source: "env" | "default" = env.ROVANCS_THEME?.trim()
    ? "env"
    : "default";

  try {
    const stat = await fs.stat(themePath);
    if (stat.isFile()) {
      return { path: themePath, exists: true, bytes: stat.size, source };
    }
    return { path: themePath, exists: false, bytes: null, source };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: themePath, exists: false, bytes: null, source };
    }
    throw err;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatThemeStatus(status: ThemeStatus): string {
  const state = status.exists
    ? `active (${status.bytes !== null ? formatBytes(status.bytes) : "present"})`
    : "not created (using built-in defaults)";
  const envNote =
    status.source === "env"
      ? "ROVANCS_THEME is set (overriding default config path)"
      : "override path with ROVANCS_THEME=/path/to/theme.css";

  const lines = [
    `Theme:  ${state}`,
    `Path:   ${status.path}`,
    `Env:    ${envNote}`,
    "Reload: edits take effect on browser refresh (no rebuild needed)",
  ];
  if (!status.exists) {
    lines.push("Hint:   run `rovancs theme init` to create a starter theme.css");
  }
  return `${lines.join("\n")}\n`;
}

export function formatThemeGuide(status: ThemeStatus): string {
  const statusSummary = status.exists
    ? `exists (${status.bytes !== null ? formatBytes(status.bytes) : "present"})`
    : "not created yet (run `rovancs theme init`)";
  const envLine =
    status.source === "env"
      ? "Source: ROVANCS_THEME env override"
      : "Source: default config path (set ROVANCS_THEME to override)";

  return `Active theme path: ${status.path} [${statusSummary}]\n${envLine}\n\n${THEME_GUIDE_TEXT}`;
}
