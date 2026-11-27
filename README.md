# texnotator

Lightweight local browser tool for collaborating with coding agents on plain-text files (`.tex`, `.md`, `.qmd`, `.txt`, and source code).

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
texnotator edit paper.tex
texnotator edit sections/intro.tex sections/methods.tex
# Or from a local checkout without linking:
node dist/server/cli.js edit paper.tex
```

Review recent commits or working-tree changes:

```bash
texnotator review
texnotator review --from HEAD~3
texnotator review --from main --to HEAD paper.tex
```

Each command opens the local browser UI and waits until you click **Finish & Send to Agent** (writes your edits to disk and prints the report to stdout) or **Cancel** (leaves files untouched).

## MCP Configuration

`texnotator` ships a stdio MCP server (`texnotator mcp`) exposing `texnotator_open` and `texnotator_review` for MCP-compatible agents (Claude Code, Pi, Cursor, Codex, etc.).

Add it to your MCP client configuration (e.g., `.mcp.json`, `~/.claude.json`, `.cursor/mcp.json`, or Codex MCP settings):

```json
{
  "mcpServers": {
    "texnotator": {
      "command": "npx",
      "args": ["-y", "texnotator", "mcp"]
    }
  }
}
```

If running from a local checkout instead of an installed package:

```json
{
  "mcpServers": {
    "texnotator": {
      "command": "node",
      "args": ["/path/to/texnotator/dist/server/cli.js", "mcp"]
    }
  }
}
```

## Installing the Agent Skill

This repository bundles an [Agent Skill](https://agentskills.io) at `skills/texnotator/SKILL.md` that teaches coding agents when to launch `texnotator` and how to apply returned edits and anchored comments safely.

Install via the `skills` CLI:

```bash
npx skills add <owner>/texnotator --skill texnotator
```

Or install via the built-in CLI helper (installs to `~/.agents/skills/texnotator` by default, or pass `--project` / `--dest <dir>`):

```bash
texnotator install-skill
# Or from a local checkout:
node dist/server/cli.js install-skill
```

Or link/copy directly into your global skills directory:

```bash
mkdir -p ~/.agents/skills
ln -s /path/to/texnotator/skills/texnotator ~/.agents/skills/texnotator
```
