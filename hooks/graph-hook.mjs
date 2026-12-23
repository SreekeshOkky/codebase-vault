// Keeps knowledge-graph/ in step with the code Claude changes.
//
//   session (SessionStart)    tell Claude the vault exists, and to check it before relying on it
//   start (UserPromptSubmit)  snapshot the code and the vault
//   stop  (Stop)              compare; if code changed and its notes didn't, send Claude back once
//
// While a vault is being built, `stop` also sends Claude back until everything in the map has
// a note, then once more to finish the rest. That is opt-in: it happens only if
// knowledge-graph/.building exists, only in the session that is building, and only while
// each round leaves less to do than the last.
//
// It never edits notes or runs a command from the repo: Claude does that, under the user's
// normal permissions. The only repo file it writes is that .building marker. Any failure here
// is silent, so it can't get in the way.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, posix, resolve } from "node:path";

const VAULT = "knowledge-graph";
const MAP = `${VAULT}/map.json`; // which code needs notes, and whether per file or per folder
const MARKER = `${VAULT}/.building`;
const BATCH = 15;
const GENERATED = /^(depends_on|tested_by|tests):/;

try {
  main(process.argv[2], JSON.parse(readFileSync(0, "utf8")));
} catch (e) {
  if (process.env.KNOWLEDGE_GRAPH_DEBUG) console.error(e);
}

function main(mode, input) {
  const cwd = input.cwd ?? process.cwd();
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  if (!existsSync(join(root, VAULT))) return;

  if (mode === "session") {
    const notes = loadNotes(root).filter((n) => n.source.length);
    const map = loadMap(root);
    if (!notes.length && !map) return; // some other folder that happens to have this name
    const missing = [...new Set(notes.flatMap((n) => n.source))].filter((s) => !existsSync(join(root, s)));
    const home = existsSync(join(root, VAULT, "Home.md")) ? ` Start at ${VAULT}/Home.md.` : "";
    const context = [
      `${VAULT}/ is an Obsidian vault that describes this repo.${home} To find the notes about a file, search the vault for its path.`,
      "Before you first rely on it in this session, run the repo's graph check command if it has one (see CLAUDE.md or AGENTS.md). A pass means the links match the code, not that the text is right: if a note and the code disagree, trust the code and tell the user.",
    ];
    if (missing.length) context.push(`The vault is out of date: its notes list files that no longer exist (${missing.slice(0, 10).join(", ")}${missing.length > 10 ? `, and ${missing.length - 10} more` : ""}).`);
    if (map && existsSync(join(root, MARKER))) {
      const { units, missing } = progress(root, map, notes);
      if (missing.length) context.push(`The vault is unfinished: ${missing.length} of ${units.length} mapped files and folders have no note yet. Don't resume the build unless the user asks; the knowledge-graph skill picks up where it stopped.`);
    }
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context.join("\n") } }));
    return;
  }

  const state = join(process.env.CLAUDE_PLUGIN_DATA ?? tmpdir(), "knowledge-graph-hook", String(input.session_id).replace(/[^\w-]/g, ""));
  const baseFile = join(state, "base.json");
  // Clearing the snapshot only when a turn ends keeps the first one if the user
  // interrupts, or sends another message, before Claude has finished.
  const finish = () => rmSync(state, { recursive: true, force: true });

  if (mode === "start") {
    if (existsSync(baseFile)) return;
    mkdirSync(join(state, "objects"), { recursive: true });
    writeFileSync(baseFile, JSON.stringify({ root, tree: snapshot(root, state) }));
    return;
  }

  const more = continueBuild(root, input.session_id);
  if (more) return block(more);

  if (!existsSync(baseFile)) return;
  const base = JSON.parse(readFileSync(baseFile, "utf8"));
  // One reminder per turn: the second time round, Claude has already had its say.
  if (input.stop_hook_active || base.root !== root) return finish();

  const git = gitWith(root, state);
  const after = snapshot(root, state);
  const fields = git("diff-tree", "-r", "-z", "--no-renames", "--name-status", base.tree, after).split("\0");
  const changed = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) changed.set(fields[i + 1], fields[i]);

  const notes = loadNotes(root);
  const map = loadMap(root);
  const owners = new Map(notes.filter((n) => n.owns).map((n) => [n.source[0], n]));
  // The note for the folder a file belongs to: the map says which, else the nearest one that has a note.
  const folderNote = (f) => {
    if (owners.has(f)) return;
    if (map) return owners.get(unitOf(map, f));
    for (let d = posix.dirname(f); d !== "."; d = posix.dirname(d)) if (owners.has(d)) return owners.get(d);
  };
  const describing = (f) => [...notes.filter((n) => n.source.includes(f)), folderNote(f)].filter(Boolean);
  // Without a map, a new file needs a note if it sits beside, or below, files of its type that have one.
  const mapped = [...owners.keys()].map((s) => [posix.dirname(s), extname(s)]);
  const needsNote = (f) => {
    if (map) return Boolean(unitOf(map, f)) && !owners.has(unitOf(map, f)) && !isEmpty(root, f);
    return mapped.some(([dir, ext]) => ext && ext === extname(f) && (posix.dirname(f) === dir || (dir !== "." && f.startsWith(`${dir}/`))));
  };
  const reviewed = (n) => {
    if (!changed.has(n.path)) return false;
    if (changed.get(n.path) === "A") return true;
    return prose(git("show", `${base.tree}:${n.path}`)) !== prose(n.text);
  };

  const todo = [];
  const stale = new Map(); // note -> the files it describes that changed
  for (const [file, status] of changed) {
    if (file.startsWith(`${VAULT}/`)) continue;
    const gone = notes.filter((n) => status === "D" && n.source.some((s) => s === file || (file.startsWith(`${s}/`) && !existsSync(join(root, s)))));
    if (gone.length) {
      todo.push(`${file} was deleted or renamed, but these notes still list it: ${titles(gone)}`);
      continue;
    }
    const about = describing(file);
    if (status === "A" && needsNote(file) && !about.some((n) => n.owns)) {
      const unit = map && unitOf(map, file);
      todo.push(`${file} is new and has no note${unit && unit !== file ? ` (add one for the folder ${unit})` : ""}`);
    }
    for (const n of about) if (!reviewed(n)) stale.set(n, [...(stale.get(n) ?? []), file]);
  }
  const byFiles = new Map(); // one line per set of files, not one per note
  for (const [n, files] of stale) byFiles.set(some(files), [...(byFiles.get(some(files)) ?? []), n]);
  for (const [files, ns] of byFiles) todo.push(`${files} changed; reread: ${titles(ns)}`);
  if (!todo.length) return finish();

  block([
    `Code changed this turn, so bring the ${VAULT}/ vault up to date before finishing:`,
    ...todo.map((l) => `- ${l}`),
    "",
    "Edit a note only if its text no longer matches the code. Add or remove notes for new or deleted files.",
    "Don't write depends_on, tested_by or tests by hand. Run the repo's graph sync command (see CLAUDE.md or AGENTS.md) and fix any errors.",
    "If the user asked you not to change files, or the work is unfinished, leave the notes and say so.",
  ]);
}

