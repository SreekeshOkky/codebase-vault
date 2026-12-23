import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../hooks/graph-hook.mjs", import.meta.url));
const note = (kind, source, body, extra = "") => `---\nkind: ${kind}\nsource:\n  - "${source}"\n${extra}---\n\n${body}\n`;

function repo(t, { vault = true, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kg-test-"));
  const data = mkdtempSync(join(tmpdir(), "kg-data-"));
  t.after(() => [dir, data].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
  const write = (f, s) => (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), s));
  git("init", "-q");
  write("src/a.js", "export const a = 1;\n");
  write("src/b.js", "export const b = 2;\n");
  write("LICENSE", "x\n");
  if (vault) {
    write("knowledge-graph/Home.md", "---\nkind: moc\n---\n\n[[A]] [[B]]\n");
    write("knowledge-graph/A.md", note("module", "src/a.js", "Holds a.", 'depends_on:\n  - "[[B]]"\n'));
    write("knowledge-graph/B.md", note("module", "src/b.js", "Holds b."));
  }
  for (const [f, s] of Object.entries(files)) write(f, s);
  git("add", "-A");
  git("commit", "-qm", "init");
  const hook = (mode, extra = {}) => {
    const out = execFileSync("node", [HOOK, mode], {
      input: JSON.stringify({ session_id: "s1", cwd: dir, ...extra }),
      env: { ...process.env, CLAUDE_PLUGIN_DATA: data, KNOWLEDGE_GRAPH_DEBUG: "1" },
      encoding: "utf8",
    });
    return out && JSON.parse(out);
  };
  return { dir, git, write, hook, edit: (f) => appendFileSync(join(dir, f), "// x\n"), rm: (f) => rmSync(join(dir, f)) };
}

test("quiet when nothing changed", (t) => {
  const r = repo(t);
  r.hook("start");
  assert.equal(r.hook("stop"), "");
});

test("names the notes for changed code, once per turn", (t) => {
  const r = repo(t);
  r.hook("start");
  r.edit("src/a.js");
  const out = r.hook("stop");
  assert.equal(out.decision, "block");
  assert.match(out.reason, /src\/a\.js changed; reread: A\n/);
  assert.equal(r.hook("stop", { stop_hook_active: true }), "");
});

test("ignores changes made before the turn", (t) => {
  const r = repo(t);
  r.edit("src/a.js");
  r.hook("start");
  assert.equal(r.hook("stop"), "");
});

test("quiet when the note's text was updated too", (t) => {
  const r = repo(t);
  r.hook("start");
  r.edit("src/a.js");
  r.write("knowledge-graph/A.md", note("module", "src/a.js", "Holds a and more."));
  assert.equal(r.hook("stop"), "");
});

test("a change to generated fields alone doesn't count as rereading", (t) => {
  const r = repo(t);
  r.hook("start");
  r.edit("src/a.js");
  r.write("knowledge-graph/A.md", note("module", "src/a.js", "Holds a."));
  assert.match(r.hook("stop").reason, /reread: A/);
});

test("reports new and deleted files, not undescribed ones", (t) => {
  const r = repo(t);
  r.hook("start");
  r.write("src/c.js", "export {};\n");
  r.rm("src/b.js");
  r.edit("LICENSE");
  const { reason } = r.hook("stop");
  assert.match(reason, /src\/c\.js is new and has no note/);
  assert.match(reason, /src\/b\.js was deleted or renamed.*: B/);
  assert.doesNotMatch(reason, /LICENSE/);
});

test("sees code committed during the turn", (t) => {
  const r = repo(t);
  r.hook("start");
  r.edit("src/a.js");
  r.git("commit", "-qam", "x");
  assert.match(r.hook("stop").reason, /reread: A/);
});

test("a second message mid-turn keeps the first snapshot", (t) => {
  const r = repo(t);
  r.hook("start");
  r.edit("src/a.js");
  r.hook("start");
  assert.match(r.hook("stop").reason, /reread: A/);
});

test("leaves the repo's index and objects alone", (t) => {
  const r = repo(t);
  r.edit("src/a.js");
  const before = r.git("status", "--porcelain") + r.git("count-objects");
  r.hook("start");
  r.edit("src/a.js");
  r.hook("stop");
  assert.equal(r.git("status", "--porcelain") + r.git("count-objects"), before);
});

test("session start points to the vault and lists missing sources", (t) => {
  const r = repo(t);
  const context = () => r.hook("session").hookSpecificOutput.additionalContext;
  assert.match(context(), /Start at knowledge-graph\/Home\.md/);
  assert.doesNotMatch(context(), /out of date/);
  r.rm("src/b.js");
  assert.match(context(), /no longer exist \(src\/b\.js\)/);
});

test("silent in a repo without a vault", (t) => {
  const r = repo(t, { vault: false });
  assert.equal(r.hook("session"), "");
  r.hook("start");
  r.edit("src/a.js");
  assert.equal(r.hook("stop"), "");
});

