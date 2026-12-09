# Rovancs CLI, Archive Mining & Theme Reference

Load this reference when MCP is unavailable, or when the user asks to mine past `rovancs` sessions or customize the `rovancs` UI theme.

## 1. CLI Fallback

When the MCP server is unavailable, run `rovancs` directly (falls back to `npx -y rovancs` if not installed globally):

- Edit mode: `rovancs open [files...] [--workspace <dir>] [--no-write] [--no-open] [--json]`
- Diff review: `rovancs review [files...] [--from <rev>] [--to <rev>] [--from-session <id|latest>] [--replies <json|@file>] [--workspace <dir>] [--no-open] [--json]`
- Resume paused session: `rovancs resume [--workspace <dir>] [--no-open] [--json]`

**Important:** `rovancs` blocks until the user clicks Send, Done, Pause, or Cancel in the browser. Always run CLI sessions without short timeouts (or in the foreground/background with full wait) so the session isn't killed mid-review.

## 2. Mining Past Sessions (`rovancs archive`)

`rovancs` archives completed sessions (`finish` and `save_only`; `cancel` is dropped) as per-project JSONL files with hunk-level edits, surrounding context, and anchored comments. When the user asks to derive writing rules, update `AGENTS.md`/skills, or review recurring edit patterns:

- Compact Markdown digest:
  `rovancs archive digest [--project <slug|.>] [--ext <.tex,.md>] [--since <30d>] [--limit <30>]`
- Flattened JSONL edit (`rejected` → `chosen`) and comment pairs:
  `rovancs archive export --format pairs`

## 3. Customizing the Theme (`rovancs theme`)

When the user asks to restyle the `rovancs` UI (colors, fonts, contrast, syntax palette, layout):

1. Run `rovancs theme guide` to view the active stylesheet path, `--tx-*` custom property groups, and layout selectors.
2. Run `rovancs theme init` if no custom file exists (`--force` resets to starter template), or resolve the path with `rovancs theme path` (overridable via `ROVANCS_THEME`).
3. Edit the CSS file—override `--tx-*` variables inside `html[data-theme="dark"]` and/or `html[data-theme="light"]`, plus optional component rules (`.tx-topbar`, `.tx-sidebar`, `.cm-editor`).
4. Ask the user to refresh the browser tab; `/theme.css` is served live with `Cache-Control: no-store`. Run `rovancs theme reset` to revert.