function block(lines) {
  console.log(JSON.stringify({ decision: "block", reason: lines.join("\n") }));
}

/** What to tell Claude if this session is building a vault that isn't finished, else nothing. */
function continueBuild(root, session) {
  const marker = join(root, MARKER);
  const map = loadMap(root);
  if (!map || !existsSync(marker)) return;
  let state = {};
  try {
    state = JSON.parse(readFileSync(marker, "utf8")) ?? {};
  } catch {} // an empty marker is a build that has just started
  if (state.paused || (state.session && state.session !== session)) return;

  const { units, missing } = progress(root, map, loadNotes(root));
  if (!missing.length) {
    rmSync(marker); // so this is said once
    return [
      `Everything in ${MAP} now has a note. Before you finish, check that the rest of the build is done, and do what isn't:`,
      `- ${VAULT}/Home.md, and the concept and decision notes`,
      "- the sync and check both pass, and you have proved that the check can fail",
      "- the CI job, and the knowledge graph section in CLAUDE.md or AGENTS.md",
      "If the user asked you to stop, or something blocks you, say what is left.",
    ];
  }
  // No progress since the last round: let Claude stop, so this can't loop.
  if (state.left !== undefined && missing.length >= state.left) {
    writeFileSync(marker, JSON.stringify({ paused: true }));
    return;
  }
  writeFileSync(marker, JSON.stringify({ session, left: missing.length }));
  return [
    `The vault isn't finished: ${missing.length} of ${units.length} mapped files and folders have no note. Next:`,
    ...missing.slice(0, BATCH).map((u) => `- ${u}`),
    "",
    "Read the code for each one before you write its note; don't write placeholders to get through the list. Then run the sync.",
    `If the user asked you to stop, or something blocks you, delete ${MARKER} and say what is left.`,
  ];
}

/** `{ map: [{ dir, ext: [".ts"], per: "file" | "folder", depth }], ignore: [...] }`, or nothing. */
function loadMap(root) {
  if (!existsSync(join(root, MAP))) return;
  const { map, ignore = [] } = JSON.parse(readFileSync(join(root, MAP), "utf8"));
  const areas = map.map((a) => ({ ...a, dir: posix.normalize(a.dir).replace(/\/$/, "") }));
  return { areas: areas.sort((a, b) => b.dir.length - a.dir.length), ignore: ignore.map((i) => i.replace(/\/$/, "")) };
}