const MAP = "knowledge-graph/map.json";
const MARKER = "knowledge-graph/.building";
/** src/ is mapped per folder, src/pay per file; src/a.js and src/b.js sit directly in src. */
const big = {
  [MAP]: JSON.stringify({
    map: [
      { dir: "src", ext: [".js"], per: "folder", depth: 1 },
      { dir: "src/pay", ext: [".js"], per: "file" },
    ],
    ignore: ["src/gen", "*.min.js"],
  }),
  "src/ui/deep/x.js": "export {};\n",
  "src/ui/blank.js": "\n",
  "src/pay/card.js": "export {};\n",
  "src/gen/g.js": "export {};\n",
  "src/lib.min.js": "x\n",
};
const mapped = {
  ...big,
  "knowledge-graph/Src.md": note("module", "src", "Top level."),
  "knowledge-graph/UI.md": note("module", "src/ui/", "The UI."),
  "knowledge-graph/Card.md": note("module", "src/pay/card.js", "Cards."),
};

test("a folder note covers changed, new and deleted files inside the folder", (t) => {
  const r = repo(t, { files: mapped });
  r.hook("start");
  r.edit("src/ui/deep/x.js");
  r.write("src/ui/new.js", "export {};\n");
  r.rm("src/ui/blank.js");
  const { reason } = r.hook("stop");
  assert.match(reason, /src\/ui\/blank\.js, src\/ui\/deep\/x\.js, src\/ui\/new\.js changed; reread: UI/);
  assert.doesNotMatch(reason, /has no note|was deleted/);
});

test("the map decides which new files need a note, and of what", (t) => {
  const r = repo(t, { files: mapped });
  r.hook("start");
  for (const f of ["src/pay/refund.js", "src/mail/send.js", "src/gen/h.js", "src/z.min.js", "other/o.js"]) r.write(f, "export {};\n");
  const { reason } = r.hook("stop");
  assert.match(reason, /src\/pay\/refund\.js is new and has no note\n/);
  assert.match(reason, /src\/mail\/send\.js is new and has no note \(add one for the folder src\/mail\)/);
  assert.doesNotMatch(reason, /gen|min\.js|other/);
});

test("folder notes work without a map", (t) => {
  const r = repo(t, { files: { "lib/x/y.js": "1\n", "knowledge-graph/Lib.md": note("module", "lib", "Lib.") } });
  r.hook("start");
  r.edit("lib/x/y.js");
  assert.match(r.hook("stop").reason, /lib\/x\/y\.js changed; reread: Lib/);
});

test("reports a folder that was removed", (t) => {
  const r = repo(t, { files: mapped });
  r.hook("start");
  r.rm("src/ui/blank.js");
  r.rm("src/ui/deep/x.js");
  rmSync(join(r.dir, "src/ui"), { recursive: true });
  assert.match(r.hook("stop").reason, /still list it: UI/);
});

test("building: continues while there is progress, then finishes and clears the marker", (t) => {
  const r = repo(t, { files: { ...big, [MARKER]: "" } });
  r.hook("start");
  const first = r.hook("stop").reason;
  assert.match(first, /3 of 3 mapped files and folders have no note/);
  assert.match(first, /- src\n- src\/pay\/card\.js\n- src\/ui\n/);
  r.write("knowledge-graph/Src.md", note("module", "src", "Top."));
  assert.match(r.hook("stop", { stop_hook_active: true }).reason, /2 of 3/);
  r.write("knowledge-graph/UI.md", note("module", "src/ui", "UI."));
  r.write("knowledge-graph/Card.md", note("module", "src/pay/card.js", "Card."));
  assert.match(r.hook("stop", { stop_hook_active: true }).reason, /now has a note\. Before you finish/);
  assert.equal(existsSync(join(r.dir, MARKER)), false);
  assert.equal(r.hook("stop", { stop_hook_active: true }), "");
});

test("building: stops after a round with no progress, and stays stopped", (t) => {
  const r = repo(t, { files: { ...big, [MARKER]: "" } });
  r.hook("start");
  assert.equal(r.hook("stop").decision, "block");
  assert.equal(r.hook("stop", { stop_hook_active: true }), "");
  assert.equal(r.hook("stop"), "");
  assert.match(r.hook("session").hookSpecificOutput.additionalContext, /unfinished: 3 of 3/);
  r.write(MARKER, ""); // resumed by the skill
  assert.equal(r.hook("stop").decision, "block");
});

test("building: never without the marker, and never in another session", (t) => {
  const r = repo(t, { files: big });
  assert.equal(r.hook("stop"), "");
  r.write(MARKER, "");
  assert.equal(r.hook("stop").decision, "block");
  r.write("knowledge-graph/Src.md", note("module", "src", "Top."));
  assert.equal(r.hook("stop", { session_id: "s2" }), "");
  assert.match(r.hook("stop").reason, /2 of 3/);
});
