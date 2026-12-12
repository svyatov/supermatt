import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { anyAncestorInside, inside, resolveRoot, safeRealpath } from "../skills/retro/scripts/session-evidence.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (...parts) => join(here, "fixtures", "session-evidence", ...parts);
const script = resolve(here, "../skills/retro/scripts/session-evidence.mjs");

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "session-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(fixture(from), to);
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function texts(output) {
  return output.sessions.flatMap(({ records }) => records.map(({ text }) => text));
}

test("Claude normalizes failed tool results", (t) => {
  const home = workspace(t);
  const session = join(home, ".claude", "projects", "-workspace-project", "claude-session.jsonl");
  copy("claude-main.jsonl", session);

  const result = run(["--host", "claude", "--cwd", "/workspace/project", "--session", session], { HOME: home });

  assert.equal(result.status, 0, result.stderr);
  const records = JSON.parse(result.stdout).sessions[0].records;
  assert.deepEqual(records.map(({ kind, text }) => ({ kind, text })), [
    { kind: "user", text: "Claude user marker" },
    { kind: "assistant", text: "Claude assistant marker" },
    { kind: "tool-error", text: "Claude failed tool" },
    { kind: "tool-error", text: "Claude nested failure\nNested failure detail" },
  ]);
});

for (const [folder, accepted] of [
  ["/workspace/project/docs/specs", true],
  ["/workspace/project/.claude/worktrees/topic", true],
  ["/workspace/project-other", false],
]) {
  test(`Claude session moving to ${folder} is ${accepted ? "accepted" : "rejected"}`, (t) => {
    const config = workspace(t);
    const session = join(config, "projects", "session.jsonl");
    mkdirSync(dirname(session));
    const messages = ["/workspace/project", folder].map((cwd) => ({
      sessionId: "session", cwd, type: "user", message: { role: "user", content: cwd },
    }));
    writeFileSync(session, messages.map((message) => JSON.stringify(message)).join("\n"));
    const result = run(["--host", "claude", "--cwd", "/workspace/project", "--session", "session"], { CLAUDE_CONFIG_DIR: config });
    if (accepted) {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(texts(JSON.parse(result.stdout)), ["/workspace/project", folder]);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /mismatched claude transcript/);
    }
  });
}

test("Claude includes a timestamped queued command as user evidence", (t) => {
  const session = join(workspace(t), "session.jsonl");
  const timestamp = "2026-11-30T13:00:00Z";
  const messages = [
    { cwd: "/workspace/project", type: "user", message: { role: "user", content: "Start" } },
    { type: "attachment", timestamp, attachment: { type: "queued_command", prompt: "Worker finished" } },
    { type: "attachment", attachment: { type: "queued_command" } },
  ];
  writeFileSync(session, messages.map((message) => JSON.stringify(message)).join("\n"));
  const result = run(["--host", "claude", "--cwd", "/workspace/project", "--session", session]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions[0].records[1], {
    line: 2, kind: "user", text: "Worker finished", timestamp,
  });
  assert.equal(output.gaps.length, 1);
  assert.ok(output.gaps[0].includes(`${realpathSync(session)}:3`));
});

test("Claude requires the main transcript to start at the requested root even for an explicit path", (t) => {
  const session = join(workspace(t), "nested.jsonl");
  writeFileSync(session, JSON.stringify({
    cwd: "/workspace/project/nested", type: "user", message: { role: "user", content: "Nested session" },
  }));
  const result = run(["--host", "claude", "--cwd", "/workspace/project", "--session", session]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mismatched claude transcript/);
});

test("Claude rejects a transcript from another workspace", (t) => {
  const home = workspace(t);
  const session = join(home, ".claude", "projects", "-workspace-other", "claude-session.jsonl");
  copy("claude-other.jsonl", session);

  const result = run(["--host", "claude", "--cwd", "/workspace/project", "--session", session], { HOME: home });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mismatched claude transcript/);
});

test("Codex preserves distinct failed calls with identical output", (t) => {
  const home = workspace(t);
  const session = join(home, ".codex", "sessions", "codex-session.jsonl");
  copy("codex-main.jsonl", session);

  const result = run(["--host", "codex", "--cwd", "/workspace/project", "--session", session], { HOME: home });

  assert.equal(result.status, 0, result.stderr);
  const records = JSON.parse(result.stdout).sessions[0].records;
  assert.deepEqual(records.map(({ kind, text }) => ({ kind, text })), [
    { kind: "user", text: "Codex user marker" },
    { kind: "assistant", text: "Codex assistant marker" },
    { kind: "tool-error", text: "Codex failed tool" },
    { kind: "tool-error", text: "Codex failed tool" },
  ]);
  assert.deepEqual(records.filter(({ kind }) => kind === "tool-error").map(({ line }) => line), [4, 5]);
});

test("Codex rejects a transcript from another workspace", (t) => {
  const home = workspace(t);
  const session = join(home, ".codex", "sessions", "codex-session.jsonl");
  copy("codex-other.jsonl", session);

  const result = run(["--host", "codex", "--cwd", "/workspace/project", "--session", session], { HOME: home });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mismatched codex transcript/);
});

test("Cursor reads only the verified workspace session and its child evidence", (t) => {
  const home = workspace(t);
  const session = "cursor-session";
  const base = join(home, ".cursor/projects/workspace-project-test/agent-transcripts", session);
  copy("cursor-main.jsonl", join(base, `${session}.jsonl`));
  copy("cursor-subagent.jsonl", join(base, "subagents/child.jsonl"));
  copy("cursor-compaction.md", join(base, "compaction/segment_000.md"));
  copy("cursor-other.jsonl", join(home, ".cursor/projects/workspace-other/agent-transcripts/newer/newer.jsonl"));

  const result = run(["--host", "cursor", "--cwd", "/workspace/project.test", "--session", session], { HOME: home });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.host, "cursor");
  assert.equal(output.sessions.length, 3);
  assert.deepEqual(output.gaps, []);
  assert.deepEqual(texts(output), [
    "Cursor verified user marker",
    "Cursor main answer",
    "Cursor failed tool",
    "Cursor child answer",
    "# Compaction summary\n\nCursor compacted evidence.",
  ]);
  assert.equal(output.sessions.every(({ path }) => path.startsWith(realpathSync(base))), true);
});

test("OMP follows the active branch and includes associated child transcripts", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  copy("omp-main.jsonl", main);
  copy("omp-child.jsonl", join(sessionRoot, "-workspace-project/session/child.jsonl"));
  copy("omp-abandoned-child.jsonl", join(sessionRoot, "-workspace-project/session/abandoned.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.sessions.length, 2);
  assert.deepEqual(texts(output), [
    "OMP verified user marker",
    "OMP main answer",
    "OMP failed tool",
    "OMP compacted evidence",
    "OMP final answer",
    "OMP child answer",
  ]);
  assert.equal(texts(output).includes("OMP abandoned answer"), false);
  assert.equal(output.sessions[0].records.find(({ text }) => text === "OMP failed tool").kind, "tool-error");
  assert.deepEqual(output.gaps, []);
  assert.equal(output.sessions.filter(({ path }) => path.endsWith("/abandoned.jsonl")).length, 0);
  assert.equal(output.sessions.flatMap(({ records }) => records).filter(({ kind }) => kind === "tool-error").length, 1);
});

test("OMP accepts skill-prompt-only user input and skips unrelated custom messages", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  copy("omp-skill-prompt.jsonl", main);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).sessions[0].records, [
    { line: 4, kind: "user", text: "OMP skill prompt marker\nSkill command instructions" },
    { line: 5, kind: "assistant", text: "OMP skill answer" },
  ]);
});