/** The file or folder whose note covers `file`, or nothing if it isn't mapped. The most specific area wins. */
function unitOf({ areas, ignore }, file) {
  if (ignore.some((i) => (i.startsWith("*") ? file.endsWith(i.slice(1)) : file === i || file.startsWith(`${i}/`)))) return;
  const area = areas.find((a) => a.dir === "." || file.startsWith(`${a.dir}/`));
  if (!area?.ext.includes(extname(file))) return;
  if (area.per !== "folder") return file;
  const inside = area.dir === "." ? file : file.slice(area.dir.length + 1);
  return posix.join(area.dir, ...inside.split("/").slice(0, -1).slice(0, area.depth ?? 1));
}

/** Everything the map says needs a note, and what doesn't have one yet. */
function progress(root, map, notes) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  const units = new Set();
  for (const f of files) {
    const unit = f && !f.startsWith(`${VAULT}/`) && unitOf(map, f);
    if (unit && !units.has(unit) && !isEmpty(root, f)) units.add(unit);
  }
  const owned = new Set(notes.filter((n) => n.owns).map((n) => n.source[0]));
  return { units: [...units], missing: [...units].filter((u) => !owned.has(u)).sort() };
}

/** Blank files, such as many __init__.py, need no note. Neither do files deleted but still in the index. */
function isEmpty(root, file) {
  try {
    const path = join(root, file);
    return statSync(path).size < 64 && !readFileSync(path, "utf8").trim();
  } catch {
    return true;
  }
}

function gitWith(root, state) {
  const real = resolve(root, execFileSync("git", ["rev-parse", "--git-path", "objects"], { cwd: root, encoding: "utf8" }).trim());
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(state, "index"),
    GIT_OBJECT_DIRECTORY: join(state, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: real,
  };
  return (...args) => {
    const input = typeof args.at(-1) === "object" ? args.pop().input : undefined;
    return execFileSync("git", args, { cwd: root, env, input, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "ignore"] });
  };
}

/** The working tree as a git tree, built in a private index and object store so the repo isn't touched. */
function snapshot(root, state) {
  const index = resolve(root, execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: root, encoding: "utf8" }).trim());
  if (existsSync(index)) copyFileSync(index, join(state, "index"));
  const git = gitWith(root, state);
  // Only the vault, the described files and files of the same types: not, say, a large untracked dataset.
  const specs = new Set([`:(literal)${VAULT}`]);
  const map = loadMap(root);
  for (const a of map?.areas ?? []) for (const e of a.ext) specs.add(`*${e}`);
  const isDir = (s) => statSync(join(root, s), { throwIfNoEntry: false })?.isDirectory();
  for (const n of loadNotes(root)) {
    for (const s of n.source) {
      if (n.owns && isDir(s)) map || specs.add(`:(literal)${s}`);
      else specs.add(n.owns && extname(s) ? `*${extname(s)}` : `:(literal)${s}`);
    }
  }
  const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...specs);
  git("update-index", "-z", "--add", "--remove", "--stdin", { input: files });
  return git("write-tree").trim();
}

function loadNotes(root) {
  return readdirSync(join(root, VAULT), { recursive: true })
    .map((f) => posix.join(VAULT, f.replaceAll("\\", "/")))
    .filter((f) => f.endsWith(".md") && !f.includes("/."))
    .map((path) => {
      const text = readFileSync(join(root, path), "utf8");
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
      return { path, text, source: sources(fm), owns: /^kind:\s*["']?(module|stage|test)\b/m.test(fm) };
    });
}

/** `source` as a scalar, an inline list or a block list. */
function sources(fm) {
  const lines = fm.split(/\r?\n/);
  const at = lines.findIndex((l) => /^source:/.test(l));
  if (at < 0) return [];
  const clean = (s) => s.trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").replace(/\/$/, "");
  const inline = lines[at].slice("source:".length).trim();
  if (inline && !inline.startsWith("#")) return inline.replace(/^\[|\]$/g, "").split(",").map(clean).filter(Boolean);
  const out = [];
  for (const l of lines.slice(at + 1)) {
    const m = l.match(/^\s*-\s+(.*)$/);
    if (!m) break;
    out.push(clean(m[1]));
  }
  return out;
}

/** A note without its generated fields, so running the sync alone doesn't count as rereading it. */
function prose(text) {
  let skip = false;
  return text.split(/\r?\n/).filter((l) => {
    if (GENERATED.test(l)) skip = true;
    else if (!/^\s*-\s|^\s+\S/.test(l)) skip = false;
    return !skip;
  }).join("\n").trim();
}

function titles(notes) {
  return notes.map((n) => posix.basename(n.path, ".md")).join(", ");
}

function some(files) {
  return files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
}
