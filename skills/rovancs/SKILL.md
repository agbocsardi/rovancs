---
name: rovancs
description: Open plain-text, LaTeX, Markdown, Quarto, or source files in a local browser UI for human direct editing and text-anchored comments, or review git diffs across commits and working-tree changes with anchored feedback. Use when the user asks to annotate, review, mark up, edit together, or inspect diffs in rovancs, or when iterative human feedback on text files or past changes is needed.
---

# rovancs

Use `rovancs` to hand plain-text files or git diffs to the user in a lightweight browser UI, collect their direct edits and text-anchored comments, and receive a structured Markdown report back in your context.

## 1. Choose the Right Workflow

| Workflow | MCP Tool | CLI Command | Use When |
| --- | --- | --- | --- |
| **Edit & Annotate** | `rovancs_open` | `rovancs edit [files...]` | The user wants to read, directly edit, and attach exact text-span comments on one or more plain-text files (`.tex`, `.md`, `.qmd`, `.txt`, code). |
| **Review Changes** | `rovancs_review` | `rovancs review [--from <rev>] [--to <rev>] [files...]` | The user wants to inspect diffs across past commits, turns, or the working tree, anchor comments to additions or deletions, and optionally edit the current file version in the same session. |

- `[files...]` is optional in both modes; pass explicit file paths when the session should focus on specific files (e.g. `paper.tex`, `sections/intro.tex`), or omit them to open the workspace file tree / changed files directly.
- In review mode, omit `--from` / `--to` to review default working-tree changes, or specify git revisions (e.g. `--from HEAD~3`, `--from main --to HEAD`) to compare specific commits.

## 2. How to Launch

### Prefer MCP Tools

If `rovancs_open` or `rovancs_review` (or `mcp__rovancs__rovancs_open` / `mcp__rovancs__rovancs_review`) is available in your tool list—or discoverable via `tool_search`—call it directly instead of shelling out:

- **`rovancs_open`** — open file(s) in Edit & Annotate mode.
  - `files` (`string[]`, optional): file paths to open and focus in the editor.
  - `workspace` (`string`, optional): workspace root directory path.
  - `openBrowser` (`boolean`, optional, default `true`): whether to automatically open the browser.
- **`rovancs_review`** — open a git diff range (and optional file filter) in Review Changes mode.
  - `workspace` (`string`, optional): workspace root directory path.
  - `fromRev` (`string`, optional): base git revision (commit hash, `HEAD`, `HEAD~1`, `staged`, or `EMPTY`).
  - `toRev` (`string`, optional, default `working`): target git revision.
  - `files` (`string[]`, optional): file paths to focus in the review.
  - `openBrowser` (`boolean`, optional, default `true`): whether to automatically open the browser.

### CLI Fallback

When MCP tools are not configured, run the CLI from the repository root:

```bash
rovancs edit paper.tex sections/methods.tex
```

```bash
rovancs review --from HEAD~2
```

Common CLI flags:
- `--from <rev>` / `--base <rev>` — base revision for review mode (`--base` is an alias for `--from`).
- `--to <rev>` — target revision for review mode (default: `working`).
- `--cwd <dir>` — workspace root directory (inferred automatically if omitted).
- `--no-open` — print the local URL without auto-opening a browser tab.
- `--json` — print the full JSON `SessionResult` to stdout instead of Markdown.

- **Blocking behavior:** The CLI opens the local browser UI and **blocks until the user clicks _Save & Send to Agent_, _Save & Done_, or _Cancel_**.
- **Timeouts:** Humans may spend several minutes reading, editing, and commenting. Run the CLI command with **no short timeout** (use an unbounded or long timeout) and wait for stdout rather than polling or killing the process early.
- The structured feedback report is printed to stdout once the session ends.

## 3. Interpret the Report & Act on It

When the user completes a session, `rovancs` returns a structured Markdown report containing the action taken, any direct file edits, anchored comments, and an optional general note.