test("OMP rejects userless sessions with unrelated custom messages", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  mkdirSync(dirname(main), { recursive: true });
  writeFileSync(main, [
    { type: "session", version: 3, id: "omp-userless-session", cwd: "/workspace/project" },
    { type: "custom_message", id: "custom1", parentId: null, customType: "notification", content: "OMP unrelated custom message" },
    { type: "message", id: "a1", parentId: "custom1", message: { role: "assistant", content: [{ type: "text", text: "OMP userless answer" }] } },
    { type: "model_usage", id: "usage1", parentId: "a1", activeLeafId: "a1", purpose: "late", api: "test", provider: "test", model: "test", usage: {}, stopReason: "stop" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsupported OMP transcript schema/);
  assert.equal(result.stdout, "");
});

test("OMP accepts sessions from its XDG data root", (t) => {
  const home = workspace(t);
  const xdgData = join(home, "xdg-data");
  const main = join(xdgData, "omp/sessions/-workspace-project/session.jsonl");
  copy("omp-main.jsonl", main);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    XDG_DATA_HOME: xdgData,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sessions[0].path, realpathSync(main));
});

test("OMP verifies workspace metadata for explicit transcripts outside discovery roots", (t) => {
  const home = workspace(t);
  const main = join(home, "exported/session.jsonl");
  copy("omp-main.jsonl", main);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], { HOME: home });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.sessions[0].path, realpathSync(main));
  assert.deepEqual(texts(output), [
    "OMP verified user marker",
    "OMP main answer",
    "OMP failed tool",
    "OMP compacted evidence",
    "OMP final answer",
  ]);

  const mismatch = run(["--host", "omp", "--cwd", "/workspace/other", "--session", main], { HOME: home });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /mismatched OMP transcript/);
  assert.equal(mismatch.stdout, "");
});

test("OMP treats an explicit null active leaf as cleared history", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  copy("omp-null-leaf.jsonl", main);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsupported OMP transcript schema/);
});

test("OMP falls back when a persisted active leaf no longer exists", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  copy("omp-missing-leaf.jsonl", main);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(texts(JSON.parse(result.stdout)), ["Fallback OMP user", "Fallback OMP answer"]);
});

test("OMP rejects an associated child transcript from another workspace", (t) => {
  const home = workspace(t);
  const sessionRoot = join(home, ".omp/agent/sessions");
  const main = join(sessionRoot, "-workspace-project/session.jsonl");
  copy("omp-main.jsonl", main);
  copy("omp-child-other.jsonl", join(sessionRoot, "-workspace-project/session/child.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mismatched OMP transcript/);
});

test("OMP reports children whose parent branch association cannot be proven", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  copy("omp-child.jsonl", join(home, "session/child.jsonl"));
  const unknown = join(home, "session/unknown.jsonl");
  copy("omp-child.jsonl", unknown);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.sessions.length, 2);
  assert.equal(output.gaps.length, 1);
  assert.ok(output.gaps[0].includes(realpathSync(unknown)));
  assert.match(output.gaps[0], /association.*not established/);
});

test("OMP recursively follows active child task results, including async progress", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  const child = join(home, "session/child.jsonl");
  mkdirSync(dirname(child), { recursive: true });
  writeFileSync(child, [
    { type: "session", id: "child", cwd: "/workspace/project", parentSession: main },
    { type: "message", id: "a", parentId: null, message: { role: "assistant", content: [
      { type: "text", text: "Active child" },
      { type: "toolCall", id: "call", name: "task", arguments: {} },
    ] } },
    { type: "message", id: "r", parentId: "a", message: { role: "toolResult", toolCallId: "call", toolName: "task", content: [], details: { progress: [{ id: "child.active" }] } } },
    { type: "message", id: "old", parentId: "a", message: { role: "assistant", content: [{ type: "toolCall", id: "old-call", name: "task", arguments: {} }] } },
    { type: "message", id: "old-r", parentId: "old", message: { role: "toolResult", toolCallId: "old-call", toolName: "task", content: [], details: { results: [{ id: "child.abandoned" }] } } },
    { type: "model_usage", id: "usage", parentId: "old-r", activeLeafId: "r" },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  copy("omp-child.jsonl", join(home, "session/child.active.jsonl"));
  copy("omp-child.jsonl", join(home, "session/child.abandoned.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), [realpathSync(main), realpathSync(child), realpathSync(join(home, "session/child.active.jsonl"))]);
  assert.deepEqual(output.gaps, []);
});

test("OMP retains a deeply nested child chain without following directory symlinks or cycles", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  let directory = join(home, "session");
  const expected = [realpathSync(main)];
  for (let index = 0; index < 6; index++) {
    const name = index === 0 ? "child" : `nested${index}`;
    const child = join(directory, `${name}.jsonl`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(child, [
      { type: "session", id: name, cwd: "/workspace/project" },
      { type: "message", id: "a", parentId: null, message: { role: "assistant", content: [
        { type: "text", text: `Nested evidence ${index}` },
        { type: "toolCall", id: "call", name: "task", arguments: {} },
      ] } },
      { type: "message", id: "r", parentId: "a", message: { role: "toolResult", toolCallId: "call", content: [],
        details: { results: [{ id: index === 5 ? "child" : `nested${index + 1}` }] } } },
    ].map((entry) => JSON.stringify(entry)).join("\n"));
    expected.push(realpathSync(child));
    directory = join(directory, name);
  }
  copy("omp-child.jsonl", join(home, "outside/unknown.jsonl"));
  symlinkSync(join(home, "outside"), join(home, "session/escape"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), expected);
  assert.deepEqual(texts(output).filter((text) => text.startsWith("Nested evidence")), [
    "Nested evidence 0", "Nested evidence 1", "Nested evidence 2",
    "Nested evidence 3", "Nested evidence 4", "Nested evidence 5",
  ]);
  assert.deepEqual(output.gaps, []);
});

test("OMP preserves active evidence with unrelated and abandoned dangling child symlinks", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  copy("omp-child.jsonl", join(home, "session/child.jsonl"));
  for (const name of ["unknown", "abandoned"]) {
    symlinkSync(join(home, `session/${name}.missing`), join(home, `session/${name}.jsonl`));
  }

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), [realpathSync(main), realpathSync(join(home, "session/child.jsonl"))]);
  assert.ok(texts(output).includes("OMP final answer"));
  assert.ok(texts(output).includes("OMP child answer"));
  assert.equal(output.gaps.length, 2);
  for (const name of ["unknown", "abandoned"]) {
    assert.ok(output.gaps.some((gap) => gap.includes(`/${name}.jsonl`) && gap.includes("ENOENT")));
  }
});

for (const previouslyExcluded of [false, true]) {
  test(`OMP rejects a dangling active child${previouslyExcluded ? " previously reached through an abandoned branch" : ""}`, (t) => {
    const home = workspace(t);
    const main = join(home, "session.jsonl");
    copy("omp-main.jsonl", main);
    mkdirSync(join(home, "session"));
    symlinkSync(join(home, "session/missing.data"), join(home, "session/child.jsonl"));
    if (previouslyExcluded) copy("omp-main.jsonl", join(home, "session/abandoned.jsonl"));

    const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /ENOENT/);
    assert.ok(result.stderr.includes("/session/child.jsonl"));
  });
}

