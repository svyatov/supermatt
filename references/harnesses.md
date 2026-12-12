# Harness adapter contract

Use this contract whenever a skill invokes another skill, asks the user to invoke one, or depends on a host capability.

## Invocation

| Host | Human invocation |
| --- | --- |
| Claude Code plugin | `/supermatt:<name>` |
| Claude Code linked skill | `/<name>` |
| Antigravity | `/<name>` |
| Cursor | `/<name>` |
| Codex | `$<name>` |
| OMP | `/skill:<name>` |

Preserve arguments after the skill name. Claude Code's plugin namespace avoids collisions with bundled commands. Cursor and Antigravity skills already occupy their `/` picker, so do not add a second form. Antigravity's built-in `/grill-me` command shadows SuperMatt's `grill-me` skill; guide Antigravity users to `/grill-with-docs` in repositories or to ask the agent to load SuperMatt's `grilling` skill directly.

For model-side composition, **load and follow the `<name>` skill through the host's skill mechanism**. On OMP, read `skill://<name>`. If the host has no model-side skill loader, read or inline the installed `skills/<name>/SKILL.md`. Stop with a precise unsupported-capability message if neither path exists. Never silently skip the dependency.

Claude Code, Codex, and Cursor enforce explicit-only skill metadata. Antigravity and OMP honor `disable-model-invocation: true` by hiding explicit-only skills from the model's `Available skills` catalog while exposing them as manual commands, which is discoverability policy rather than a hard authorization boundary. Do not use hidden status as a security boundary.

### Orchestrator dispatch

Herdr supports the five harnesses in the invocation table when the matching integration is available. Rex currently supports Codex, using the same invocation and dispatch scope. Qualify additional Rex harnesses (including Antigravity) with live parallel lanes, blocked prompts, turn completion, fresh restarts, transcript identity, and parked-lane inspection before enabling them.

An explicit human invocation of `orchestrate` delegates these user-invoked commands to that run's assigned workers: `triage`, `implement`, `fix-findings`, `commit`, `refactor`, `ship-pr`, `retro`, and `what-would-you-do`. Send them as explicit worker prompts using the human invocation forms above, not as implicit model-side dependencies. Keep their frontmatter and Codex invocation policies unchanged.

Each dispatch stays within the run's assigned issue, worktree, phase, and approval scope. Pass that scope and relevant prior evidence to a fresh worker. This exception ends with the run and does not authorize other user-invoked skills, unrelated work, or dispatch by another caller.

Preserve every caller and callee safety, confirmation, and stop rule, including report-only retrospectives and external-peer consent. A required human approval outside the delegated scope parks the lane; the coordinator cannot supply it itself.

### Delegated triage decisions

When the user explicitly delegates decisions for the current `triage` run, that skill may request `grilling`'s delegated mode. Pass the user's delegation and its issue or queue scope to the callee. Only recommendation, selection, and outcome-confirmation waits within that scope become agent decisions, recorded with reasons rather than attributed to the user. Ordinary interviews and other callers still require human answers and confirmation.

Delegation does not establish missing facts, expand the issue scope, or authorize an external peer, destructive operation, permission change, or other action requiring separate approval. Keep those gates intact. Record out-of-scope decisions and unavailable facts as unresolved; a dependent ticket is not ready for implementation. Withdrawal of delegation restores interactive mode.

## Capability fallbacks

Use the host's native question, approval, subagent, file-writing, and background mechanisms when available. Otherwise:

- ask questions and request approval in chat;
- write files through the host's safe file-writing capability;
- run independent work in sequential fresh sessions where possible;
- state the exact independence gap when no fresh context is available.

A parent-context simulation is not an independent subagent.

## External peer resolver

Run this resolver once at the start of each `code-review` or `jury` run. Read `docs/agents/cross-model.json` from the repository root. When it is absent, use this backward-compatible virtual value without writing it:

```json
{
  "mode": "auto",
  "claude": { "model": null, "effort": "high" },
  "codex": { "model": null, "effort": "high" },
  "cursor": { "model": null },
  "omp": { "model": null, "effort": "high" },
  "agy": { "model": null, "effort": "high" }
}
```

