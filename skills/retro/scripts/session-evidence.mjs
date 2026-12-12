#!/usr/bin/env node

import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const AGY_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const AGY_NONZERO_EXIT = /^(?:(?:Created At|Completed At|Duration):[^\r\n]*\r?\n)*Command exited with code [1-9]\d*\./;
const MISSING_PATH_ERRORS = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);
const DENIED_PATH_ERRORS = new Set(["EPERM", "EACCES"]);
const agyTranscriptPath = (convDir) => join(convDir, ".system_generated", "logs", "transcript.jsonl");

export function safeRealpath(path, realpath = realpathSync) {
  try {
    return realpath(path);
  } catch (error) {
    if (MISSING_PATH_ERRORS.has(error?.code) || DENIED_PATH_ERRORS.has(error?.code)) return null;
    throw error;
  }
}

export function resolveRoot(root, realpath = realpathSync) {
  try {
    return realpath(root);
  } catch (error) {
    if (MISSING_PATH_ERRORS.has(error?.code)) return null;
    if (DENIED_PATH_ERRORS.has(error?.code)) return resolve(root);
    throw error;
  }
}

export function anyAncestorInside(root, target, realpath = realpathSync) {
  const resolvedRoot = resolveRoot(root, realpath);
  if (!resolvedRoot) return false;
  const resolvedTarget = resolve(target);
  if (withinPath(resolve(root), resolvedTarget) || withinPath(resolvedRoot, resolvedTarget)) return true;
  let current = resolvedTarget;
  while (true) {
    const realCurrent = safeRealpath(current, realpath);
    if (realCurrent && withinPath(resolvedRoot, realCurrent)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function fail(message) {
  throw new Error(message);
}

export function inside(root, path, realpath = realpathSync) {
  const realTarget = safeRealpath(path, realpath);
  if (realTarget === null) return false;
  const resolvedRoot = resolveRoot(root, realpath);
  return resolvedRoot !== null && withinPath(resolvedRoot, realTarget);
}

function withinPath(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function text(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (!item || typeof item !== "object") return [];
    if (["text", "input_text", "output_text"].includes(item.type) && typeof item.text === "string") return [item.text];
    if (typeof item.content === "string") return [item.content];
    return [];
  }).filter(Boolean).join("\n");
}

function jsonl(path) {
  return readFileSync(path, "utf8").split(/\r?\n/).flatMap((source, index) => {
    if (!source.trim()) return [];
    try {
      return [{ line: index + 1, value: JSON.parse(source) }];
    } catch {
      fail(`malformed JSONL at ${path}:${index + 1}`);
    }
  });
}

function* jsonlPrefix(path) {
  const descriptor = openSync(path, "r");
  const buffer = Buffer.alloc(64 * 1024);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let line = 0;
  try {
    let size;
    do {
      size = readSync(descriptor, buffer, 0, buffer.length, null);
      pending += size ? decoder.write(buffer.subarray(0, size)) : decoder.end();
      let end;
      while ((end = pending.indexOf("\n")) !== -1 || (!size && pending.length)) {
        const source = end === -1 ? pending : pending.slice(0, end);
        pending = end === -1 ? "" : pending.slice(end + 1);
        line++;
        if (!source.trim()) continue;
        try {
          yield JSON.parse(source);
        } catch {
          fail(`malformed JSONL at ${path}:${line}`);
        }
      }
    } while (size);
  } finally {
    closeSync(descriptor);
  }
}

function files(path, accept, depth = 3) {
  if (!existsSync(path) || depth < 0) return [];
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return files(child, accept, depth - 1);
    return accept(child) ? [child] : [];
  });
}

