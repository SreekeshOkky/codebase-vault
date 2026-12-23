# codebase-vault

A Claude Code plugin that maps your codebase as an [Obsidian](https://obsidian.md) vault, and keeps the map matched to the code.

Architecture diagrams go stale because nobody has to update them. Asking an AI agent to maintain one doesn't fix that: if the agent misread the code, the map repeats the mistake. So here, **people and agents write the prose, and a script writes the dependency links** from your imports. A check in CI fails when the two disagree.

See a finished one: the [software factory's vault](https://github.com/SreekeshOkky/software-factory/tree/main/knowledge-graph).

## Install
You need Claude Code, git and Node 20 or newer. You need Obsidian only to browse the graph.

```bash
claude plugin marketplace add SreekeshOkky/codebase-vault
```
```bash
claude plugin install codebase-vault@codebase-vault
```

Then open Claude Code in your repo and run:

```
/codebase-vault:codebase-vault
```

A repo with about 20 source and test files took 8 minutes. For more than about 150 files, see [Large repos](#large-repos).

This plugin was called `knowledge-graph` until version 0.2.0. If you installed it under that name, uninstall it and install it again with the commands above. Your vault doesn't change: it stays in `knowledge-graph/`.

## What it adds to your repo
- **`knowledge-graph/`:** the vault, with one Markdown note per source and test file, or per folder in a large repo, plus notes for concepts and decisions.
- **`knowledge-graph/map.json`:** which code the map covers, and whether per file or per folder.
- **A sync script** in your repo's own language, which generates the links and runs the check.
- **A CI job** that runs the check on every pull request.
- **A short section in `CLAUDE.md`** (or `AGENTS.md`), so Claude reads the relevant notes before it changes code.

Review the notes before you merge them. Claude writes the prose, and tells you which notes it was least sure of.

If the repo already has a vault and a sync script, the skill checks and repairs them instead of starting again.

## Large repos
Above about 150 files, one note per file takes too long to write and too long to review. The skill proposes a scope first, and waits for your OK:

- **One note per folder,** at the level where the repo splits into packages or features, and no more than about 200 notes.
- **Notes per file** only for the areas you care most about.
- **One area at a time,** if the repo is very large. Code outside the map isn't checked.

**If it stops partway, run the same command again.** It saves its scope and script before it writes any notes, so a new session picks up where the last one stopped.

**It can also keep going on its own.** If you say yes when it asks, a hook sends Claude back at the end of each turn until everything in the map has a note, then once more to finish the rest. It gives up if a round adds no notes. Usage limits still apply, and a long build can use a lot of your allowance. To stop it, press Esc or tell Claude to stop.

## How a note works
A note's frontmatter ties it to the code. This one describes `src/exec.ts`:

```yaml
source:                       # by hand: the code this note describes
  - "src/exec.ts"
depends_on:                   # generated from the imports
  - "[[Config]]"
tested_by:                    # generated from the tests' imports
  - "[[Exec Tests]]"
```

The notes are plain files, so they change in the same pull request as the code. In Obsidian, open a module's note to see everything that links to it.

## What the check catches

| What it finds | Result |
| --- | --- |
| A link to a note that doesn't exist | Fails |
| A mapped file or folder with no note | Fails |
| Generated links that no longer match the imports | Fails |
| Code that changed while its note's text didn't | Warns |

**Make the check required** on your default branch. An optional check can report drift, but it can't stop a merge.

## Hooks
The plugin also adds two hooks. They stay silent in repos without a `knowledge-graph/` folder at the root.

- **When a session starts,** Claude is told that the vault exists, and to run the check before relying on it.
- **When Claude finishes a turn that changed code,** the hook looks for notes that describe those files and weren't updated, and for new or deleted files. If it finds any, it sends Claude back once to fix the notes. This makes those turns a little longer.

The hooks never edit your notes or code, or run commands from your repo. Claude does that, under your usual permissions.

## Limits
- The check can't tell whether a note's prose is right, only that it may be out of date.
- The map shows how modules connect today, not which features touched them over time.
- It has been tried on TypeScript and Python repos. For other languages, Claude writes the sync script from the same rules, so check its links more closely.
- The hooks see only changes made during a Claude Code turn. The CI check covers the rest.

## Other ways to run it
- **From a local copy:** `claude --plugin-dir /path/to/codebase-vault`
- **The skill without the hooks:** copy `skills/codebase-vault/` into `~/.claude/skills/`, then run `/codebase-vault`.
- **With Bases and Canvas files:** add Obsidian's own [obsidian-skills](https://github.com/obsidianmd/obsidian-skills). It's optional.

## Background
This grew out of [AI SDLC: Why Development Becomes a Loop, Not a Line](https://sreekeshokky.in/blog/sdlc-that-loops-back/).

## Development
`npm test` runs the hook tests. There are no dependencies.

## License
[MIT](LICENSE)