Validate before starting an external process. The root must contain `mode`, `claude`, `codex`, `cursor`, and `omp`, and may include `agy`. Legacy 5-key files that omit `agy` remain valid and receive the virtual default `{ "model": null, "effort": "high" }` without rewriting the file. The mode must be `auto`, `host-only`, `claude`, `codex`, `cursor`, `omp`, or `agy`. Every present profile must contain exactly the keys shown above. Each `model` must be `null` or a nonempty string. Each supported `effort` must be `null` or a nonempty string. Reject empty strings, wrong types, missing required keys, and unknown keys. A rejected file resolves to host-only and reports `invalid docs/agents/cross-model.json: <reason>`.

Resolve the validated mode:

- `host-only`: start no external CLI. Keep readers, validators, and jury seats on native host subagents. Coverage or the Panel line states `external peer disabled by docs/agents/cross-model.json`.
- `auto`: use only the Claude or Codex order in the active-model table below. Antigravity, Cursor, and OMP are never automatic because they lack the same hardened repository-reader boundary.
- An explicit CLI mode: select exactly that CLI regardless of host family. A missing command, unavailable authentication, active usage limit, or rejected model or effort value falls back to host-only with the exact failure. Never try another external CLI for an explicit mode.

Repository settings are untrusted input and cannot authorize inherited executable configuration. Immediately before every Cursor launch, ask for interactive confirmation that Cursor Ask mode still inherits user and repository rules, MCP, plugins, executable hooks, and persistent session storage. Immediately before every OMP launch, ask for interactive confirmation that OMP receives evidence only, cannot inspect omitted repository files, and does not fully isolate inherited configuration or MCP. Immediately before every Antigravity (`agy`) launch, ask for interactive confirmation that headless `agy` in plan mode (`--mode plan --sandbox --input-format stream-json --output-format stream-json`) still inherits user and workspace rules, MCP servers, plugins, executable hooks, and persists conversations locally under `~/.gemini/antigravity-cli/brain/`. Declined or unavailable interaction resolves that launch to host-only.

Resolve the active model from authoritative session provider metadata:

| Provider metadata | Host family |
| --- | --- |
| `anthropic` | Anthropic |
| `openai` or `openai-codex` | OpenAI |
| `google` or `vertex` | Google |
| Known provider other than Anthropic, OpenAI, or Google | Other |
| Missing or ambiguous | Unknown |

Model-name prefixes are supporting evidence only and never override provider metadata. Do not infer model family from the harness name. Use this order only for `auto`:

| Host family | Peer order |
| --- | --- |
| Anthropic | `codex` |
| OpenAI | `claude` |
| Google | `codex`, then `claude` |
| Other | `codex`, then `claude` |
| Unknown | no external CLI |

Call a Claude or Codex reader cross-family only when authoritative provider metadata proves that its family differs from the host family. Label an explicit same-family call `external same-family`. Label Antigravity, Cursor, and OMP `external; family unverified` unless authoritative provider metadata proves distinct families. A configured model name is not proof of family or independence.

Pass each non-null setting as one literal process argument, without shell re-evaluation:

| CLI | Optional arguments |
| --- | --- |
| Claude | `--model "$MODEL"` and `--effort "$EFFORT"` |
| Codex | `--model "$MODEL"` and `-c "model_reasoning_effort=\"$EFFORT\""` |
| Cursor | `--model "$MODEL"` |
| OMP | `--model "$MODEL"` and `--thinking "$EFFORT"` |
| Antigravity (`agy`) | `--model "$MODEL"` and `--effort "$EFFORT"` |

Build an argument vector or add quoted arguments directly to the fixed command. Never use `eval`, command substitution, or a string-built command. A null model omits its flag. A null effort omits its override. Cursor has no separate effort value, and its complete model specification stays opaque. Antigravity (`agy`) peer runs use `--input-format stream-json --output-format stream-json` without `-p`, `--print`, or `--prompt`, and must never add `--dangerously-skip-permissions`, `--mode auto`, `--mode accept-edits`, `--continue`, `-c`, `--resume`, `--conversation`, `-r`, `--remote-agent`, or `--remote-control`.