function cursorRecords(path, main = false) {
  const entries = jsonl(path);
  const records = [];
  for (const { line, value } of entries) {
    const role = value?.role;
    const content = value?.message?.content;
    if (!Array.isArray(content) || !["user", "assistant", "tool"].includes(role)) continue;
    const spoken = text(content.filter((item) => item?.type !== "tool_result"));
    if (spoken && role !== "tool") records.push({ line, kind: role, text: spoken });
    for (const item of content) {
      if (item?.type !== "tool_result" || !(item.is_error || item.isError)) continue;
      const error = text(item.content);
      if (error) records.push({ line, kind: "tool-error", text: error });
    }
  }
  if (!records.length || (main && !records.some(({ kind }) => kind === "user"))) {
    fail(`unsupported Cursor transcript layout at ${path}`);
  }
  return records;
}

function cursorSession(path) {
  const directory = dirname(path);
  const sessions = [{ path, records: cursorRecords(path, true) }];
  for (const child of files(join(directory, "subagents"), (file) => extname(file) === ".jsonl")) {
    if (!inside(directory, child)) fail(`path is outside the verified Cursor session root: ${child}`);
    const canonical = realpathSync(child);
    sessions.push({ path: canonical, records: cursorRecords(canonical) });
  }
  for (const summary of files(join(directory, "compaction"), () => true)) {
    if (!inside(directory, summary)) fail(`path is outside the verified Cursor session root: ${summary}`);
    const value = readFileSync(summary, "utf8").trim();
    if (value) sessions.push({ path: realpathSync(summary), records: [{ line: 1, kind: "summary", text: value }] });
  }
  return sessions;
}

function activeEntries(entries) {
  const indexed = new Map(entries.filter(({ value }) => value?.id).map((entry) => [entry.value.id, entry]));
  const last = entries.findLast(({ value }) => value?.id && value.type !== "session");
  let leafId = last?.value.type === "model_usage" && last.value.activeLeafId !== undefined
    ? last.value.activeLeafId
    : last?.value.id;
  if (typeof leafId === "string" && !indexed.has(leafId)) {
    leafId = entries.findLast(({ value }) => value?.id && value.type !== "session"
      && (value.type !== "model_usage" || value.activeLeafId === undefined || value.activeLeafId === value.id))?.value.id;
  }
  let current = typeof leafId === "string" ? indexed.get(leafId) : undefined;
  const active = new Set();
  while (current && !active.has(current.value.id)) {
    active.add(current.value.id);
    current = current.value.parentId == null ? undefined : indexed.get(current.value.parentId);
  }
  return entries.filter(({ value }) => !value?.id || active.has(value.id));
}

function ompRecords(path, main = false, cwd, entries = jsonl(path)) {
  const header = entries.find(({ value }) => value?.type === "session")?.value;
  if (!header || resolve(header.cwd) !== cwd) fail(`unsupported or mismatched OMP transcript at ${path}`);
  const records = [];
  for (const { line, value } of activeEntries(entries)) {
    if (["compaction", "branch_summary", "summary"].includes(value?.type)) {
      if (typeof value.summary === "string" && value.summary) records.push({ line, kind: "summary", text: value.summary });
      continue;
    }
    if (value?.type === "custom_message" && value.customType === "skill-prompt") {
      const spoken = text(value.content);
      if (spoken) records.push({ line, kind: "user", text: spoken });
      continue;
    }
    if (value?.type !== "message") continue;
    const role = value.message?.role;
    const spoken = text(value.message?.content);
    if (!spoken) continue;
    if (["user", "developer"].includes(role)) records.push({ line, kind: "user", text: spoken });
    else if (role === "assistant") records.push({ line, kind: "assistant", text: spoken });
    else if (role === "toolResult" && (value.message?.isError || value.message?.is_error || value.message?.details?.isError)) records.push({ line, kind: "tool-error", text: spoken });
  }
  if (!records.length || (main && !records.some(({ kind }) => kind === "user"))) fail(`unsupported OMP transcript schema at ${path}`);
  return records;
}