test("OMP rejects child transcript symlinks escaping the verified artifact directory", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  const outside = join(home, "outside.jsonl");
  copy("omp-child.jsonl", outside);
  mkdirSync(join(home, "session"));
  symlinkSync(outside, join(home, "session/child.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /outside the verified OMP child root/);
  assert.equal(result.stdout, "");
});

test("OMP retains a proven child through a contained canonical symlink", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  const stored = join(home, "session/stored.data");
  copy("omp-child.jsonl", stored);
  symlinkSync(stored, join(home, "session/child.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.sessions[1].path, realpathSync(stored));
  assert.deepEqual(output.gaps, []);
});

for (const childId of ["missing", "../outside", "ambiguous"]) {
  test(`OMP reports an unresolved ${childId} task transcript without including alternatives`, (t) => {
    const home = workspace(t);
    const main = join(home, "session.jsonl");
    const child = join(home, "session/child.jsonl");
    copy("omp-main.jsonl", main);
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(child, [
      { type: "session", id: "child", cwd: "/workspace/project" },
      { type: "message", id: "a", parentId: null, message: { role: "assistant", content: [
        { type: "text", text: "Child answer" },
        { type: "toolCall", id: "call", name: "task", arguments: {} },
      ] } },
      { type: "message", id: "r", parentId: "a", message: { role: "toolResult", toolCallId: "call", content: [], details: { results: [{ id: childId }] } } },
    ].map((entry) => JSON.stringify(entry)).join("\n"));
    if (childId === "ambiguous") {
      copy("omp-child.jsonl", join(home, "session/ambiguous.jsonl"));
      copy("omp-child.jsonl", join(home, "session/child/ambiguous.jsonl"));
    } else {
      copy("omp-child.jsonl", join(home, "outside.jsonl"));
    }

    const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main]);

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.sessions.length, 2);
    assert.ok(output.gaps.some((gap) => gap.includes(childId) && /association.*not established/.test(gap)));
    assert.equal(texts(output).includes("OMP child answer"), false);
  });
}

test("Cursor rejects paths outside the verified workspace", (t) => {
  const home = workspace(t);
  const outside = join(home, "outside/session.jsonl");
  copy("cursor-main.jsonl", outside);
  const result = run(["--host", "cursor", "--cwd", "/workspace/project", "--session", outside], { HOME: home });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /outside the verified Cursor workspace root/);
});

test("requested malformed and unidentified sessions fail closed", (t) => {
  const home = workspace(t);
  const base = join(home, ".cursor/projects/workspace-project/agent-transcripts");
  const malformed = join(base, "bad/bad.jsonl");
  mkdirSync(dirname(malformed), { recursive: true });
  writeFileSync(malformed, "{not json}\n");

  const bad = run(["--host", "cursor", "--cwd", "/workspace/project", "--session", "bad"], { HOME: home });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /malformed JSONL/);

  const missing = run(["--host", "cursor", "--cwd", "/workspace/project", "--session", "missing"], { HOME: home });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /cannot identify requested Cursor session/);
});

for (const [host, rootPath, envKey] of [
  ["claude", ".claude/projects", "CLAUDE_CONFIG_DIR"],
  ["codex", ".codex/sessions", "CODEX_HOME"],
  ["cursor", ".cursor/projects/workspace-project/agent-transcripts", null],
  ["omp", ".omp/agent/sessions", "PI_CODING_AGENT_SESSION_DIR"],
]) {
  for (const location of ["ordinary", "contained", "outside"]) {
    test(`${host} ID lookup ${location === "outside" ? "rejects an escaping symlink" : `accepts an ${location} transcript`}`, (t) => {
      const home = workspace(t);
      const root = join(home, rootPath);
      const id = `${host}-session`;
      const selected = host === "cursor" ? join(root, id, `${id}.jsonl`) : join(root, `${id}.jsonl`);
      const target = location === "ordinary" ? selected
        : join(location === "contained" ? root : home, "stored.jsonl");
      copy(`${host}-main.jsonl`, target);
      if (location !== "ordinary") {
        mkdirSync(dirname(selected), { recursive: true });
        symlinkSync(target, selected);
      }
      const env = { HOME: home };
      if (envKey) env[envKey] = host === "omp" ? root : dirname(root);

      const result = run(["--host", host, "--cwd", "/workspace/project", "--session", id], env);

      if (location === "outside") {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /cannot identify requested .* session/);
        assert.equal(result.stdout, "");
      } else {
        assert.equal(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        assert.equal(output.sessions[0].path, realpathSync(target));
      }
    });
  }
}

