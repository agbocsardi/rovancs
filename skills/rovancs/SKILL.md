---
name: rovancs
description: Reach for this when the user asks to annotate, mark up, review diffs, edit prose/LaTeX/Markdown/code together in rovancs, resume a paused rovancs session, customize the rovancs theme, or mine past rovancs edits into writing rules.
---

# Rovancs

Prefer the MCP tools (`rovancs_open`, `rovancs_review`). If MCP is unavailable, or for CLI flags, `rovancs archive` rule-mining, or `rovancs theme` styling, read `references/cli-archive-theme.md`.

## 1. Choose the Tool

| Need | Tool |
| --- | --- |
| Edit/comment on current files directly | `rovancs_open` (`files?`, `workspace?`, `resume?`, `openBrowser?`) |
| Review git/snapshot diffs + comment/edit | `rovancs_review` (`fromSession?`, `commentReplies?`, `fromRev?`, `toRev?`, `files?`, `workspace?`, `resume?`, `openBrowser?`) |

- **Pause / resume:** When the user wants to pick up a paused session, pass `resume: true`.
- **Embedded preview panes** (when the user asks to open inside an in-app preview pane): run `rovancs open|review ... --no-open` in the background, read `listening at http://127.0.0.1:<port>`, open it in the preview pane, and wait for exit.

## 2. Iterative Review Rounds (`fromSession` + `commentReplies`)

Every finished session prints `Session: <id>` and saves a workspace snapshot.

- **Always pass `fromSession: "<id>"` (or `"latest"`) on follow-up rounds.** Never fall back to `fromRev: "HEAD"` when the tree already had prior uncommitted edits—`fromSession` isolates strictly your latest turn.
- **Attach `commentReplies`** so the user sees what you changed beside each prior comment (`[c1]`, `[c2]`, …) and can check them off:
  - Single-spot comment: `{ "c1": "Tightened phrasing." }`
  - Global word/punctuation sweep across many spots (preferred—shortest & diff-grounded):
    `{ "c2": { "reply": "Removed em dashes.", "match": { "removed": "—" } } }`
    (`match` supports `removed?`, `added?`, `regex?`, `caseSensitive?`, `files?`.)
  - Semantic multi-spot edits (no shared token):
    `{ "c3": { "reply": "Replaced passive voice.", "locations": [{ "file": "paper.tex", "line": 42, "quote": "..." }] } }`
    (`locations` supports `file`, `line`, `endLine?`, `quote?`, `side?: "additions" | "deletions"`.)
- Only use `match` or `locations` when a single comment caused edits in **multiple** places; plain strings already jump to the original anchor.

## 3. Acting on the Returned Report

Check the heading first:
- **`Cancelled`** or **`Paused`** or **`Saved (No Agent Action Needed)`** → **make no follow-up file edits.** Acknowledge briefly. (On `Paused`, resume later with `resume: true`.)
- **`Finished`** → follow these rules:
  1. **Never revert, overwrite, or re-apply `## File Edits`**—those user edits are already written to disk.
  2. **Re-read every edited file from disk** before editing so line numbers and matches reflect the saved state.
  3. **Apply all `## Anchored Comments` in one coherent pass**, preserving user edits and surrounding formatting (LaTeX commands, citations, cross-references, code style).
  4. For comments on `deletions` or historical revisions, locate the matching passage in the current file on disk before editing.
  5. If a comment is a pure question, answer it directly without speculative file edits.
  6. Treat `## General Note` as session-wide guidance across all edits and replies.