function ompChildIds(entries) {
  const calls = new Set();
  for (const { value } of entries) {
    if (value?.type !== "message" || value.message?.role !== "assistant" || !Array.isArray(value.message.content)) continue;
    for (const call of value.message.content) {
      if (call?.type === "toolCall" && call.name === "task" && typeof call.id === "string") calls.add(call.id);
    }
  }
  const ids = new Set();
  for (const { value } of entries) {
    const message = value?.message;
    if (value?.type !== "message" || message?.role !== "toolResult" || !calls.has(message.toolCallId)) continue;
    // OMP task results and async progress persist allocated IDs, not requested names.
    for (const list of [message.details?.results, message.details?.progress]) {
      if (!Array.isArray(list)) continue;
      for (const result of list) {
        if (typeof result?.id === "string") ids.add(result.id);
      }
    }
  }
  return ids;
}

function ompSession(path, cwd, gaps) {
  const root = path.slice(0, -extname(path).length);
  const candidates = files(root, (file) => extname(file) === ".jsonl" && !basename(file).startsWith("."), Infinity);
  const entries = new Map([[path, jsonl(path)]]);
  const names = new Map();
  const readErrors = new Map();
  for (const child of candidates) {
    let canonical;
    try {
      canonical = realpathSync(child);
    } catch (error) {
      readErrors.set(child, error);
      names.set(child, child);
      continue;
    }
    if (!inside(root, canonical)) fail(`path is outside the verified OMP child root: ${child}`);
    names.set(child, canonical);
  }
  const sessions = new Map();
  const visited = new Map();
  const visit = (parent, included) => {
    const states = visited.get(parent) ?? new Set();
    if (states.has(included)) return;
    states.add(included);
    visited.set(parent, states);
    if (!entries.has(parent)) {
      try {
        if (readErrors.has(parent)) throw readErrors.get(parent);
        entries.set(parent, jsonl(parent));
      } catch (error) {
        if (included) throw error;
        gaps.push(`OMP child ${parent}: inactive branch transcript excluded; ${error.message}`);
        return;
      }
    }
    const journal = entries.get(parent);
    if (included) sessions.set(parent, { path: parent, records: ompRecords(parent, parent === path, cwd, journal) });
    const active = included ? ompChildIds(activeEntries(journal)) : new Set();
    for (const id of ompChildIds(journal)) {
      if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(id)) {
        if (active.has(id)) gaps.push(`OMP child ${id}: invalid allocated task ID; association was not established`);
        continue;
      }
      const localRoot = parent.slice(0, -extname(parent).length);
      const matches = [...new Set([names.get(join(root, `${id}.jsonl`)), names.get(join(localRoot, `${id}.jsonl`))].filter(Boolean))];
      if (matches.length !== 1) {
        if (active.has(id)) gaps.push(`OMP child ${id} from ${parent}: unique transcript association was not established`);
        continue;
      }
      visit(matches[0], active.has(id));
    }
  };
  visit(path, true);
  for (const child of new Set(names.values())) {
    if (!visited.has(child)) {
      const error = readErrors.get(child);
      gaps.push(`OMP child ${child}: parent task branch association was not established; transcript excluded${error ? `; ${error.message}` : ""}`);
    }
  }
  return [...sessions.values()];
}

function failedOutput(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const failure = failedOutput(item);
      if (failure) return failure;
    }
    return "";
  }
  if (!value || typeof value !== "object") return "";
  if ((Number.isInteger(value.exit_code) && value.exit_code !== 0) || ["error", "failed", "rejected"].includes(value.status)) {
    return typeof value.output === "string" && value.output ? value.output : JSON.stringify(value);
  }
  for (const item of Object.values(value)) {
    const failure = failedOutput(item);
    if (failure) return failure;
  }
  return "";
}

function codexToolError(item) {
  if (item?.type === "item_completed" && item.item?.type === "CommandExecution"
    && (item.item.exit_code !== 0 || ["error", "failed", "rejected"].includes(item.item.status))) {
    return item.item.aggregated_output || JSON.stringify(item.item);
  }
  if (!["custom_tool_call_output", "function_call_output"].includes(item?.type)) return "";
  const output = text(item.output);
  if (item.is_error || item.isError || ["error", "failed", "rejected"].includes(item.status)) return output;
  const blocks = Array.isArray(item.output) ? item.output : [{ text: output }];
  for (const block of blocks) {
    if (typeof block?.text !== "string") continue;
    try {
      const failure = failedOutput(JSON.parse(block.text));
      if (failure) return failure;
    } catch {
      // Non-JSON tool output has no machine-readable failure status.
    }
  }
  return "";
}