### Action: `Finished` vs `Saved (No Agent Action Needed)` vs `Cancelled`

- **`Cancelled`:** The user aborted the session. **No unsaved drafts were written.** Make no unrequested changes; ask the user how they would like to proceed if unclear.
- **`Saved (No Agent Action Needed)` (`action: "save_only"`):** The user touched up and saved their own edits directly to disk and closed the session without requesting another agent turn. **Do not make follow-up edits or rewrite their changes**—acknowledge briefly and stop.
- **`Finished` (`action: "finish"`):** Proceed through the sections below in order.

### `## File Edits (already written to disk)`

**Critical rule: `rovancs` writes the user's direct edits to disk before returning the report.**

- The unified diff under `## File Edits (already written to disk)` is an **informational record of what the user changed themselves** during the session.
- **Never revert, overwrite, or re-apply those diffs.**
- **Re-read every edited file from disk** before making any follow-up edits so your line numbers and text matches reflect the user's saved version, not pre-session context.

### `## Anchored Comments`

Each comment is grouped by file and includes location metadata, a quoted passage, and the user's instruction or question:

1. **Editor span comments** (`L<n>` or `L<start>–L<end>`):
   - Line numbers refer to the **post-edit file currently on disk**.
   - Includes the exact `quote` and optional `contextBefore` / `contextAfter` snippets.
2. **Diff comments** (`[additions|deletions, <fromRev>..<toRev>]`):
   - Includes the diff side (`additions` or `deletions`), revision range, line numbers, and quoted lines.
   - Comments anchored to **`deletions` or older commits** reference historical text that may no longer match the current file verbatim. Locate the corresponding passage in the current file on disk using the surrounding context and document structure before editing.

**Applying comments cleanly:**

- Verify every quote against the current file on disk before editing—especially when multiple comments touch nearby lines or when the user also edited the same file.
- Address all comments and instructions in one coherent pass while preserving the user's direct edits and surrounding formatting (LaTeX commands, citations, cross-references, code style).
- If a comment asks a question rather than requesting an edit, answer it directly in your reply without making speculative file changes.

### `## General Note`

- Treat the general note as session-wide guidance (tone, scope, priorities, or constraints) that applies across all follow-up edits and responses.

## 4. Mining Past Sessions (`rovancs archive`)

`rovancs` automatically archives completed sessions (`finish` and `save_only`; `cancel` is dropped) as per-project JSONL files containing hunk-level edits with surrounding context and anchored comments. When the user asks to derive writing rules, update `AGENTS.md` / skills, or review recurring edit patterns:

- Run `rovancs archive digest [--project <slug|.>] [--ext <.tex,.md>] [--since <30d>] [--limit <30>]` to inspect a compact Markdown digest of past human edits and critiques.
- Run `rovancs archive export --format pairs` to emit flattened JSONL edit (`rejected` → `chosen`) and comment records for analysis or fine-tuning.

## 5. Customizing the Theme

When the user asks to restyle or customize the `rovancs` UI (colors, fonts, contrast, editor/syntax palette, or layout tweaks):

1. Run `rovancs theme guide` to view the active stylesheet path, `--tx-*` custom property groups, and layout selectors.
2. Run `rovancs theme init` if no custom file exists yet (pass `--force` to reset to the commented starter template), or resolve the file path directly with `rovancs theme path` (overridable via `ROVANCS_THEME`).
3. Edit the CSS file at that path—override `--tx-*` variables inside `html[data-theme="dark"]` and/or `html[data-theme="light"]`, plus optional component rules (`.tx-topbar`, `.tx-sidebar`, `.cm-editor`, etc.).
4. Ask the user to refresh the browser tab; `/theme.css` is served live with `Cache-Control: no-store`, so edits apply immediately without rebuilding or restarting the session. Run `rovancs theme reset` to revert to the built-in theme.
