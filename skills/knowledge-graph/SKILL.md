---
name: knowledge-graph
description: Document a codebase as an Obsidian vault with a note per file or per folder, dependency links generated from the imports, and a CI check that fails when the vault and the code disagree. Use when asked to map a codebase in Obsidian, build a knowledge graph or architecture map of a repo, keep such a vault in sync with code changes, or resume an unfinished one.
argument-hint: "[path-to-repo]"
---

# knowledge-graph

Build a vault that explains the repo, and a script that keeps it matched to the code.

**The rule everything else follows from:** never write a dependency link by hand or from memory. A script derives those from the code. You write only the prose and the `source` field.

**Start by finding out where things stand:**

| In the repo | Do |
| --- | --- |
| No vault | Start at step 1. |
| A vault, but the check reports files or folders with no note | An unfinished build. [Resume it](#resuming): don't redo the survey or finished notes. |
| A vault with every note in place | Run the check. Fix its errors, and reread every note it warns about against the code. Add the [project memory](#project-memory) section if it's missing. Report what was out of date. |

## 1. Survey and scope
Find the source and test directories, the language and how its imports resolve (including path aliases), the CI system, and any existing docs. Count the files, leaving out generated and vendored code.

- **Up to about 150 files:** one note per file.
- **More than that:** one note per folder, at the level where the repo splits into packages or features. Aim for at most 200 notes in all. Use notes per file only for areas the user cares most about. For a very large repo, suggest mapping one area first.

For anything over 150 files, show the user the proposed scope, the number of notes, and a time estimate (about 20 to 25 seconds per file you need to read), and ask before you start. In the same question, ask whether you should keep going on your own until the vault is finished; it uses more of their allowance in one go.

Record the scope in `knowledge-graph/map.json`. The sync script and this plugin's hooks both read it:

```json
{
  "map": [
    { "dir": "src", "ext": [".ts", ".tsx"], "per": "folder", "depth": 1 },
    { "dir": "src/payments", "ext": [".ts"], "per": "file" },
    { "dir": "tests", "ext": [".ts"], "per": "file" }
  ],
  "ignore": ["src/generated", "*.d.ts"]
}
```

- The most specific `dir` wins. Code outside every `dir` needs no note.
- With `"per": "folder"`, `depth` counts folder levels below `dir`: at depth 1, `src/ui/button/x.ts` belongs to `src/ui`, and files directly in `src` belong to `src`.
- `ignore` takes files, folders, or `*` plus an ending. Blank files, such as many `__init__.py`, never need a note.

If the user said yes to keeping going, create an empty `knowledge-graph/.building`. This plugin's hook then sends you back at the end of each turn until everything in the map has a note, then once more to check the remaining steps. It stops if a round adds no notes. Add `knowledge-graph/.building` to `.gitignore`.

## 2. Write the sync script
Write this **before the notes**: its list of what has no note is how you, or a later session, know what is left.

Use the language and tooling the repo already has. For TypeScript, adapt this [reference script](https://github.com/SreekeshOkky/software-factory/blob/main/orchestrator/scripts/graph-sync.mjs) (MIT). It has its paths built in, maps only per file, and matches only relative imports, so change all three. For other languages, prefer a real parser or the toolchain's own import listing over a regex.

- Read the scope from `map.json` instead of hardcoding it.
- Include imports inside functions, and report any first-party import that can't be resolved as an error, so a link is never dropped silently. An import that resolves to code outside the map isn't an error; it just gets no link.
- For a folder note, combine the imports of the files it covers, and leave out links to itself.
- It must run on a half-built vault: generate the links it can, and report the rest.
- Avoid adding a dependency just to read frontmatter. If the repo has no YAML parser, support only the forms the notes use and reject the rest.

**Sync mode** rewrites three frontmatter fields and nothing else:

| Field | On | From |
| --- | --- | --- |
| `depends_on` | module notes | the imports of the code it covers |
| `tests` | test notes | the tests' imports |
| `tested_by` | module notes | the reverse of `tests` |

**Check mode** changes nothing and exits non-zero on any error:

| Found | Result |
| --- | --- |
| Broken wikilink (ignore those inside code) | Error |
| `source` path that doesn't exist | Error |
| Mapped file or folder with no note, or with two | Error |
| Generated fields that don't match the imports | Error |
| Source changed since the merge base, but the note's own text didn't | Warning |

Keep the last one a warning, since many code changes don't affect the description. If CI passes a base ref that can't be resolved, fail instead of skipping the comparison.

## 3. Write the notes, in batches
Put them in `knowledge-graph/` at the repo root (this plugin's hooks look for that name), with folders that fit the repo, such as `Modules/`, `Tests/`, `Concepts/`, `Decisions/`, and a `Home.md` that links to the main notes.

```markdown
---
kind: module
summary: "Child-process helpers, and the switch to the agent user."
tags:
  - "myrepo/module"
source:
  - "src/exec.ts"
---

What it does, and why it is built this way. Link related notes inline: [[Trust Boundary]].
```

Take one area at a time, about 15 notes. Read the code, write the notes, run sync, then go on to the next batch. Broken links to notes you haven't written yet are expected until the end. Write concept and decision notes last, once you know the code.

- Read the code before writing its note. For a folder, read its entry points and largest files, and skim the rest. Say what the code doesn't make obvious: purpose, constraints, what breaks if it changes. A few sentences are enough. Never write a placeholder to shorten the list.
- Every mapped file or folder is the **first** `source` of exactly one `module` or `test` note. Concept and decision notes may list several paths, or none.
- Record a decision only if the code, docs or git history supports it. If the reason isn't written down, ask or leave it out.
- Give each note a unique file name, because Obsidian resolves `[[links]]` by name.
- Quote wikilinks in frontmatter and put them in a list. A bare `touches: [[A]], [[B]]` is invalid YAML.
- Write source paths as code, not links.
- Gitignore `.obsidian/*`, except `graph.json` if the team wants to share graph colours.

### Resuming
Run the check: what it lists as having no note is what's left. If there's no script yet, compare `map.json` with the notes' `source` fields and write the script first. If there's no `map.json` either, take the scope from the existing notes and script, and confirm it with the user. Read two or three finished notes to match their style, then carry on with step 3, and do steps 4 and 5 if they weren't done. Ask again before recreating `.building`; an old one may say the last attempt stopped making progress.

If you stop early, say how many notes are left, and that running this skill again will pick up from there.

## 4. Prove the check works
Run sync, then check: it must pass. Then cause each error in turn, confirm that the check fails and names the file, and undo it:
1. Link to a note that doesn't exist.
2. Point a `source` at a path that doesn't exist.
3. Add a source file with no note (for folder notes, in a new folder).
4. Edit a `depends_on` by hand.

Test the stale-note warning too. The vault is new, so nothing can trigger it yet: in a temporary clone, commit the vault, change a source file, and run the check with that commit as the base. If you can't make a clone, say the warning is untested.

Also open three notes and compare `depends_on` with the file's real imports. A resolver that silently misses imports still passes its own check.

## 5. Wire it in
- **CI:** run check mode on every pull request against the base branch, with full git history so the merge base exists.
- **Agent instructions:** add the [project memory](#project-memory) section.
- **Required check:** tell the user to make the check required on the default branch. An optional check reports drift but doesn't block it. Don't change branch protection yourself unless asked.

Delete `knowledge-graph/.building` if it's still there. Finish by reporting the note count, the check's result, and any files whose purpose you weren't sure of, so a person can review those notes first.

## Project memory
Put this in the repo's `CLAUDE.md` (or `AGENTS.md`, if that's what it uses), with its real paths and commands. It belongs there and not in personal memory, so that everyone on the repo gets it. Merge it into an existing file without changing other lines. If the file already covers a point, don't repeat it.

```markdown
## Knowledge graph
`knowledge-graph/` is an Obsidian vault that describes this repo.
- Before changing code, read the notes that list it or its folder: `grep -rl "<path>" knowledge-graph`.
- Before relying on the vault, run `<check command>`. If a note and the code disagree, trust the code and fix the note.
- In the same change as the code, edit notes that no longer match, add or remove notes for new or deleted files, then run `<sync command>`.
- Don't edit `depends_on`, `tested_by` or `tests` by hand; the script writes them.
```

## Keeping it current
In the same change as the code:
1. Find the notes whose `source` lists a changed file or its folder. Reread them, and edit the text only if it no longer matches.
2. Add a note for each new file or folder that `map.json` covers. Fix or remove the notes, and the links to them, for renamed or deleted files.
3. Run sync. Fix every error and reread every note it warns about.

A passing check means the links match the code. It doesn't mean the prose is right, so never report it that way.