function genericRecords(path, host, main, cwd, gaps) {
  const records = [];
  const entries = jsonl(path);
  if (host === "claude" && !entries.some(({ value }) =>
    ["user", "assistant"].includes(value?.type) && ["user", "assistant"].includes(value.message?.role))) {
    fail(`unsupported claude transcript schema at ${path}`);
  }
  const workspaces = host === "claude"
    ? entries.flatMap(({ value }) => typeof value?.cwd === "string" ? [value.cwd] : [])
    : entries.flatMap(({ value }) => value?.type === "session_meta" && typeof value.payload?.cwd === "string" ? [value.payload.cwd] : []);
  const matchesWorkspace = (workspace, index) => {
    if (host === "claude" && (!main || index > 0)) return isAbsolute(workspace) && withinPath(cwd, workspace);
    return resolve(workspace) === cwd;
  };
  if (!workspaces.length || !workspaces.every(matchesWorkspace)) {
    fail(`unsupported or mismatched ${host} transcript at ${path}`);
  }
  for (const { line, value } of entries) {
    if (host === "claude" && value?.type === "attachment" && value.attachment?.type === "queued_command") {
      const prompt = text(value.attachment.prompt);
      if (prompt) records.push({ line, kind: "user", text: prompt, timestamp: value.timestamp });
      else gaps.push(`Claude queued_command at ${path}:${line} has no readable prompt`);
      continue;
    }
    const item = value?.payload && typeof value.payload === "object" ? value.payload : value;
    const message = item?.message && typeof item.message === "object" ? item.message : item;
    const failure = host === "codex" ? codexToolError(item) : "";
    if (failure) records.push({ line, kind: "tool-error", text: failure });
    const role = message?.role;
    const content = message?.content;
    if (Array.isArray(content)) {
      for (const result of content.filter(({ type, is_error, isError } = {}) => type === "tool_result" && (is_error || isError))) {
        const output = text(result.content);
        if (output) records.push({ line, kind: "tool-error", text: output });
      }
    }
    const spoken = text(Array.isArray(content) ? content.filter(({ type } = {}) => type !== "tool_result") : content)
      || (typeof item?.message === "string" ? item.message : "");
    if (spoken && ["user", "developer"].includes(role)) records.push({ line, kind: "user", text: spoken });
    else if (spoken && role === "assistant") records.push({ line, kind: "assistant", text: spoken });
    else if (spoken && role === "tool" && (message?.is_error || message?.isError)) records.push({ line, kind: "tool-error", text: spoken });
    else if (typeof item?.summary === "string" && /summary|compact/.test(item.type ?? value.type ?? "")) records.push({ line, kind: "summary", text: item.summary });
  }
  if (!records.length || (main && !records.some(({ kind }) => kind === "user"))) fail(`unsupported ${host} transcript schema at ${path}`);
  return records;
}

function agyFullSteps(path, gaps) {
  const fullPath = join(dirname(path), "transcript_full.jsonl");
  if (!existsSync(fullPath)) {
    gaps.push(`agy transcript ${path}: truncated_fields present but sibling transcript_full.jsonl is unavailable`);
    return null;
  }
  if (!inside(dirname(path), fullPath)) fail(`path is outside the verified agy log directory: ${fullPath}`);
  try {
    const entries = jsonl(realpathSync(fullPath));
    const map = new Map();
    for (const { value } of entries) {
      if (value && typeof value === "object" && Number.isInteger(value.step_index)) {
        map.set(value.step_index, value);
      }
    }
    return map;
  } catch (error) {
    gaps.push(`agy transcript ${path}: sibling transcript_full.jsonl is unreadable or malformed (${error.message})`);
    return null;
  }
}