for (const [host, metadata, message, envKey] of [
  ["claude", { sessionId: "resumed-session", cwd: "/workspace/project", type: "user" }, { message: { role: "user", content: "Resumed Claude evidence" } }, "CLAUDE_CONFIG_DIR"],
  ["codex", { type: "session_meta", payload: { id: "resumed-session", cwd: "/workspace/project" } }, { type: "response_item", payload: { type: "message", role: "user", content: "Resumed Codex evidence" } }, "CODEX_HOME"],
  ["omp", { type: "session", id: "resumed-session", cwd: "/workspace/project" }, { type: "message", id: "u1", parentId: null, message: { role: "user", content: "Resumed OMP evidence" } }, "PI_CODING_AGENT_SESSION_DIR"],
]) {
  test(`${host} resolves a resumed session ID from metadata when its filename differs`, (t) => {
    const home = workspace(t);
    const root = join(home, "sessions");
    const directory = host === "claude" ? join(root, "projects") : host === "codex" ? join(root, "sessions") : root;
    mkdirSync(directory, { recursive: true });
    const session = join(directory, "original-filename.jsonl");
    const records = host === "claude" ? [{ ...metadata, ...message }] : [metadata, message];
    writeFileSync(session, records.map((record) => JSON.stringify(record)).join("\n"));
    writeFileSync(join(directory, "unrelated.jsonl"), "{not json}\n");
    symlinkSync(join(directory, "missing.jsonl"), join(directory, "dangling.jsonl"));
    const otherWorkspace = structuredClone(records);
    if (host === "codex") otherWorkspace[0].payload.cwd = "/workspace/other";
    else otherWorkspace[0].cwd = "/workspace/other";
    writeFileSync(join(directory, "other-workspace.jsonl"), otherWorkspace.map((record) => JSON.stringify(record)).join("\n"));
    if (host === "claude") {
      const child = join(directory, "original-filename", "subagents", "child.jsonl");
      mkdirSync(dirname(child), { recursive: true });
      writeFileSync(child, JSON.stringify({ ...metadata, cwd: "/workspace/project/nested", isSidechain: true, message: { role: "assistant", content: "Resumed Claude child" } }));
    }

    const result = run(["--host", host, "--cwd", "/workspace/project", "--session", "resumed-session"], {
      HOME: home,
      [envKey]: root,
    });

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.sessions[0].path, realpathSync(session));
    assert.deepEqual(texts(output), host === "claude"
      ? ["Resumed Claude evidence", "Resumed Claude child"]
      : [host === "omp" ? "Resumed OMP evidence" : "Resumed Codex evidence"]);
  });

  test(`${host} stops unrelated metadata lookup before a large malformed tail`, (t) => {
    const home = workspace(t);
    const root = join(home, "sessions");
    const directory = host === "claude" ? join(root, "projects") : host === "codex" ? join(root, "sessions") : root;
    mkdirSync(directory, { recursive: true });
    const session = join(directory, "original-filename.jsonl");
    const records = host === "claude" ? [{ ...metadata, ...message }] : [metadata, message];
    const prefix = `${JSON.stringify({ padding: "é".repeat(40000) })}\r\n\r\n`;
    writeFileSync(session, prefix + records.map((record) => JSON.stringify(record)).join("\n"));
    const unrelated = join(directory, "resumed-session.jsonl");
    for (const mismatch of ["identity", "workspace", ...(host === "claude" ? ["sidechain"] : [])]) {
      const header = structuredClone(metadata);
      const identity = host === "codex" ? header.payload : header;
      if (mismatch === "identity") identity[host === "claude" ? "sessionId" : "id"] = "another-session";
      else if (mismatch === "workspace") identity.cwd = "/workspace/other";
      else identity.isSidechain = true;
      writeFileSync(unrelated, `${JSON.stringify(header)}\n{${"malformed tail ".repeat(100000)}`);

      const result = run(["--host", host, "--cwd", "/workspace/project", "--session", "resumed-session"], {
        HOME: home,
        [envKey]: root,
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).sessions[0].path, realpathSync(session));
    }
  });

  test(`${host} rejects duplicate metadata identities even with a malformed tail`, (t) => {
    const home = workspace(t);
    const root = join(home, "sessions");
    const directory = host === "claude" ? join(root, "projects") : host === "codex" ? join(root, "sessions") : root;
    mkdirSync(directory, { recursive: true });
    const records = host === "claude" ? [{ ...metadata, ...message }] : [metadata, message];
    writeFileSync(join(directory, "original.jsonl"), records.map((record) => JSON.stringify(record)).join("\n"));
    writeFileSync(join(directory, "duplicate.jsonl"), `${JSON.stringify(metadata)}\n{malformed tail}`);

    const result = run(["--host", host, "--cwd", "/workspace/project", "--session", "resumed-session"], {
      HOME: home,
      [envKey]: root,
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot identify requested .* session/);
    assert.equal(result.stdout, "");
  });

  test(`${host} fully validates selected transcripts after metadata lookup`, (t) => {
    const home = workspace(t);
    const root = join(home, "sessions");
    const directory = host === "claude" ? join(root, "projects") : host === "codex" ? join(root, "sessions") : root;
    mkdirSync(directory, { recursive: true });
    const session = join(directory, "original-filename.jsonl");
    const records = host === "claude" ? [{ ...metadata, ...message }] : [metadata, message];
    writeFileSync(session, `${records.map((record) => JSON.stringify(record)).join("\n")}\n{malformed tail}`);
    for (const request of ["resumed-session", session]) {
      const result = run(["--host", host, "--cwd", "/workspace/project", "--session", request], {
        HOME: home,
        [envKey]: root,
      });

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, new RegExp(`malformed JSONL at .*:${records.length + 1}`));
      assert.equal(result.stdout, "");
    }
  });
}

test("metadata lookup rejects duplicate session identities", (t) => {
  const home = workspace(t);
  const root = join(home, "sessions");
  mkdirSync(root);
  const header = JSON.stringify({ type: "session", id: "resumed-session", cwd: "/workspace/project" });
  writeFileSync(join(root, "first.jsonl"), header);
  writeFileSync(join(root, "second.jsonl"), header);

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", "resumed-session"], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: root,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot identify requested omp session/);
});

test("metadata lookup rejects symlinks outside verified session roots", (t) => {
  const home = workspace(t);
  const root = join(home, ".omp/agent/sessions");
  mkdirSync(root, { recursive: true });
  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, [
    { type: "session", id: "resumed-session", cwd: "/workspace/project" },
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "Outside evidence" } },
  ].map((record) => JSON.stringify(record)).join("\n"));
  symlinkSync(outside, join(root, "link.jsonl"));

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", "resumed-session"], {
    HOME: home,
    PI_CODING_AGENT_SESSION_DIR: root,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot identify requested omp session/);
});

for (const host of ["claude", "codex", "omp"]) {
  test(`${host} verifies requested identity rather than a filename substring`, (t) => {
    const home = workspace(t);
    const root = join(home, "sessions");
    const directory = host === "claude" ? join(root, "projects") : host === "codex" ? join(root, "sessions") : root;
    mkdirSync(directory, { recursive: true });
    const records = (id) => host === "claude"
      ? [{ type: "user", sessionId: id, cwd: "/workspace/project", message: { role: "user", content: "Verified identity" } }]
      : host === "codex"
        ? [{ type: "session_meta", payload: { id, cwd: "/workspace/project" } },
          { type: "response_item", payload: { type: "message", role: "user", content: "Verified identity" } }]
        : [{ type: "session", id, cwd: "/workspace/project" },
          { type: "message", id: "u", parentId: null, message: { role: "user", content: "Verified identity" } }];
    const env = { HOME: home, [host === "claude" ? "CLAUDE_CONFIG_DIR" : host === "codex" ? "CODEX_HOME" : "PI_CODING_AGENT_SESSION_DIR"]: root };
    const args = ["--host", host, "--cwd", "/workspace/project", "--session", "wanted"];
    for (const filename of ["backup-wanted.jsonl", "wanted.jsonl"]) {
      const path = join(directory, filename);
      writeFileSync(path, records("other").map((record) => JSON.stringify(record)).join("\n"));
      const rejected = run(args, env);
      assert.notEqual(rejected.status, 0);
      assert.equal(rejected.stdout, "");
    }
    const verified = join(directory, "resumed.jsonl");
    writeFileSync(verified, records("wanted").map((record) => JSON.stringify(record)).join("\n"));
    const accepted = run(args, env);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).sessions[0].path, realpathSync(verified));
    assert.deepEqual(texts(JSON.parse(accepted.stdout)), ["Verified identity"]);

    writeFileSync(join(directory, "wanted.jsonl"), records("wanted").map((record) => JSON.stringify(record)).join("\n"));
    const ambiguous = run(args, env);
    assert.notEqual(ambiguous.status, 0);
    assert.equal(ambiguous.stdout, "");
  });
}

for (const host of ["claude", "codex"]) {
  test(`${host} verifies exported log host and workspace without expanding ID discovery`, (t) => {
    const home = workspace(t);
    const exported = join(home, "exported", "session.jsonl");
    copy(`${host}-main.jsonl`, exported);
    const args = ["--host", host, "--cwd", "/workspace/project", "--session", exported];
    const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
    const accepted = run(args, env);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).sessions[0].path, realpathSync(exported));
    assert.ok(texts(JSON.parse(accepted.stdout)).includes(host === "claude" ? "Claude user marker" : "Codex user marker"));

    copy(`${host}-other.jsonl`, exported);
    const mismatch = run(args, env);
    assert.notEqual(mismatch.status, 0);
    assert.equal(mismatch.stdout, "");
    copy(`${host === "claude" ? "codex" : "claude"}-main.jsonl`, exported);
    const wrongHost = run(args, env);
    assert.notEqual(wrongHost.status, 0);
    assert.equal(wrongHost.stdout, "");
    copy(`${host}-main.jsonl`, exported);
    const undiscovered = run(["--host", host, "--cwd", "/workspace/project", "--session", "session"], env);
    assert.notEqual(undiscovered.status, 0);
    assert.equal(undiscovered.stdout, "");
  });
}

