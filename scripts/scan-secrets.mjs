#!/usr/bin/env node
/**
 * Local secret & personal-endpoint scanner across tracked/unignored working tree
 * and full git commit history (honoring .gitleaks.toml test fixture allowlists).
 */
import { execFileSync } from "node:child_process";
import { isPrivateTenant, tenantPattern } from "./relay-audit.mjs";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ALLOW_TEST_TOKEN_RE = /^(?:sk-0123456789secret|sk-(?:fake|test|demo|example|secret|12345)[A-Za-z0-9_-]*|ghp_(?:fake|test|secret)[A-Za-z0-9_]*|AIza(?:Fake|SyFake)[A-Za-z0-9_-]*)$/;
const ALLOW_TEST_PATH_RE = /^[A-Za-z]:\\Users\\(?:fake|tester|Name|名字|user|example|demo)(?:$|[\\/\s])/i;

const RULES = [
  { id: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { id: "openai-or-api-key", re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { id: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "slack-token", re: /\bxox[baprs]-[0-9A-Za-z-]{24,}\b/g },
  { id: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "emqx-private-credential", re: /\bade_[a-f0-9]{16}_(?:host|join|p(?:[01]\d|2[0-3])),[A-Za-z0-9_-]{32}\b/g },
  { id: "personal-relay-endpoint", re: tenantPattern, historyWarnOnly: true, accept: isPrivateTenant },
  { id: "local-developer-path", re: /[A-Za-z]:\\(?:Users|project)\\[^\\/\s"'`<>|]+/gi, historyWarnOnly: true },
];

function isAllowedMatch(path, token, line) {
  if (path === ".gitleaks.toml") return true;
  if ((path.startsWith("test/") || path.startsWith("test\\")) && (ALLOW_TEST_TOKEN_RE.test(token) || ALLOW_TEST_PATH_RE.test(token) || token.includes("abcdefgh12345"))) return true;
  if (/^(?:REDACTED|EXAMPLE|PLACEHOLDER|<token>|<api[-_]?key>)$/i.test(token)) return true;
  if (!token.startsWith("gh") && !token.startsWith("sk-") && /REDACTED|EXAMPLE|PLACEHOLDER|<token>|<api[-_]?key>/i.test(line)) return true;
  return false;
}

const findings = [];

// 1. Scan all tracked + untracked non-ignored files in working tree
const trackedOut = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
const files = trackedOut.split("\0").filter(Boolean);
for (const rel of files) {
  const full = join(root, rel);
  if (!existsSync(full)) continue;
  const st = statSync(full);
  if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
  const buf = readFileSync(full);
  if (buf.subarray(0, 4096).includes(0)) continue;
  const lines = buf.toString("utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        if ((!rule.accept || rule.accept(m[0])) && !isAllowedMatch(rel, m[0], line)) {
          findings.push({ scope: "worktree", location: `${rel}:${i + 1}`, rule: rule.id });
        }
      }
    }
  }
}

// 2. Scan git commit history patches
const history = execFileSync("git", ["log", "--all", "-p", "--no-color"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 128 * 1024 * 1024,
});
let curCommit = "unknown";
let curFile = "";
for (const line of history.split(/\r?\n/)) {
  if (line.startsWith("commit ")) {
    curCommit = line.slice(7, 15);
    continue;
  }
  if (line.startsWith("+++ b/")) {
    curFile = line.slice(6);
    continue;
  }
  if (!line.startsWith("+") || line.startsWith("+++")) continue;
  const content = line.slice(1);
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of content.matchAll(rule.re)) {
      if ((!rule.accept || rule.accept(m[0])) && !isAllowedMatch(curFile, m[0], content)) {
        findings.push({
          scope: "git-history",
          location: `${curCommit}:${curFile}`,
          rule: rule.id,
          warnOnly: Boolean(rule.historyWarnOnly) && !process.argv.includes("--strict-history"),
        });
      }
    }
  }
}

const blocking = findings.filter((f) => !f.warnOnly);
const warnings = findings.filter((f) => f.warnOnly);

if (warnings.length > 0) {
  console.warn(`Secret scan note (${warnings.length} historical personal-endpoint reference(s); squash/orphan history before public push):`);
  for (const w of warnings.slice(0, 10)) {
    console.warn(`  [warn:${w.scope}] ${w.rule} at ${w.location}`);
  }
}

if (blocking.length > 0) {
  console.error(`Secret scan found ${blocking.length} blocking issue(s):`);
  for (const f of blocking.slice(0, 30)) {
    console.error(`  [${f.scope}] ${f.rule} at ${f.location}`);
  }
  process.exit(1);
}
console.log(`Secret scan clean (${files.length} working-tree files + full git history; 0 credentials leaked).`);