const AGY_STEP_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "SYSTEM_MESSAGE", "GENERIC", "CHECKPOINT"]);

function isAgyStep(value) {
  return Number.isInteger(value.step_index) && value.step_index >= 0
    && (AGY_STEP_TYPES.has(value.type) || /SUMMARY|COMPACT/i.test(value.type));
}

function agyRecords(path, main = false, gaps = []) {
  const entries = jsonl(path);
  const needsFull = entries.some(({ value }) => Array.isArray(value?.truncated_fields) && value.truncated_fields.length > 0);
  const fullSteps = needsFull ? agyFullSteps(path, gaps) : null;
  const records = [];
  let recognizedStep = false;
  for (const { line, value: raw } of entries) {
    if (!raw || typeof raw !== "object" || typeof raw.type !== "string") continue;
    let value = raw;
    if (Array.isArray(raw.truncated_fields) && raw.truncated_fields.length > 0 && fullSteps) {
      if (Number.isInteger(raw.step_index) && fullSteps.has(raw.step_index)) {
        value = { ...raw, ...fullSteps.get(raw.step_index) };
      } else {
        gaps.push(`agy transcript ${path}:${line}: truncated step_index ${raw.step_index ?? "missing"} not found in transcript_full.jsonl`);
      }
    }
    if (isAgyStep(value)) recognizedStep = true;
    if (value.type === "USER_INPUT") {
      const spoken = text(value.content) || text(value.user_input) || text(value.text);
      if (spoken) records.push({ line, kind: "user", text: spoken });
    } else if (value.type === "PLANNER_RESPONSE") {
      const spoken = text(value.content) || text(value.response) || text(value.text);
      if (spoken) records.push({ line, kind: "assistant", text: spoken });
    } else if (value.type === "CHECKPOINT" || /SUMMARY|COMPACT/i.test(value.type)) {
      const summary = text(value.summary) || text(value.content);
      if (summary) records.push({ line, kind: "summary", text: summary });
    }
    if (value.status === "ERROR") {
      const errorText = text(value.error) || text(value.content) || text(value.message);
      if (errorText) records.push({ line, kind: "tool-error", text: errorText });
    } else if (value.type === "GENERIC" && typeof value.content === "string" && AGY_NONZERO_EXIT.test(value.content)) {
      records.push({ line, kind: "tool-error", text: value.content });
    }
  }
  if (!recognizedStep || (main && (!records.length || !records.some(({ kind }) => kind === "user")))) {
    fail(`unsupported agy transcript schema at ${path}`);
  }
  return records;
}

function agyWorkspacePath(uri) {
  if (typeof uri !== "string" || !uri) return null;
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  return isAbsolute(uri) ? uri : null;
}

function agyWorkspaceMatches(cwd, uris) {
  const cwdReal = safeRealpath(cwd);
  return uris.some((uri) => {
    const candidate = agyWorkspacePath(uri);
    if (!candidate) return false;
    const resolved = resolve(candidate);
    if (resolved === cwd || withinPath(cwd, resolved)) return true;
    if (cwdReal) {
      const candidateReal = safeRealpath(candidate);
      if (candidateReal && (candidateReal === cwdReal || withinPath(cwdReal, candidateReal))) return true;
    }
    return false;
  });
}

function agyConversationDir(transcriptPath) {
  const logsDir = dirname(transcriptPath);
  const sysDir = dirname(logsDir);
  if (basename(logsDir) === "logs" && basename(sysDir) === ".system_generated") {
    return dirname(sysDir);
  }
  return null;
}

function agySubagentEntries(parsed) {
  if (Array.isArray(parsed)) return parsed.filter((item) => item && typeof item === "object");
  if (!parsed || typeof parsed !== "object") return [];
  if (Array.isArray(parsed.subagents)) return [parsed, ...parsed.subagents.filter((item) => item && typeof item === "object")];
  return [parsed];
}