for (const [host, kind] of [["claude", "subagents"], ["cursor", "subagents"], ["cursor", "compaction"]]) {
  for (const location of ["outside", "inside", "..legitimate"]) {
    const contained = location !== "outside";
    test(`${host} ${kind} ${contained ? `retain ${location}` : "reject escaping"} symlink evidence`, (t) => {
      const home = workspace(t);
      const directory = host === "claude"
        ? join(home, ".claude/projects/workspace")
        : join(home, ".cursor/projects/workspace-project/agent-transcripts/session");
      const main = join(directory, "session.jsonl");
      copy(`${host}-main.jsonl`, main);
      const boundary = host === "claude" ? join(directory, "session") : directory;
      const child = join(boundary, kind, kind === "compaction" ? "summary.md" : "child.jsonl");
      const stored = join(contained ? boundary : home, location === "..legitimate" ? "..legitimate/stored.data" : "stored.data");
      copy(kind === "compaction" ? "cursor-compaction.md" : `${host === "claude" ? "claude-main" : "cursor-subagent"}.jsonl`, stored);
      mkdirSync(dirname(child), { recursive: true });
      symlinkSync(stored, child);

      const result = run(["--host", host, "--cwd", "/workspace/project", "--session", main], { HOME: home });
      if (contained) {
        assert.equal(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        assert.equal(output.sessions.length, 2);
        assert.equal(output.sessions[1].path, realpathSync(stored));
        assert.ok(output.sessions[1].records.length > 0);
      } else {
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout, "");
      }
    });
  }
}

test("OMP preserves active evidence when unrelated and abandoned children are malformed", (t) => {
  const home = workspace(t);
  const main = join(home, "session.jsonl");
  copy("omp-main.jsonl", main);
  copy("omp-child.jsonl", join(home, "session/child.jsonl"));
  for (const name of ["unknown", "abandoned"]) writeFileSync(join(home, `session/${name}.jsonl`), "{not json}\n");

  const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], { HOME: home });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), [realpathSync(main), realpathSync(join(home, "session/child.jsonl"))]);
  assert.ok(texts(output).includes("OMP final answer"));
  assert.ok(texts(output).includes("OMP child answer"));
  assert.equal(output.gaps.length, 2);
  for (const name of ["unknown", "abandoned"]) assert.ok(output.gaps.some((gap) => gap.includes(realpathSync(join(home, `session/${name}.jsonl`)))));
});

for (const required of ["main", "active child", "previously excluded child"]) {
  test(`OMP fails closed for a malformed ${required}`, (t) => {
    const home = workspace(t);
    const main = join(home, "session.jsonl");
    copy("omp-main.jsonl", main);
    const child = join(home, "session/child.jsonl");
    copy("omp-child.jsonl", child);
    writeFileSync(required === "main" ? main : child, "{not json}\n");
    if (required === "previously excluded child") symlinkSync(child, join(home, "session/abandoned.jsonl"));

    const result = run(["--host", "omp", "--cwd", "/workspace/project", "--session", main], { HOME: home });

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(required === "main" ? realpathSync(main) : realpathSync(child)));
  });
}

test("Antigravity normalizes user, planner, and error steps and reports missing workspace metadata", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const main = join(appData, "brain", "conv-main", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(main), { recursive: true });
  writeFileSync(main, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Agy user marker" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "ERROR", error: "Agy tool error marker" },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "ERROR", content: "Agy content error marker" },
    { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Agy assistant marker" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const result = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-main"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.host, "agy");
  assert.equal(output.sessions.length, 1);
  assert.equal(output.sessions[0].path, realpathSync(main));
  assert.deepEqual(output.sessions[0].records, [
    { line: 1, kind: "user", text: "Agy user marker" },
    { line: 3, kind: "tool-error", text: "Agy tool error marker" },
    { line: 4, kind: "tool-error", text: "Agy content error marker" },
    { line: 5, kind: "assistant", text: "Agy assistant marker" },
  ]);
  assert.equal(output.gaps.length, 1);
  assert.match(output.gaps[0], /workspaceUris/);
});

