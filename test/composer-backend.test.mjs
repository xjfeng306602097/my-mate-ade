import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { composerList, prepareComposer, usesComposer } from "../dist/composer.js";
import { createCore } from "../dist/core.js";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ade-composer-")));
  const root = join(dir, "repo"), home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home);
  const env = { HOME: home, USERPROFILE: home, GEMINI_CLI_HOME: home,
    CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { force: true, recursive: true });
  });
  assert.equal(homedir(), home);
  const write = (path, data = "example") => {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  };
  const list = (kind, query = "", provider = "codex", refresh = false) =>
    composerList({ kind, query, provider, refresh }, () => root);
  const prepare = (prompt, provider = "codex") => prepareComposer({ prompt }, provider, () => root);
  return { dir, root, write, list, prepare };
}

test("file mentions resolve ordinary relative paths, respecting ignore, links and fresh permissions", async t => {
  const { root, write, list, prepare } = fixture(t);
  write("repo/src/Foo.ts", "secret file body is never sent");
  write("repo/src/设计 说明.md");
  write("repo/.gitignore", "ignored/\n*.log\n!allowed.log\n");
  write("repo/src/.gitignore", "private.ts\n");
  for (const path of [".env", ".git/settings.md", "src/private.ts", "credentials.json", "dist/a.ts", "node_modules/a.ts",
    "ignored/skip.ts", "other.log", "allowed.log", "src/ignored.log"]) write("repo/" + path);
  const other = write("outside/another.ts");
  linkSync(other, join(root, "hard.ts"));
  symlinkSync(dirname(other), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const result = await list("file");
  assert.deepEqual(result.items.map(i => i.name).sort(), ["allowed.log", "src/Foo.ts", "src/设计 说明.md"]);
  assert.equal((await list("file", "foo")).items[0].insert, "@src/Foo.ts");
  assert.equal((await list("file", "说明")).items[0].insert, '@"src/设计 说明.md"');
  const { instructions, key } = await prepare('请阅读 @src/Foo.ts，比较 @"src/设计 说明.md"');
  assert.match(instructions, /src\/Foo.ts/);
  assert.match(instructions, /设计 说明.md/);
  assert.doesNotMatch(instructions, /secret file body/);
  assert.match(key, /^[a-f0-9]{64}$/);
  for (const path of ["../outside/another.ts", "link/another.ts", "hard.ts", "ignored/skip.ts", "src/private.ts", ".env"])
    await assert.rejects(prepare("@" + path), /引用的文件/);
  write("repo/.gitignore", "src/\n");
  await assert.rejects(prepare("@src/Foo.ts"), /引用的文件/);
  assert.equal((await list("file", "foo", "codex", true)).items.length, 0);
  let calls = 0;
  await assert.rejects(composerList({ kind:"file", provider:"codex" }, () => ++calls > 1 ? "" : root), /权限已变化/);
  await assert.rejects(prepareComposer({ prompt: "@src/Foo.ts" }, "codex"), /选择已授权/);
  assert.equal(usesComposer("a@company.com @user \x60@draft.md\x60"), false);
  assert.equal(usesComposer("/tmp/skills test"), false);
  assert.equal(await prepare("an ordinary message"), undefined);
});

test("Antigravity built-ins and a known shared skill root load without permitting general junction traversal", async t => {
  const { dir, write, list, prepare } = fixture(t);
  write("home/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md", "PLAN_TEMPLATE");
  write("home/.codex/skills/sample/SKILL.md", "SHARED_TEMPLATE");
  write("other/hidden/SKILL.md", "MUST_NOT_LOAD");
  const link = join(dir, "home/.gemini/skills");
  const kind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(join(dir,"home/.codex/skills"),link,kind);
  const items = (await list("skill", "", "antigravity")).items;
  assert.equal(items[0].name,"native_swarm");
  assert.match((await prepare(items[0].insert,"antigravity")).instructions,/PLAN_TEMPLATE/);
  const shared = (await list("skill", "", "gemini")).items[0];
  assert.match((await prepare(shared.insert,"gemini")).instructions,/SHARED_TEMPLATE/);
  assert.doesNotMatch(JSON.stringify(shared), /sharedFrom|\.codex|TEMPLATE/);
  unlinkSync(link);
  symlinkSync(join(dir,"other"),link,kind);
  await assert.rejects(prepare(shared.insert,"gemini"), /无法安全读取/);
  assert.equal((await list("skill", "", "gemini", true)).items.length,0);
});

test("only static safe commands and skills from the selected provider are exposed, with explicit sources", async t => {
  const { write, list, prepare } = fixture(t);
  write("repo/.agents/skills/release/SKILL.md", "---\nname: release\ndescription: 检查版本\n---\nREPO_INSTRUCTIONS");
  write("home/.codex/skills/release/SKILL.md", "---\nname: release\n---\nHOME_INSTRUCTIONS");
  write("home/.codex/prompts/check.md", "Review $ARGUMENTS");
  write("repo/.claude/commands/pkg/lint.md", "---\ndescription: Run checks\n---\nInspect $1, $2, $ARGUMENTS");
  write("repo/.claude/skills/internal/SKILL.md", "---\nuser-invocable: false\n---\nprivate");
  write("repo/.claude/commands/unsafe.md", "Find !\x60git status\x60");
  write("repo/.claude/commands/bad.md", "KEY sk-fakecredentialvalue123");
  write("repo/.gemini/commands/describe.toml", 'description = "说明"\nprompt = """\nRead this: {{args}}\n"""\n');
  write("repo/.gemini/commands/dynamic.toml", 'prompt = "Run !{command}"');
  write("repo/.agents/workflows/demo.md", "Example workflow");
  const all = await list("all");
  assert.doesNotMatch(JSON.stringify(all), /_INSTRUCTIONS|Review \$ARGUMENTS|SKILL\.md|lint/);
  const project = all.items.find(i => i.kind === "skill" && i.source === "project");
  const user = all.items.find(i => i.kind === "skill" && i.source === "user");
  assert.equal(project.name, "release");
  assert.equal(project.description, "检查版本");
  assert.match((await prepare(project.insert)).instructions, /REPO_INSTRUCTIONS/);
  assert.match((await prepare(user.insert)).instructions, /HOME_INSTRUCTIONS/);
  await assert.rejects(prepare("/skills release"), /同名/);
  await assert.rejects(prepare(user.insert, "claude"), /没有这个/);
  assert.match((await prepare("/commands check this")).instructions, /Review this/);
  assert.match((await prepare("/commands review")).instructions, /审阅/);
  assert.doesNotMatch(JSON.stringify(await list("all", "", "claude")), /unsafe|internal|fakecredential|bad/);
  const command = (await list("command", "lint", "claude")).items[0];
  assert.match((await prepare(command.insert + ' "some file" ok', "claude")).instructions, /Inspect some file, ok/);
  assert.match((await prepare("/commands describe task", "gemini")).instructions, /Read this: task/);
  await assert.rejects(prepare("/commands dynamic", "gemini"), /没有这个/);
  assert.match((await prepare("/commands demo", "antigravity")).instructions, /Example workflow/);
  write("repo/.agents/skills/release/SKILL.md", "changed instruction");
  assert.match((await prepare(project.insert)).instructions, /changed instruction/);
  write("repo/.agents/skills/release/SKILL.md", "password='not-for-projection'");
  await assert.rejects(prepare(project.insert), /无法安全读取/);
});

test("a selected template reaches the native turn but not session history, stale access and injected fields are rejected", async t => {
  const { dir, root, write } = fixture(t);
  write("repo/.codex/prompts/check.md", "TEMPLATE_ONLY $ARGUMENTS");
  write("repo/README.md", "DO_NOT_SEND_BODY");
  const calls = [];
  const core = createCore(join(dir, "state"), async input => {
    calls.push(input.prompt);
    return { text: "done", threadId: input.threadId || randomUUID(), inputTokens: 1, outputTokens: 1 };
  }, async () => [{ id: "codex", available: true, status: "signed_in" }]);
  t.after(() => core.stop());
  await core.scan();
  const { id: workspace_id } = core.workspaces.add(root);
  const body = { workspace_id, provider: "codex", prompt: "/commands check @README.md",
    request_id: randomUUID(), extra: { instructions: "FORGED" } };
  const forbidden = { checkRead: () => { throw Error("denied"); } };
  await assert.rejects(core.dispatch("session.create", body, forbidden), /denied/);
  await assert.rejects(core.dispatch("composer.list", { ...body, kind: "command" }, forbidden), /denied/);
  const first = await core.dispatch("session.create", body);
  const id = first.session.session_id;
  assert.doesNotMatch(JSON.stringify(first), /TEMPLATE_ONLY/);
  await delay(5);
  const { session } = await core.dispatch("session.get", { id });
  assert.match(calls[0], /TEMPLATE_ONLY @README\.md/);
  assert.doesNotMatch(calls[0], /DO_NOT_SEND_BODY|FORGED/);
  assert.equal(session.events.find(row => row.kind === "user").text, body.prompt);
  assert.equal(calls.length, 1);
  await core.dispatch("session.create", body);
  assert.equal(calls.length, 1);
  await core.dispatch("session.command", { id, action: "send", revision: session.revision, request_id: randomUUID(),
    prompt: "/commands check again" });
  assert.match(calls[1], /TEMPLATE_ONLY again/);
  assert.doesNotMatch(readFileSync(join(dir, "state", "sessions", id + ".json"), "utf8"), /TEMPLATE_ONLY|DO_NOT_SEND_BODY|FORGED/);
});

test("chunked large file attachments (>32KB up to 32MB) support full inline text, multi-MB head+tail excerpts, binary files, client isolation and clean UI chips", async t => {
  const { dir } = fixture(t);
  const calls = [];
  const stateDir = join(dir, "att-state");
  const core = createCore(stateDir, async input => {
    calls.push(input.prompt);
    if (input.responseFormat === "json") {
      return {
        text: JSON.stringify({ nodes: [{ id: "step_one", name: "分析日志", instruction: "检查上传附件", agent: "codex", depends_on: [] }] }),
        threadId: randomUUID(), inputTokens: 1, outputTokens: 1,
      };
    }
    return { text: "analyzed", threadId: input.threadId || randomUUID(), inputTokens: 1, outputTokens: 1 };
  }, async () => [{ id: "codex", available: true, status: "signed_in" }]);
  t.after(() => core.stop());
  await core.scan();

  async function uploadBuffer(name, buf, access = {}, mime = "text/plain") {
    const chunkSize = 256 * 1024;
    let id = "";
    let last;
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
      const done = offset + slice.length >= buf.length;
      last = await core.dispatch("attachment.upload", {
        ...(id ? { id } : {}),
        name,
        mime,
        total_size: buf.length,
        offset,
        chunk: slice.toString("base64"),
        done,
      }, access);
      id = last.attachment.id;
    }
    return last.attachment;
  }

  // 1. 120 KB TypeScript/TSX file (>32 KB old limit) is delivered 100% in full without polluting session history
  const mediumContent = "HEADER_120KB\n" + "// 组件代码行 αβγ\n".repeat(5500) + "FOOTER_120KB";
  assert.ok(Buffer.byteLength(mediumContent) > 100 * 1024);
  const attMedium = await uploadBuffer("../../Component.tsx", Buffer.from(mediumContent, "utf8"));
  assert.equal(attMedium.name, "Component.tsx");
  assert.equal(attMedium.is_text, true);
  assert.equal(attMedium.complete, true);

  const created = await core.dispatch("session.create", {
    provider: "codex",
    prompt: "帮我重构这个组件\n\n📎 Component.tsx (120 KB)",
    attachments: [attMedium.id],
    request_id: randomUUID(),
  });
  await delay(10);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("HEADER_120KB") && calls[0].includes("FOOTER_120KB"));
  const savedSession = readFileSync(join(stateDir, "sessions", created.session.session_id + ".json"), "utf8");
  assert.doesNotMatch(savedSession, /HEADER_120KB|FOOTER_120KB/);

  // 2. 1.1 MB multi-chunk UTF-8 log file (5 chunks) preserves intact disk file + head & tail multibyte-safe excerpts
  const hugeLog = "BOOT_CONFIG_START\n" + "日志记录条目：连接正常，耗时 12ms\n".repeat(26000) + "FATAL_STACKTRACE_END";
  const hugeBuf = Buffer.from(hugeLog, "utf8");
  assert.ok(hugeBuf.length > 1024 * 1024);
  const attHuge = await uploadBuffer("meta.json", hugeBuf);
  assert.equal(attHuge.name, "_meta.json");
  assert.equal(attHuge.size, hugeBuf.length);

  // 3. Binary PNG upload preserves exact bytes and injects disk path metadata
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]), Buffer.alloc(40_000, 0xab)]);
  const attBin = await uploadBuffer("screenshot.png", pngBytes, {}, "image/png");
  assert.equal(attBin.is_text, false);

  const { session: latest } = await core.dispatch("session.get", { id: created.session.session_id });
  await core.dispatch("session.command", {
    id: created.session.session_id,
    action: "send",
    revision: latest.revision,
    prompt: "📎 _meta.json (1.1 MB) · screenshot.png (39.1 KB)",
    attachments: [attHuge.id, attBin.id],
    request_id: randomUUID(),
  });
  await delay(10);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /BOOT_CONFIG_START/);
  assert.match(calls[1], /FATAL_STACKTRACE_END/);
  assert.match(calls[1], /screenshot\.png \| 二进制\/媒体文件/);
  const diskHugePath = join(stateDir, "attachments", attHuge.id, "_meta.json");
  assert.equal(readFileSync(diskHugePath).length, hugeBuf.length);

  // 4. Client isolation, >32MB guard, removal, and workflow planning without leaking body to workflow JSON
  await assert.rejects(
    core.dispatch("attachment.upload", { name: "too-big.bin", total_size: 32 * 1024 * 1024 + 1, offset: 0, chunk: "AA==", done: false }),
    /32 MB/
  );
  await assert.rejects(
    core.dispatch("session.create", { provider: "codex", prompt: "steal", attachments: [attMedium.id], request_id: randomUUID() }, { clientId: "mobile:other" }),
    /无权访问/
  );
  const wfRes = await core.dispatch("workflow.create", {
    provider: "codex",
    goal: "按规范拆解任务",
    attachments: [attMedium.id],
    request_id: randomUUID(),
  });
  await delay(20);
  assert.ok(calls[2].includes("HEADER_120KB"));
  const savedWf = readFileSync(join(stateDir, "workflows", wfRes.workflow.id + ".json"), "utf8");
  assert.doesNotMatch(savedWf, /HEADER_120KB/);

  const tempAtt = await uploadBuffer("temp.txt", Buffer.from("delete me"));
  await core.dispatch("attachment.remove", { id: tempAtt.id });
  await assert.rejects(
    core.dispatch("session.create", { provider: "codex", prompt: "gone", attachments: [tempAtt.id], request_id: randomUUID() }),
    /不存在|已过期/
  );

  // 5. Frontend composer markup renders chips, multi-file input without 32KB/extension lock-in, and enables send with ready attachment
  globalThis.window ??= { mate: true };
  const { start, attachmentChipsMarkup } = await import("../web/views.js");
  const chipsHtml = attachmentChipsMarkup([{ uid: "u1", id: "att_1", name: "dump.log", size: 1572864, uploading: false }]);
  assert.match(chipsHtml, /dump\.log[\s\S]*1\.5 MB/);
  const html = start({
    mode: "single", draft: "", project: "", workspaceId: "", workspaces: [],
    agents: [{ id: "codex", available: true, status: "signed_in" }], agent: "codex", models: {},
    scanning: false, quickMode: false,
    attachments: [{ uid: "u1", id: "att_1", name: "dump.log", size: 1572864, uploading: false }],
  });
  assert.match(html, /<input id="file" type="file" hidden multiple>/);
  assert.doesNotMatch(html, /accept="\.txt/);
  assert.match(html, /class="primary submit arrow"[^>]*aria-label="发送" title="发送 \(Enter\)"\s*>/);
});
