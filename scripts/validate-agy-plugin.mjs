#!/usr/bin/env node
// Runs `agy plugin validate --json <target>` and enforces strict mode while
// allowing only the known multi-tool repo-root AGENTS.md warning documented in
// https://antigravity.google/docs/build-plugins.md#warnings-in-multi-tool-repositories.

import { spawnSync } from "node:child_process";

const target = process.argv[2] ?? ".";
const bin = process.env.AGY_BIN || "agy";

const isKnownRootAgentsWarning = finding =>
  finding &&
  finding.severity === "warning" &&
  finding.file === "AGENTS.md" &&
  typeof finding.message === "string" &&
  finding.message.includes("plugins load rules only from rules/");

const result = spawnSync(bin, ["plugin", "validate", "--json", target], {
  encoding: "utf8",
});

if (result.error) {
  process.stderr.write(`validate-agy-plugin: failed to run ${bin}: ${result.error.message}\n`);
  process.exit(1);
}

let report;
try {
  report = JSON.parse(result.stdout);
} catch (error) {
  process.stderr.write(`validate-agy-plugin: invalid JSON from ${bin}: ${error.message}\n`);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(1);
}

const findings = Array.isArray(report?.findings) ? report.findings : null;
if (!findings) {
  process.stderr.write(`validate-agy-plugin: missing findings array in JSON report from ${bin}\n`);
  process.exit(1);
}

const blocking = findings.filter(finding => {
  if (!finding || typeof finding !== "object") return true;
  if (finding.severity === "error") return true;
  if (finding.severity === "warning") return !isKnownRootAgentsWarning(finding);
  return false;
});

if (blocking.length > 0 || result.status !== 0) {
  for (const finding of blocking) {
    process.stderr.write(`[${finding.severity ?? "unknown"}] ${finding.file ?? "<unknown>"}: ${finding.message ?? JSON.stringify(finding)}\n`);
  }
  if (result.status !== 0 && blocking.length === 0) {
    process.stderr.write(`validate-agy-plugin: ${bin} exited with status ${result.status}\n`);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  process.exit(1);
}

const ignored = findings.filter(isKnownRootAgentsWarning).length;
const skillCount = report?.components?.skills ?? 0;
process.stdout.write(`validate-agy-plugin: ok (${skillCount} skills; ${ignored} known multi-tool AGENTS.md warning allowed)\n`);