test("Antigravity resolves truncated_fields from transcript_full.jsonl and reports a gap when full log is unavailable or malformed", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const logsDir = join(appData, "brain", "conv-trunc", ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const main = join(logsDir, "transcript.jsonl");
  const full = join(logsDir, "transcript_full.jsonl");
  writeFileSync(main, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Run check" },
    { step_index: 1, source: "MODEL", type: "GENERIC", status: "ERROR", content: "short...", truncated_fields: ["content"] },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "cut...", truncated_fields: ["content"] },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(full, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Run check" },
    { step_index: 1, source: "MODEL", type: "GENERIC", status: "ERROR", content: "Full untruncated error output" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Full untruncated assistant reply" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const resolved = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-trunc"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  const resolvedOut = JSON.parse(resolved.stdout);
  assert.deepEqual(resolvedOut.sessions[0].records, [
    { line: 1, kind: "user", text: "Run check" },
    { line: 2, kind: "tool-error", text: "Full untruncated error output" },
    { line: 3, kind: "assistant", text: "Full untruncated assistant reply" },
  ]);

  // Malformed transcript_full.jsonl reports a gap and keeps truncated records.
  writeFileSync(full, "{malformed\n");
  const malformed = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-trunc"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(malformed.status, 0, malformed.stderr);
  const malformedOut = JSON.parse(malformed.stdout);
  assert.ok(texts(malformedOut).includes("short..."));
  assert.ok(malformedOut.gaps.some((gap) => /transcript_full\.jsonl/.test(gap)));

  // Missing transcript_full.jsonl reports a gap and keeps truncated records.
  rmSync(full);
  const missing = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-trunc"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(missing.status, 0, missing.stderr);
  const missingOut = JSON.parse(missing.stdout);
  assert.ok(missingOut.gaps.some((gap) => /transcript_full\.jsonl/.test(gap)));
});

test("Antigravity recursively traverses subagent transcripts and verifies workspaceUris", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const writeTranscript = (id, entries) => {
    const file = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };
  const writeSubagentMeta = (parentId, name, payload) => {
    const file = join(brain, parentId, ".system_generated", "subagents", `${name}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(payload));
    return file;
  };

  const main = writeTranscript("conv-root", [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Root prompt" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Root answer" },
  ]);
  const child = writeTranscript("conv-child", [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "Subagent brief" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Child answer" },
  ]);
  const grandchild = writeTranscript("conv-grandchild", [
    { step_index: 0, source: "MODEL", type: "GENERIC", status: "ERROR", error: "Grandchild error" },
  ]);
  writeSubagentMeta("conv-root", "sub-1", {
    conversationId: "conv-child",
    workspaceUris: ["file:///workspace/project/packages/api"],
  });
  writeSubagentMeta("conv-child", "sub-2", {
    conversationId: "conv-grandchild",
    workspaceUris: ["file:///workspace/project/.worktrees/wt1"],
  });
  // Cycle back to root must not infinite-loop.
  writeSubagentMeta("conv-grandchild", "sub-cycle", {
    conversationId: "conv-root",
    workspaceUris: ["file:///workspace/project"],
  });

  const result = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-root"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), [
    realpathSync(main),
    realpathSync(child),
    realpathSync(grandchild),
  ]);
  assert.deepEqual(texts(output), ["Root prompt", "Root answer", "Child answer", "Grandchild error"]);
  assert.deepEqual(output.gaps, []);

  // Workspace mismatch fails closed.
  const mismatch = run(["--host", "agy", "--cwd", "/workspace/other", "--session", "conv-root"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(mismatch.status, 0);
  assert.equal(mismatch.stdout, "");
  assert.match(mismatch.stderr, /mismatched agy transcript workspace/);
});

test("Antigravity rejects escaping child transcripts and malformed subagent metadata", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const main = join(brain, "conv-root", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(main), { recursive: true });
  writeFileSync(main, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Root" }) + "\n");

  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Secret" }) + "\n");
  const childLog = join(brain, "conv-escape", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(childLog), { recursive: true });
  symlinkSync(outside, childLog);

  const meta = join(brain, "conv-root", ".system_generated", "subagents", "sub-1.json");
  mkdirSync(dirname(meta), { recursive: true });
  writeFileSync(meta, JSON.stringify({ conversationId: "conv-escape", workspaceUris: ["file:///workspace/project"] }));

  const escaped = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-root"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(escaped.status, 0);
  assert.equal(escaped.stdout, "");
  assert.match(escaped.stderr, /outside the verified agy brain root/);

  // Contained symlink inside brain root is accepted.
  const contained = join(brain, "conv-escape", ".system_generated", "logs", "stored.jsonl");
  writeFileSync(contained, JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Contained child" }) + "\n");
  rmSync(childLog);
  symlinkSync(contained, childLog);
  const ok = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-root"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(texts(JSON.parse(ok.stdout)).includes("Contained child"));

  // Malformed subagent JSON fails closed.
  writeFileSync(meta, "{not json");
  const badMeta = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-root"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(badMeta.status, 0);
  assert.equal(badMeta.stdout, "");
  assert.match(badMeta.stderr, /malformed agy subagent metadata/);
});

test("Antigravity refuses mtime guessing, honors AGY_CONVERSATION_ID and default brain roots, and fails closed on bad paths or JSONL", (t) => {
  const home = workspace(t);
  const cliRoot = join(home, ".gemini", "antigravity-cli", "brain");
  const legacyRoot = join(home, ".gemini", "antigravity", "brain");
  const first = join(cliRoot, "conv-one", ".system_generated", "logs", "transcript.jsonl");
  const second = join(legacyRoot, "conv-two", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(first), { recursive: true });
  mkdirSync(dirname(second), { recursive: true });
  writeFileSync(first, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "First conv" }) + "\n");
  writeFileSync(second, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Second conv" }) + "\n");

  // Omitted --session and AGY_CONVERSATION_ID refuses to guess by mtime.
  const noId = run(["--host", "agy", "--cwd", "/workspace/project"], {
    HOME: home,
    AGY_APP_DATA_DIR: "",
    AGY_CONVERSATION_ID: "",
  });
  assert.equal(noId.status, 0, noId.stderr);
  const noIdOut = JSON.parse(noId.stdout);
  assert.deepEqual(noIdOut.sessions, []);
  assert.match(noIdOut.gaps[0], /current agy session identity is unavailable/);

  // AGY_CONVERSATION_ID resolves from default ~/.gemini/antigravity-cli/brain.
  const fromEnv = run(["--host", "agy", "--cwd", "/workspace/project"], {
    HOME: home,
    AGY_APP_DATA_DIR: "",
    AGY_CONVERSATION_ID: "conv-one",
  });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.deepEqual(texts(JSON.parse(fromEnv.stdout)), ["First conv"]);

  // Default fallback root ~/.gemini/antigravity/brain resolves conv-two.
  const fromLegacy = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-two"], {
    HOME: home,
    AGY_APP_DATA_DIR: "",
    AGY_CONVERSATION_ID: "",
  });
  assert.equal(fromLegacy.status, 0, fromLegacy.stderr);
  assert.deepEqual(texts(JSON.parse(fromLegacy.stdout)), ["Second conv"]);

  // Explicit conversation directory path and explicit .jsonl path both work.
  const byDir = run(["--host", "agy", "--cwd", "/workspace/project", "--session", join(cliRoot, "conv-one")], { HOME: home });
  assert.equal(byDir.status, 0, byDir.stderr);
  assert.deepEqual(texts(JSON.parse(byDir.stdout)), ["First conv"]);

  // Traversal IDs (including in-root normalized traversal) fail closed.
  for (const badId of ["../outside", "conv-one/../conv-one"]) {
    const traversal = run(["--host", "agy", "--cwd", "/workspace/project", "--session", badId], { HOME: home, AGY_APP_DATA_DIR: "" });
    assert.notEqual(traversal.status, 0);
    assert.match(traversal.stderr, /cannot identify requested agy session/);
  }

  // Escaping symlink for main transcript ID lookup fails closed.
  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Outside" }) + "\n");
  const escapedMain = join(cliRoot, "conv-bad-link", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(escapedMain), { recursive: true });
  symlinkSync(outside, escapedMain);
  const badLink = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-bad-link"], { HOME: home, AGY_APP_DATA_DIR: "" });
  assert.notEqual(badLink.status, 0);
  assert.match(badLink.stderr, /cannot identify requested agy session/);

  // Malformed JSONL fails closed.
  writeFileSync(first, "{not json}\n");
  const badJsonl = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-one"], { HOME: home, AGY_APP_DATA_DIR: "" });
  assert.notEqual(badJsonl.status, 0);
  assert.match(badJsonl.stderr, /malformed JSONL/);
});

test("Antigravity accepts valid tool-only child subagent transcripts and rejects empty or non-Antigravity children", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const parent = join(brain, "conv-parent", ".system_generated", "logs", "transcript.jsonl");
  const child = join(brain, "conv-tool-only", ".system_generated", "logs", "transcript.jsonl");
  const meta = join(brain, "conv-parent", ".system_generated", "subagents", "sub-1.json");
  mkdirSync(dirname(parent), { recursive: true });
  mkdirSync(dirname(child), { recursive: true });
  mkdirSync(dirname(meta), { recursive: true });

  writeFileSync(parent, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Parent prompt" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Parent answer" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(child, [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "You are a subagent. Use send_message." },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", thinking: "checking...", tool_calls: [{ name: "run_command" }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 0" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "send_message", args: { Message: "All checks passed" } }] },
    { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "Message sent" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(meta, JSON.stringify({
    conversationId: "conv-tool-only",
    workspaceUris: ["file:///workspace/project"],
  }));

  const ok = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-parent"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(ok.status, 0, ok.stderr);
  const output = JSON.parse(ok.stdout);
  assert.deepEqual(output.sessions.map(({ path }) => path), [realpathSync(parent), realpathSync(child)]);
  assert.deepEqual(output.sessions[0].records, [
    { line: 1, kind: "user", text: "Parent prompt" },
    { line: 2, kind: "assistant", text: "Parent answer" },
  ]);
  assert.deepEqual(output.sessions[1].records, []);
  assert.deepEqual(output.gaps, []);

  // Empty child JSONL fails closed.
  writeFileSync(child, "\n");
  const emptyChild = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-parent"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(emptyChild.status, 0);
  assert.equal(emptyChild.stdout, "");
  assert.match(emptyChild.stderr, /unsupported agy transcript schema/);

  // Non-Antigravity child JSONL fails closed.
  writeFileSync(child, JSON.stringify({ role: "assistant", message: { content: "not agy" } }) + "\n");
  const nonAgyChild = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-parent"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(nonAgyChild.status, 0);
  assert.equal(nonAgyChild.stdout, "");
  assert.match(nonAgyChild.stderr, /unsupported agy transcript schema/);
});

test("Antigravity rejects absolute session directory and brain file paths that symlink outside the verified brain root", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Outside secret" }) + "\n");

  const convDir = join(brain, "conv-esc");
  const transcript = join(convDir, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  symlinkSync(outside, transcript);

  // Absolute conversation directory with escaping transcript symlink must fail closed.
  const byDir = run(["--host", "agy", "--cwd", "/workspace/project", "--session", convDir], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(byDir.status, 0);
  assert.equal(byDir.stdout, "");
  assert.match(byDir.stderr, /outside the verified agy brain root/);

  // Absolute .jsonl file path under brain root that symlinks outside must fail closed.
  const byFile = run(["--host", "agy", "--cwd", "/workspace/project", "--session", transcript], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(byFile.status, 0);
  assert.equal(byFile.stdout, "");
  assert.match(byFile.stderr, /outside the verified agy brain root/);

  // Explicit exported .jsonl outside brain roots still extracts with workspace-verification gap.
  const exported = run(["--host", "agy", "--cwd", "/workspace/project", "--session", outside], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(exported.status, 0, exported.stderr);
  const exportedOut = JSON.parse(exported.stdout);
  assert.deepEqual(texts(exportedOut), ["Outside secret"]);
  assert.ok(exportedOut.gaps.some((gap) => /workspaceUris/.test(gap)));

  // Sibling transcript symlink inside brain root (outside requested conversation directory) must fail closed.
  const convOk = join(brain, "conv-ok", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(convOk), { recursive: true });
  writeFileSync(convOk, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Sibling" }) + "\n");
  const convCross = join(brain, "conv-cross");
  const crossLog = join(convCross, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(crossLog), { recursive: true });
  symlinkSync(convOk, crossLog);
  const crossDir = run(["--host", "agy", "--cwd", "/workspace/project", "--session", convCross], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(crossDir.status, 0);
  assert.equal(crossDir.stdout, "");
  assert.match(crossDir.stderr, /outside the verified agy brain root/);

  // External conversation directory outside brain root (even with self-contained transcript) must fail closed.
  const extConv = join(home, "conv-ext");
  const extLog = join(extConv, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(extLog), { recursive: true });
  writeFileSync(extLog, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "External dir" }) + "\n");
  const extDirRes = run(["--host", "agy", "--cwd", "/workspace/project", "--session", extConv], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(extDirRes.status, 0);
  assert.equal(extDirRes.stdout, "");
  assert.match(extDirRes.stderr, /outside the verified agy brain root/);

  // Intermediate directory symlink escaping brain root fails closed even across symlink/canonical prefix aliases.
  symlinkSync(extConv, join(brain, "conv-link"));
  const aliasAppData = join(home, "alias-data");
  symlinkSync(appData, aliasAppData);
  for (const [envDir, sessionPrefix] of [
    [realpathSync(appData), aliasAppData],
    [aliasAppData, realpathSync(appData)],
  ]) {
    const aliasedFile = join(sessionPrefix, "brain", "conv-link", ".system_generated", "logs", "transcript.jsonl");
    const bypassed = run(["--host", "agy", "--cwd", "/workspace/project", "--session", aliasedFile], {
      HOME: home,
      AGY_APP_DATA_DIR: envDir,
    });
    assert.notEqual(bypassed.status, 0);
    assert.equal(bypassed.stdout, "");
    assert.match(bypassed.stderr, /outside the verified agy brain root/);
  }

  // Exported .jsonl still extracts when an unrelated AGY_APP_DATA_DIR is unreadable (EACCES/EPERM).
  if (process.getuid?.() !== 0) {
    const lockedApp = join(home, "locked-app");
    mkdirSync(join(lockedApp, "brain"), { recursive: true });
    chmodSync(lockedApp, 0o000);
    try {
      const withLockedRoot = run(["--host", "agy", "--cwd", "/workspace/project", "--session", outside], {
        HOME: home,
        AGY_APP_DATA_DIR: lockedApp,
      });
      assert.equal(withLockedRoot.status, 0, withLockedRoot.stderr);
      assert.deepEqual(texts(JSON.parse(withLockedRoot.stdout)), ["Outside secret"]);

      // Explicit conversation-shaped transcript under an unrelated AGY_APP_DATA_DIR also extracts cleanly.
      const withLockedAndConv = run(["--host", "agy", "--cwd", "/workspace/project", "--session", extLog], {
        HOME: home,
        AGY_APP_DATA_DIR: lockedApp,
      });
      assert.equal(withLockedAndConv.status, 0, withLockedAndConv.stderr);
      assert.deepEqual(texts(JSON.parse(withLockedAndConv.stdout)), ["External dir"]);
    } finally {
      chmodSync(lockedApp, 0o700);
    }
  }
});

test("Antigravity extracts nonzero GENERIC command exits as tool-error without flagging exit 0, body quotes, or duplicating ERROR status", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const main = join(appData, "brain", "conv-cmd", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(main), { recursive: true });
  writeFileSync(main, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Run tests" },
    { step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: 2026-12-12T00:00:00Z\nCompleted At: 2026-12-12T00:00:00Z\nCommand exited with code 0.\n\nCommand output:\nCommand exited with code 1." },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Showing lines 1-3 of 3\nCommand exited with code 2." },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: 2026-12-12T00:00:01Z\nCompleted At: 2026-12-12T00:00:02Z\nCommand exited with code 1.\nAssertionError: failed" },
    { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "Duration: 1s\nCommand exited with code 127.\nnot found" },
    { step_index: 5, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 2.\nbare failure" },
    { step_index: 6, source: "MODEL", type: "GENERIC", status: "ERROR", content: "Command exited with code 2.\nSyntax error" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const result = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-cmd"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(result.status, 0, result.stderr);
  const records = JSON.parse(result.stdout).sessions[0].records;
  assert.deepEqual(records, [
    { line: 1, kind: "user", text: "Run tests" },
    { line: 4, kind: "tool-error", text: "Created At: 2026-12-12T00:00:01Z\nCompleted At: 2026-12-12T00:00:02Z\nCommand exited with code 1.\nAssertionError: failed" },
    { line: 5, kind: "tool-error", text: "Duration: 1s\nCommand exited with code 127.\nnot found" },
    { line: 6, kind: "tool-error", text: "Command exited with code 2.\nbare failure" },
    { line: 7, kind: "tool-error", text: "Command exited with code 2.\nSyntax error" },
  ]);
});

test("Antigravity rejects escaping transcript_full.jsonl, escaping subagent metadata symlinks, and invalid child conversationIds", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const convDir = join(brain, "conv-guard");
  const logsDir = join(convDir, ".system_generated", "logs");
  const main = join(logsDir, "transcript.jsonl");
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(main, [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Start" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "cut...", truncated_fields: ["content"] },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const outsideFull = join(home, "outside-full.jsonl");
  writeFileSync(outsideFull, JSON.stringify({ step_index: 1, content: "secret" }) + "\n");
  const fullLink = join(logsDir, "transcript_full.jsonl");
  symlinkSync(outsideFull, fullLink);

  const escFull = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-guard"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(escFull.status, 0);
  assert.equal(escFull.stdout, "");
  assert.match(escFull.stderr, /outside the verified agy log directory/);
  rmSync(fullLink);

  // Switch main to untruncated so subagent guards are exercised cleanly.
  writeFileSync(main, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Start" }) + "\n");
  const subDir = join(convDir, ".system_generated", "subagents");
  mkdirSync(subDir, { recursive: true });
  const outsideMeta = join(home, "outside-meta.json");
  writeFileSync(outsideMeta, JSON.stringify({ conversationId: "conv-x", workspaceUris: ["file:///workspace/project"] }));
  const metaFile = join(subDir, "sub.json");
  symlinkSync(outsideMeta, metaFile);

  const escMeta = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-guard"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.notEqual(escMeta.status, 0);
  assert.equal(escMeta.stdout, "");
  assert.match(escMeta.stderr, /outside the verified agy brain root/);
  rmSync(metaFile);

  for (const badChildId of ["../outside", 123]) {
    writeFileSync(metaFile, JSON.stringify({ conversationId: badChildId, workspaceUris: ["file:///workspace/project"] }));
    const badIdRes = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-guard"], {
      HOME: home,
      AGY_APP_DATA_DIR: appData,
    });
    assert.notEqual(badIdRes.status, 0);
    assert.equal(badIdRes.stdout, "");
    assert.match(badIdRes.stderr, /outside the verified agy brain root/);
  }
});

test("Antigravity extracts CHECKPOINT summaries and reports gaps for missing full-log step_index and missing child transcripts", (t) => {
  const home = workspace(t);
  const appData = join(home, "agy-data");
  const brain = join(appData, "brain");
  const convDir = join(brain, "conv-gaps");
  const logsDir = join(convDir, ".system_generated", "logs");
  const subDir = join(convDir, ".system_generated", "subagents");
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(subDir, { recursive: true });

  writeFileSync(join(logsDir, "transcript.jsonl"), [
    { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Begin" },
    { step_index: 1, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", summary: "Compacted summary" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "short...", truncated_fields: ["content"] },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(join(logsDir, "transcript_full.jsonl"), JSON.stringify({ step_index: 0, content: "Begin" }) + "\n");
  writeFileSync(join(subDir, "missing-child.json"), JSON.stringify({
    conversationId: "conv-absent",
    workspaceUris: ["file:///workspace/project"],
  }));

  const result = run(["--host", "agy", "--cwd", "/workspace/project", "--session", "conv-gaps"], {
    HOME: home,
    AGY_APP_DATA_DIR: appData,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.sessions[0].records, [
    { line: 1, kind: "user", text: "Begin" },
    { line: 2, kind: "summary", text: "Compacted summary" },
    { line: 3, kind: "assistant", text: "short..." },
  ]);
  assert.ok(output.gaps.some((gap) => /truncated step_index 2 not found in transcript_full\.jsonl/.test(gap)));
  assert.ok(output.gaps.some((gap) => /agy subagent conv-absent transcript is missing/.test(gap)));
});

test("Antigravity tolerates ENOTDIR and ELOOP on secondary brain roots and earlier workspaceUris entries", (t) => {
  const home = workspace(t);
  const cliConv = join(home, ".gemini", "antigravity-cli", "brain", "conv-1");
  const main = join(cliConv, ".system_generated", "logs", "transcript.jsonl");
  const subMeta = join(cliConv, ".system_generated", "subagents", "sub.json");
  const matchingCwd = join(home, "real-project");
  const regularFile = join(home, "not-a-dir");
  mkdirSync(dirname(main), { recursive: true });
  mkdirSync(dirname(subMeta), { recursive: true });
  mkdirSync(matchingCwd, { recursive: true });
  writeFileSync(regularFile, "file\n");
  writeFileSync(main, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "Valid session" }) + "\n");
  writeFileSync(subMeta, JSON.stringify({
    workspaceUris: [`file://${regularFile}/subdir`, `file://${matchingCwd}`],
  }));

  // Regular file at ~/.gemini/antigravity triggers ENOTDIR when checking ~/.gemini/antigravity/brain.
  const legacyDir = join(home, ".gemini", "antigravity");
  writeFileSync(legacyDir, "not a directory\n");
  const withEnotdir = run(["--host", "agy", "--cwd", matchingCwd, "--session", "conv-1"], {
    HOME: home,
    AGY_APP_DATA_DIR: "",
  });
  assert.equal(withEnotdir.status, 0, withEnotdir.stderr);
  const enotdirOut = JSON.parse(withEnotdir.stdout);
  assert.deepEqual(texts(enotdirOut), ["Valid session"]);
  assert.deepEqual(enotdirOut.gaps, []);

  // Symlink loop at ~/.gemini/antigravity/brain triggers ELOOP.
  rmSync(legacyDir);
  mkdirSync(legacyDir, { recursive: true });
  const loopBrain = join(legacyDir, "brain");
  symlinkSync(loopBrain, loopBrain);
  const withEloop = run(["--host", "agy", "--cwd", matchingCwd, "--session", "conv-1"], {
    HOME: home,
    AGY_APP_DATA_DIR: "",
  });
  assert.equal(withEloop.status, 0, withEloop.stderr);
  const eloopOut = JSON.parse(withEloop.stdout);
  assert.deepEqual(texts(eloopOut), ["Valid session"]);
  assert.deepEqual(eloopOut.gaps, []);
});

