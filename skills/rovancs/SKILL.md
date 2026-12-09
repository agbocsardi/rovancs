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
  - `resume` (`boolean`, optional): resume the last paused rovancs session in this workspace.
  - `openBrowser` (`boolean`, optional, default `true`): whether to automatically open the browser.
- **`rovancs_review`** — open a git diff range or post-session snapshot diff (and optional file filter) in Review Changes mode.
  - `workspace` (`string`, optional): workspace root directory path.
  - `fromRev` (`string`, optional): base revision (commit hash, `HEAD`, `HEAD~1`, `staged`, `EMPTY`, or `snapshot:<id>`).
  - `toRev` (`string`, optional, default `working`): target revision.
  - `fromSession` (`string`, optional): prior rovancs session snapshot ID (from `Session:` in a prior report) or `"latest"` to diff strictly what changed since that session ended.
  - `commentReplies` (`Record<string, string | { reply, match?, locations? }>`, optional): map from prior comment IDs (e.g. `{ "c1": "Tightened claim and kept citation" }`) to brief notes explaining how each prior comment was addressed. When a single comment caused edits in multiple places across the document, pass an object so the user gets a `‹ 1 / N ›` stepper to verify every site:
    - For global word/punctuation sweeps: `{ "reply": "Removed em dashes throughout", "match": { "removed": "—" } }` (`match` supports `removed`, `added`, `regex`, `caseSensitive`, and optional `files` filter; `rovancs` scans the turn diff automatically).
    - For semantic multi-spot edits: `{ "reply": "Cut passive hedging", "locations": [{ "file": "sections/intro.tex", "line": 42, "quote": "we demonstrate" }] }`.
  - `resume` (`boolean`, optional): resume the last paused rovancs session in this workspace (restoring mode, revision range, prior session replies, draft comments, note, and verified checkboxes).
  - `files` (`string[]`, optional): file paths to focus in the review.
  - `openBrowser` (`boolean`, optional, default `true`): whether to automatically open the browser.

### Reviewing a single agent turn

- **Do not rely on `fromRev: "HEAD"` in a dirty tree:** `HEAD` diffs against the last git commit, which bundles all earlier uncommitted edits together with your latest changes.
- **Diff from the prior session snapshot:** after acting on a rovancs report, open the follow-up review with `fromSession: "<id>"` (the `Session:` ID printed in the prior report, or `"latest"`) and optional `commentReplies: { "c1": "..." }` keyed by the `[c1]`, `[c2]` tags from that report. For comments that applied globally or across multiple spots (e.g. banning a word or removing em dashes everywhere), pass `{ reply, match: { removed: "..." } }` or `{ reply, locations: [...] }` so the user can step through every affected hunk from that comment card. The user sees strictly what changed since they clicked Send alongside their original comments and your replies.
- **Dirty tree with no prior session:** if no prior rovancs session snapshot exists and the working tree already has uncommitted changes, ask the user whether to commit first rather than blindly diffing from `HEAD`.
- **Embedded browser preview panels (e.g., T3 Code preview pane):** because MCP tools block until the session finishes, launch the CLI with `rovancs review ... --no-open` in the background when you need to capture the `http://127.0.0.1:<port>/?session=...` URL immediately for an embedded preview pane.

### CLI Fallback

When MCP tools are not configured, run the CLI from the repository root:

```bash
rovancs edit paper.tex sections/methods.tex
```

```bash
rovancs review --from HEAD~2
```

```bash
rovancs review --from-session latest --replies '{"c1":"Tightened opening sentence"}'
```

Common CLI flags:
- `--from <rev>` / `--base <rev>` — base revision for review mode (`--base` is an alias for `--from`).
- `--to <rev>` — target revision for review mode (default: `working`).
- `--from-session <id|latest>` — diff from a prior rovancs session snapshot (review mode).
- `--replies <json|@path>` — JSON object mapping prior comment IDs (`c1`, `c2`, ...) to brief agent replies.
- `--cwd <dir>` — workspace root directory (inferred automatically if omitted).
- `--no-open` — print the local URL without auto-opening a browser tab.
- `--json` — print the full JSON `SessionResult` to stdout instead of Markdown.

- **Blocking behavior:** The CLI opens the local browser UI and **blocks until the user clicks _Save & Send to Agent_, _Save & Done_, or _Cancel_**.
- **Timeouts:** Humans may spend several minutes reading, editing, and commenting. Run the CLI command with **no short timeout** (use an unbounded or long timeout) and wait for stdout rather than polling or killing the process early.
- The structured feedback report is printed to stdout once the session ends.

## 3. Interpret the Report & Act on It

When the user completes a session, `rovancs` returns a structured Markdown report containing the action taken, any direct file edits, anchored comments, and an optional general note.

### Action: `Finished` vs `Saved (No Agent Action Needed)` vs `Paused` vs `Cancelled`

- **`Cancelled`:** The user aborted the session. **No unsaved drafts were written.** Make no unrequested changes; ask the user how they would like to proceed if unclear.
- **`Paused` (`action: "pause"`):** The user paused this session to continue later. Any manual file edits made so far were written to disk, and their in-progress comments, general note, and review state were saved locally. **Do not make follow-up edits.** Acknowledge briefly and wait until the user asks to resume (then call `rovancs_review` or `rovancs_open` with `resume: true`, or run `rovancs resume`).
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