function agySession(path, cwd, roots, gaps) {
  const matchingRoot = roots.find((root) => inside(root, path));
  const initialConvDir = agyConversationDir(path);
  const brainRoot = matchingRoot
    ? resolveRoot(matchingRoot)
    : initialConvDir ? resolveRoot(dirname(initialConvDir)) : null;
  const visited = new Set();
  const sessions = [];
  let workspaceVerified = false;

  const visit = (transcriptPath, convDir, isMain) => {
    if (visited.has(transcriptPath)) return;
    visited.add(transcriptPath);
    sessions.push({ path: transcriptPath, records: agyRecords(transcriptPath, isMain, gaps) });
    if (!convDir) return;
    const subagentsDir = join(convDir, ".system_generated", "subagents");
    for (const metaFile of files(subagentsDir, (file) => extname(file) === ".json", 1)) {
      if (!inside(convDir, metaFile)) fail(`path is outside the verified agy brain root: ${metaFile}`);
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(realpathSync(metaFile), "utf8"));
      } catch {
        fail(`malformed agy subagent metadata at ${metaFile}`);
      }
      for (const entry of agySubagentEntries(parsed)) {
        const uris = entry.workspaceUris ?? entry.workspace_uris;
        if (Array.isArray(uris) && uris.length > 0) {
          if (!agyWorkspaceMatches(cwd, uris)) fail(`mismatched agy transcript workspace at ${metaFile}`);
          workspaceVerified = true;
        }
        const childId = entry.conversationId ?? entry.conversation_id;
        if (childId === undefined || childId === null) continue;
        if (typeof childId !== "string" || !AGY_ID_PATTERN.test(childId)) {
          fail(`path is outside the verified agy brain root: ${childId}`);
        }
        if (!brainRoot) fail(`cannot resolve agy child ${childId} without verified brain root`);
        const childConvDir = join(brainRoot, childId);
        const childTranscript = agyTranscriptPath(childConvDir);
        if (!existsSync(childTranscript)) {
          gaps.push(`agy subagent ${childId} transcript is missing at ${childTranscript}`);
          continue;
        }
        if (!inside(brainRoot, childTranscript)) fail(`path is outside the verified agy brain root: ${childTranscript}`);
        const canonicalChildConv = existsSync(childConvDir) && inside(brainRoot, childConvDir) ? realpathSync(childConvDir) : null;
        visit(realpathSync(childTranscript), canonicalChildConv, false);
      }
    }
  };

  visit(path, initialConvDir, true);
  if (!workspaceVerified) {
    gaps.push(`agy transcript ${path} has no workspaceUris metadata; workspace match with ${cwd} was not verified`);
  }
  return sessions;
}

function claudeSession(path, cwd, gaps) {
  const found = [{ path, records: genericRecords(path, "claude", true, cwd, gaps) }];
  const childRoot = path.slice(0, -extname(path).length);
  for (const child of files(join(childRoot, "subagents"), (file) => extname(file) === ".jsonl")) {
    if (!inside(childRoot, child)) fail(`path is outside the verified Claude child root: ${child}`);
    const canonical = realpathSync(child);
    found.push({ path: canonical, records: genericRecords(canonical, "claude", false, cwd, gaps) });
  }
  return found;
}

function resolveAbsoluteDefault(host, request) {
  const candidate = existsSync(request) && statSync(request).isDirectory()
    ? join(request, `${basename(request)}.jsonl`)
    : request;
  if (!existsSync(candidate)) fail(`cannot identify requested ${host} session: ${request}`);
  return realpathSync(candidate);
}

