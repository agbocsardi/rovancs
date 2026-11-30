# rovancs

> **ro·vancs** `/ˈro-vɒntʃ/` *(ROH-vahnch)* — *noun* \[Hungarian, from *ró* "to carve tally-notches, score, call to account"\]
> 1. A strict, line-by-line audit, tally, or reckoning of stock and ledgers.
> 2. *(fig., gimnázium)* The moment an unsparing schoolmaster puts on his glasses, uncorks the red ink, and goes over a pupil's homework margin by margin; underlining clumsy phrasing directly and leaving pointed notes for revision.
> 3. A lightweight local browser workspace for grading, editing, and leaving text-anchored marginalia on your coding agent's plain-text files (`.tex`, `.md`, `.qmd`, `.txt`, and source code) and commit history.

This tool was born from my need to do multi-turn revisions on plain text files with agents. Think Overleaf, but instead of human collaborators you're working with the agent! 

## Two Workflows

### 1. Edit & Annotate (`rovancs edit`)

Open one or more plain-text files in a soft-wrapped editor to read, make direct edits in place, and attach exact character-span comments that stay anchored as surrounding paragraphs change.

![Edit & Annotate workflow in rovancs](https://raw.githubusercontent.com/agbocsardi/rovancs/main/docs/screenshots/edit-annotate.png)

### 2. Review Changes (`rovancs review`)

Inspect split or unified diffs across git commits, staged changes, or the working tree (including live unsaved drafts from Edit mode), anchor comments to additions or deletions, and jump straight into editing the current file when needed.

![Review Changes workflow in rovancs](https://raw.githubusercontent.com/agbocsardi/rovancs/main/docs/screenshots/review-changes.png)

### What Your Agent Receives Back

When you click **Save & Send to Agent** (`⌘↵`), `rovancs` writes your direct edits to disk and returns a single structured Markdown report—unified diffs of what you changed yourself plus every span- and diff-anchored comment with quoted text and surrounding context:

````markdown
# Rovancs Session Finished
Workspace: `/path/to/manuscript`

## General Note
Keep the prose terse and verify that Table 1 matches the N = 48 sample across Sections 1–3.

## File Edits (already written to disk)
- `sections/intro.tex` (+1 / -1, written)

### `sections/intro.tex`
```diff
@@ -2,7 +2,7 @@
-We argue that separating \emph{direct textual emendation} from \emph{span-anchored instruction} restores shared state between author and agent.
+We argue that separating \emph{direct textual emendation} from \emph{span-anchored instruction} restores shared ground truth between author and agent.
```

## Anchored Comments

### `sections/intro.tex`
- **L3**
  > wherever an argument outruns its evidence
  Anchor this contrast in Section 3's failure mode: chat-only rewrites silently drop \citep keys.

- **L5 [deletions, 978d289..working]**
  > This paper argues that separating \emph{direct emendation} from \emph{anchored instruction}...
  Good cut—tightens the opening claim, but keep 'character-span anchor' in the new wording.
````

You can also press **`⌘S`** (**Save**) to write drafts to disk mid-session while keeping the tab open, **`Save & Done`** when you only wanted to touch up the prose yourself without triggering another agent turn, or **`Cancel`** to revert any mid-session saves and abort.

## Quick Start

Requires Node.js >= 20.

```bash
npm install -g rovancs
rovancs setup
```

`rovancs setup` installs the `~/.agents/skills/rovancs` Agent Skill and registers the `rovancs` MCP server for any detected coding agents on your machine (Pi, Claude Code, Cursor; or pass `--pi`, `--claude`, `--cursor` explicitly).

*(Zero-install alternative: prefix any command with `npx -y`, e.g. `npx -y rovancs setup` or `npx -y rovancs edit paper.tex`.)*

Open files for editing and annotation:

```bash
rovancs edit paper.tex
rovancs edit sections/intro.tex sections/methods.tex
```

Review working-tree changes or past commits:

```bash
rovancs review
rovancs review --from HEAD~3
rovancs review --from main --to HEAD paper.tex
```

## Manual Agent Integration (MCP + Skill)

If you prefer configuring MCP or the skill separately instead of running `rovancs setup`:

### 1. MCP Server (`rovancs mcp`)

`rovancs` includes a stdio MCP server exposing `rovancs_open` and `rovancs_review` (with progress heartbeats and automatic server cleanup on cancellation). Substitute `"command": "npx", "args": ["-y", "rovancs", "mcp"]` if `rovancs` is not installed globally.

**Pi (`~/.pi/agent/mcp.json`):**

```json
{
  "mcpServers": {
    "rovancs": {
      "command": "rovancs",
      "args": ["mcp"],
      "exposure": "direct",
      "timeout": 86400,
      "description": "Open plain-text files or git diffs in a local browser workspace for human editing and text-anchored comments"
    }
  }
}
```

**Claude Code / Cursor / other MCP clients (`.mcp.json`, `~/.claude.json`, `.cursor/mcp.json`):**

```json
{
  "mcpServers": {
    "rovancs": {
      "command": "rovancs",
      "args": ["mcp"]
    }
  }
}
```

### 2. Bundled Agent Skill

This repository ships an [Agent Skill](https://agentskills.io) at `skills/rovancs/SKILL.md` that teaches coding agents when to launch `rovancs` and how to reconcile your saved edits with anchored comments without overwriting your prose.

```bash
# Built-in installer (copies to ~/.agents/skills/rovancs; pass --project for .agents/skills/rovancs)
rovancs install-skill

# Or via the skills CLI from GitHub
npx skills add agbocsardi/rovancs --skill rovancs
```

## Session Archive

Every completed session (`Save & Send to Agent` or `Save & Done`; `Cancel` and empty sessions are dropped) is appended locally as a compact JSONL record containing hunk-level diffs with surrounding context, anchored comments, and general notes — grouped by project (git worktrees share their parent repo's folder):

- **macOS / Linux:** `~/.local/share/rovancs/archive/<project>/sessions.jsonl` (respects `$XDG_DATA_HOME`)
- **Windows:** `%LOCALAPPDATA%\rovancs\archive\<project>\sessions.jsonl`
- **Override / opt-out:** set `ROVANCS_ARCHIVE_DIR`, pass `--no-archive` per session, set `ROVANCS_ARCHIVE=0`, or run `rovancs archive disable`

Use the archive to mine recurring corrections into better `AGENTS.md` / skill rules, or export preference pairs (`rejected` → `chosen`) for evaluation and fine-tuning:

```bash
rovancs archive status
rovancs archive list --since 30d
rovancs archive digest --ext .tex --since 30d       # Markdown digest for rule distillation
rovancs archive export --format pairs > pairs.jsonl # Flattened JSONL edit/comment pairs
```

## License

MIT
