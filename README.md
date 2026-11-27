# rovancs

> **ro·vancs** `/ˈro-vɒntʃ/` *(ROH-vahnch)* — *noun* \[Hungarian, from *ró* "to carve tally-notches, score, call to account"\]
> 1. A strict, line-by-line audit, tally, or reckoning of stock and ledgers.
> 2. *(fig., gimnázium)* The moment an unsparing turn-of-the-century schoolmaster puts on his pince-nez, uncorks the red ink, and goes over a pupil's composition margin by margin—emending clumsy phrasing directly and leaving pointed notes for revision.
> 3. A lightweight local browser workspace for grading, editing, and leaving text-anchored marginalia on your coding agent's plain-text files (`.tex`, `.md`, `.qmd`, `.txt`, and source code) and commit history.

## Two Workflows

1. **Edit & Annotate (`edit`)** — Open one or more plain-text files in the browser to read, make direct edits, and attach exact text-span comments. When you finish, direct edits are written to disk and a structured report (diffs + anchored comments + optional general note) is returned to your coding agent.
2. **Review Changes (`review`)** — Inspect diffs across past git commits, staged changes, or the working tree, anchor comments to additions or deletions, and optionally edit the current file version in the same session.

## Quick Start

Requires Node.js >= 20.

```bash
npm install
npm run build
```

Open files for editing and annotation (after `npm link` or installing globally, or substitute `node dist/server/cli.js` when running from a local checkout):

```bash
rovancs edit paper.tex
rovancs edit sections/intro.tex sections/methods.tex
# Or from a local checkout without linking:
node dist/server/cli.js edit paper.tex
```

Review recent commits or working-tree changes:

```bash
rovancs review
rovancs review --from HEAD~3
rovancs review --from main --to HEAD paper.tex
```

Each command opens the local browser UI and waits until you click **Save & Send to Agent** (writes your edits to disk and sends diffs + anchored comments back to the agent), **Save & Done** (writes your touch-ups to disk and ends the session without asking for another agent turn; `⌘S` also saves in-place while you keep editing), or **Cancel**.

## MCP Configuration

`rovancs` ships a stdio MCP server (`rovancs mcp`) exposing `rovancs_open` and `rovancs_review` for MCP-compatible agents (Claude Code, Pi, Cursor, Codex, etc.).

Add it to your MCP client configuration (e.g., `.mcp.json`, `~/.claude.json`, `.cursor/mcp.json`, or Codex MCP settings):

```json
{
  "mcpServers": {
    "rovancs": {
      "command": "npx",
      "args": ["-y", "rovancs", "mcp"]
    }
  }
}
```

If running from a local checkout instead of an installed package:

```json
{
  "mcpServers": {
    "rovancs": {
      "command": "node",
      "args": ["/path/to/rovancs/dist/server/cli.js", "mcp"]
    }
  }
}
```

## Installing the Agent Skill

This repository bundles an [Agent Skill](https://agentskills.io) at `skills/rovancs/SKILL.md` that teaches coding agents when to launch `rovancs` and how to apply returned edits and anchored comments safely.

Install via the `skills` CLI:

```bash
npx skills add agbocsardi/rovancs --skill rovancs
```

Or install via the built-in CLI helper (installs to `~/.agents/skills/rovancs` by default, or pass `--project` / `--dest <dir>`):

```bash
rovancs install-skill
# Or from a local checkout:
node dist/server/cli.js install-skill
```

Or link/copy directly into your global skills directory:

```bash
mkdir -p ~/.agents/skills
ln -s /path/to/rovancs/skills/rovancs ~/.agents/skills/rovancs
```