test("path containment helpers handle EPERM, EACCES, missing-path errors, and rethrow unexpected errors deterministically", () => {
  const err = (code) => Object.assign(new Error(code), { code });
  const brain = "/home/user/.gemini/antigravity-cli/brain";
  const inBrainFile = `${brain}/conv-1/.system_generated/logs/transcript.jsonl`;
  const outsideFile = "/var/folders/x/T/exported.jsonl";
  const deniedAncestor = "/var/folders/x";
  const aliasEscape = "/alias/brain/conv-link/.system_generated/logs/transcript.jsonl";

  for (const deniedCode of ["EPERM", "EACCES"]) {
    const stub = (p) => {
      if (p === brain || p === deniedAncestor) throw err(deniedCode);
      if (p === "/alias/brain") return brain;
      if (p === aliasEscape) return "/outside/secret.jsonl";
      return p;
    };
    assert.equal(resolveRoot(brain, stub), brain);
    assert.equal(safeRealpath(brain, stub), null);
    assert.equal(inside(brain, inBrainFile, stub), true);
    assert.equal(inside(brain, outsideFile, stub), false);
    assert.equal(anyAncestorInside(brain, outsideFile, stub), false);
    assert.equal(anyAncestorInside(brain, aliasEscape, stub), true);
  }

  for (const missingCode of ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]) {
    const missingStub = () => { throw err(missingCode); };
    assert.equal(resolveRoot(brain, missingStub), null);
    assert.equal(safeRealpath(brain, missingStub), null);
    assert.equal(inside(brain, inBrainFile, missingStub), false);
    assert.equal(anyAncestorInside(brain, outsideFile, missingStub), false);
  }

  const ioStub = () => { throw err("EIO"); };
  assert.throws(() => safeRealpath(brain, ioStub), /EIO/);
  assert.throws(() => resolveRoot(brain, ioStub), /EIO/);
});