function resolveMetadataRequest(host, request, roots, cwd, verified, extractItem, idKey) {
  if (isAbsolute(request)) return resolveAbsoluteDefault(host, request);
  const candidates = new Set(roots.flatMap((root) => files(root, (path) => extname(path) === ".jsonl", 3)));
  const exact = [...new Set([...candidates].filter((path) => {
    if (!verified(path)) return false;
    const named = basename(path) === `${request}.jsonl`;
    try {
      let identified = false;
      let fallback = false;
      for (const value of jsonlPrefix(path)) {
        const item = extractItem(value);
        if (!item) continue;
        const id = item[idKey];
        if (item.isSidechain === true) {
          if (typeof id === "string") return false;
          continue;
        }
        if (typeof id === "string") {
          identified = true;
          // The first complete identity ends discovery; selected transcripts are still parsed in full.
          if (typeof item.cwd === "string") return id === request && resolve(item.cwd) === cwd;
        } else if (named && typeof item.cwd === "string" && resolve(item.cwd) === cwd) {
          fallback = true;
        }
      }
      return !identified && fallback;
    } catch (error) {
      if (named) throw error;
      return false;
    }
  }).map((path) => realpathSync(path)))];
  if (exact.length !== 1) fail(`cannot identify requested ${host} session: ${request}`);
  return realpathSync(exact[0]);
}

