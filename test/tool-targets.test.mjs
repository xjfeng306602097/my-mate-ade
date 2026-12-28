import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ToolTracker } from "../dist/agents/tool-activity.js";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-PRIVATE-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "repo");
  mkdirSync(join(project, "src"), { recursive: true });
  for (const file of ["src/实例.ts", "one.md", "two.md", "three.md", "four.md"])
    writeFileSync(join(project, file), "PRIVATE");
  const events = [];
  const tracker = new ToolTracker(event => events.push(event), project);
  return { project, dir, events, tracker };
}

test("project tools only describe existing relative targets from structured fields across all four providers", t => {
  const { tracker, events, project } = setup(t);
  const path = join(project, "src", "实例.ts");
  tracker.claude({ type: "tool_use", name: "Read", id: "c", input: { file_path: path, secret: "PRIVATE" } });
  tracker.claude({ type: "tool_result", tool_use_id: "c", content: "PRIVATE" });
  tracker.gemini({ type: "tool_use", tool_name: "read_many_files", tool_id: "g",
    parameters: { paths: ["one.md", "one.md", "two.md", "three.md", "four.md"] } });
  tracker.acp({ kind: "read", toolCallId: "a", title: "PRIVATE", rawInput: { AbsolutePath: path } });
  tracker.acp({ toolCallId: "a", locations: [{ path }], status: "completed", rawOutput: "PRIVATE" });
  tracker.codex({ id: "d", type: "fileChange", changes: [{ path: "src/实例.ts", diff: "PRIVATE" }] }, true);
  tracker.codex({ id: "e", type: "commandExecution", commandActions: [{ path, command: "PRIVATE" }] }, true);
  tracker.acp({ kind: "read", toolCallId: "b", rawInput: { path: "/PRIVATE/builtin/skills/PRIVATE/SKILL.md" } });
  assert.deepEqual(events.map(e => e.tool.targets), [
    ["src/实例.ts"], ["src/实例.ts"], ["one.md", "two.md", "three.md"],
    ["src/实例.ts"], ["src/实例.ts"], ["src/实例.ts"], ["src/实例.ts"], undefined,
  ]);
  assert.equal(events.at(-1).tool.document, "SKILL.md");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("hidden, escaped, linked, suspicious and nongranted targets never become activity labels", t => {
  const { tracker, events, project, dir } = setup(t);
  mkdirSync(join(dir, "external"));
  writeFileSync(join(dir, "external", "outside.md"), "x");
  symlinkSync(join(dir, "external"), join(project, "link"), process.platform === "win32" ? "junction" : "dir");
  linkSync(join(dir, "external", "outside.md"), join(project, "hard.md"));
  const hidden = [".env.md", "keys-private-key.md", "auth.md", "sk-abcdefghijklmnop.md", "bad\u202e.md", "binary.exe"];
  for (const path of hidden) writeFileSync(join(project, path), "x");
  for (const path of [...hidden, "link/outside.md", "hard.md", "missing.md", "src/../one.md", "../external/outside.md",
      join(dir, "external", "outside.md"), "\\\\PRIVATE\\share\\one.md", "//PRIVATE/server.md", "src"]) {
    tracker.acp({ kind: "read", toolCallId: path, rawInput: { path }, title: "one.md" });
  }
  const unbound = new ToolTracker(event => events.push(event));
  unbound.acp({ kind: "read", toolCallId: "r", rawInput: { path: join(project, "one.md") } });
  unbound.acp({ kind: "execute", toolCallId: "x", rawInput: { command: "git log PRIVATE" } });
  assert.ok(events.every(event => !event.tool.targets && !event.tool.operation && !event.tool.document));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|\.md|exe"/);
});

test("Antigravity bundled skills have distinct names only under the actual bundled root", t => {
  const { dir, events, tracker } = setup(t);
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const before = process.env[key];
  process.env[key] = dir;
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  const base = join(dir,".gemini","antigravity-cli","builtin","skills");
  for(const name of ["native_swarm", "swarm_pane"]) {
    mkdirSync(join(base,name),{recursive:true});
    const file = join(base,name,"SKILL.md");
    writeFileSync(file,"PRIVATE");
    tracker.acp({kind:"read",toolCallId:name,rawInput:{AbsolutePath:file}});
  }
  assert.deepEqual(events.map(e=>e.tool.builtinSkill),["native_swarm","swarm_pane"]);
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|\.gemini/);
});

test("shell labels are allowlisted operations, never command text, options, arbitrary scripts or output", t => {
  const { tracker, events } = setup(t);
  tracker.acp({ kind: "execute", toolCallId: "a", rawInput: { CommandLine: "git status -sb; git log PRIVATE" } });
  tracker.acp({ toolCallId: "a", status: "completed", rawOutput: "PRIVATE" });
  tracker.claude({ type: "tool_use", name: "Bash", id: "c", input: { command: "npm run build --token PRIVATE" } });
  tracker.gemini({ type: "tool_use", tool_name: "run_shell_command", tool_id: "g", parameters: { command: "npm test PRIVATE" } });
  tracker.codex({ id: "d", type: "commandExecution", command: '"C:\\PRIVATE\\pwsh.exe" -Command "git log --pretty=PRIVATE"' }, false);
  for (const [index, command] of ["npm run PRIVATE", "echo 'git log PRIVATE'", "git diffPRIVATE"].entries())
    tracker.codex({ id: String(index), type: "commandExecution", command }, false);
  assert.deepEqual(events.map(e => e.tool.operation),
    ["git status", "git status", "npm run build", "npm test", "git log", undefined, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|--token|--pretty|-sb/);
});