const HOST_ADAPTERS = {
  agy: {
    roots(home) {
      if (process.env.AGY_APP_DATA_DIR) return [resolve(join(process.env.AGY_APP_DATA_DIR, "brain"))];
      return [
        join(home, ".gemini", "antigravity-cli", "brain"),
        join(home, ".gemini", "antigravity", "brain"),
      ];
    },
    envId: () => process.env.AGY_CONVERSATION_ID,
    resolveRequest(request, roots, _cwd, verified) {
      if (isAbsolute(request)) {
        const isDir = existsSync(request) && statSync(request).isDirectory();
        const candidate = isDir ? agyTranscriptPath(request) : request;
        if (!existsSync(candidate)) fail(`cannot identify requested agy session: ${request}`);
        if (isDir) {
          if (!inside(request, candidate) || !verified(candidate)) {
            fail(`path is outside the verified agy brain root: ${request}`);
          }
        } else {
          if (roots.some((root) => anyAncestorInside(root, request)) && !verified(candidate)) {
            fail(`path is outside the verified agy brain root: ${request}`);
          }
        }
        return realpathSync(candidate);
      }
      if (!AGY_ID_PATTERN.test(request)) fail(`cannot identify requested agy session: ${request}`);
      const matches = roots.map((root) => agyTranscriptPath(join(root, request))).filter(verified);
      if (matches.length !== 1) fail(`cannot identify requested agy session: ${request}`);
      return realpathSync(matches[0]);
    },
    loadSession: (path, cwd, roots, gaps) => agySession(path, cwd, roots, gaps),
  },
  cursor: {
    roots(home, cwd) {
      const documented = cwd.slice(1).replaceAll("/", "-");
      const observed = documented.replace(/[^A-Za-z0-9_-]/g, "-");
      return [...new Set([documented, observed].map((slug) => join(home, ".cursor", "projects", slug, "agent-transcripts")))];
    },
    envId: () => process.env.CURSOR_SESSION_ID,
    resolveRequest(request, roots, _cwd, verified) {
      if (isAbsolute(request)) {
        const candidate = existsSync(request) && statSync(request).isDirectory()
          ? join(request, `${basename(request)}.jsonl`)
          : request;
        if (!existsSync(candidate)) fail(`cannot identify requested cursor session: ${request}`);
        if (!verified(candidate)) fail(`path is outside the verified Cursor workspace root: ${request}; exported logs lack workspace metadata`);
        return realpathSync(candidate);
      }
      const matches = roots.map((root) => join(root, request, `${request}.jsonl`)).filter(verified);
      if (matches.length !== 1) fail(`cannot identify requested Cursor session: ${request}`);
      return realpathSync(matches[0]);
    },
    loadSession: (path) => cursorSession(path),
  },
  omp: {
    roots(home) {
      const configured = [process.env.PI_CODING_AGENT_SESSION_DIR, process.env.OMP_SESSION_DIR, process.env.OMP_SESSION_ROOT, process.env.PI_SESSION_DIR].filter(Boolean);
      if (process.env.PI_CODING_AGENT_DIR) configured.push(join(process.env.PI_CODING_AGENT_DIR, "sessions"));
      configured.push(join(home, ".omp", "agent", "sessions"));
      const profile = process.env.OMP_PROFILE !== undefined ? process.env.OMP_PROFILE : process.env.PI_PROFILE;
      if (process.env.XDG_DATA_HOME) {
        const dataRoot = profile && profile !== "default"
          ? join(process.env.XDG_DATA_HOME, "omp", "profiles", profile)
          : join(process.env.XDG_DATA_HOME, "omp");
        configured.push(join(dataRoot, "sessions"));
      }
      if (profile) {
        if (isAbsolute(profile)) configured.push(join(profile, "sessions"));
        else configured.push(join(home, ".omp", "profiles", profile, "agent", "sessions"));
      }
      return [...new Set(configured.map((path) => resolve(path)))];
    },
    envId: () => process.env.OMP_SESSION_PATH || process.env.PI_CODING_AGENT_SESSION_FILE || process.env.OMP_SESSION_ID,
    resolveRequest: (request, roots, cwd, verified) =>
      resolveMetadataRequest("omp", request, roots, cwd, verified, (value) => (value?.type === "session" ? value : null), "id"),
    loadSession: (path, cwd, _roots, gaps) => ompSession(path, cwd, gaps),
  },
  claude: {
    roots: (home) => [join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects")],
    envId: () => process.env.CLAUDE_SESSION_ID,
    resolveRequest: (request, roots, cwd, verified) =>
      resolveMetadataRequest("claude", request, roots, cwd, verified, (value) => value, "sessionId"),
    loadSession: (path, cwd, _roots, gaps) => claudeSession(path, cwd, gaps),
  },
  codex: {
    roots: (home) => [join(process.env.CODEX_HOME || join(home, ".codex"), "sessions")],
    envId: () => process.env.CODEX_SESSION_ID || process.env.CODEX_THREAD_ID,
    resolveRequest: (request, roots, cwd, verified) =>
      resolveMetadataRequest("codex", request, roots, cwd, verified, (value) => (value?.type === "session_meta" ? value.payload : null), "id"),
    loadSession: (path, cwd, _roots, gaps) => [{ path, records: genericRecords(path, "codex", true, cwd, gaps) }],
  },
};

function evidence(host, cwd, requests) {
  const adapter = HOST_ADAPTERS[host];
  const home = process.env.HOME || homedir();
  const roots = adapter.roots(home, cwd);
  const metadata = adapter.envId();
  const selected = requests.length ? requests : metadata ? [metadata] : [];
  if (!selected.length) return { host, sessions: [], gaps: [`current ${host} session identity is unavailable; full history was not established`] };
  const verified = (path) => roots.some((root) => inside(root, path));
  const paths = [...new Set(selected.map((request) => adapter.resolveRequest(request, roots, cwd, verified)))];
  const gaps = [];
  const sessions = paths.flatMap((path) => adapter.loadSession(path, cwd, roots, gaps));
  return { host, sessions, gaps };
}

const invoked = process.argv[1] ? (safeRealpath(process.argv[1]) ?? resolve(process.argv[1])) : null;
const selfPath = safeRealpath(fileURLToPath(import.meta.url)) ?? resolve(fileURLToPath(import.meta.url));
if (invoked === selfPath) {
  try {
    const { values } = parseArgs({
      options: {
        host: { type: "string" },
        cwd: { type: "string" },
        session: { type: "string", multiple: true, default: [] },
      },
      strict: true,
    });
    if (!Object.hasOwn(HOST_ADAPTERS, values.host)) fail(`unknown host: ${values.host ?? "missing"}`);
    if (!values.cwd || !isAbsolute(values.cwd)) fail("--cwd must be an absolute path");
    process.stdout.write(`${JSON.stringify(evidence(values.host, resolve(values.cwd), values.session))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
