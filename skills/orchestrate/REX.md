# Rex terminal operations for Codex and Antigravity

Use these operations throughout the shared orchestration loop, including its linked procedures. A Herdr example of prompting, waiting, reading or answering means the corresponding operation here. Keep the same dispatch preamble, phase model and effort, approval checks, worktree and recovery rules.

Rex currently qualifies Codex for live unattended orchestration. Antigravity (`agy`) uses the procedure below and remains gated on the live qualification pass required by [references/harnesses.md](../../references/harnesses.md#orchestrator-dispatch) (parallel lanes, blocked prompts, turn completion, deterministic pane-to-conversation-ID binding, fresh restarts with distinct conversation IDs, and parked-lane inspection) before enabling unattended runs by default.

## Set up the run

1. Verify the inherited session and block together with `rex block inspect -s "$REX_SESSION" "$REX_BLOCK" --json`. Save its window ID. Use the full IDs for every operation, including after focus changes. Report an invalid or inaccessible target before creating lanes. Use the host's normal permissions for the Rex socket, Git and GitHub.
2. Identify KIND from authoritative current-session host metadata or the signals in Setup step 3:
   - **Codex (`codex`)**: require the `codex` CLI. Resolve the coordinator's effective Codex home to an absolute directory (default `~/.codex`). Save it as `WORKER_HOME` and use its `sessions/` directory for `SESSION_ROOT`.
   - **Antigravity (`agy`)**: require the `agy` CLI (`command -v agy`) and confirm the harness is qualified under `references/harnesses.md`. Resolve the coordinator's effective app-data directory (`AGY_APP_DATA_DIR`, defaulting to `~/.gemini/antigravity-cli`) to an absolute directory. Save it as `WORKER_APP_DATA` and use `<WORKER_APP_DATA>/brain` for `SESSION_ROOT`. Create a run-owned temporary log directory with `mktemp -d` (`WORKER_LOG_DIR`) for per-worker `--log-file` binding.
   - For any other or unidentified host, stop with its name and explain which harnesses Rex orchestration supports. Do not select a different harness.
3. Use the shared PROJECT and K naming rules. Inspect Rex block labels across sessions with `rex ls --json` and `rex block ls -s SESSION --json` for each session, plus the registered and on-disk worktrees. Label the coordinator with `rex block rename -s "$REX_SESSION" "$REX_BLOCK" PROJECT-orch-K`. Read the tracker and perform the remaining common setup from step 5.

## Open and identify lanes

Open a placeholder per lane using `rex split -s "$REX_SESSION" -b ANCHOR --split=DIRECTION --ratio PERCENT --focus=false --keep-open --shell=none --label WORKER --json -- true`. Take the new PANE from `.block_ids[0]` and record ownership. Start right of the coordinator at 50 percent. Stack each subsequent pane below its predecessor, giving the new pane the rounded percentage `100 * (LANES-L+1)/(LANES-L+2)`. On an uncertain split result, inspect the layout and reconcile it before retrying.

To start a worker, split the lane's exited placeholder or exited prior worker using `-b PANE --split=right --focus=false --keep-open --shell=none --label WORKER -c WT --json --` with the same session, passing paths and options as individual arguments:

- **Codex**: `env "CODEX_HOME=$WORKER_HOME" codex --no-alt-screen --model MODEL -c model_reasoning_effort=EFFORT`
- **Antigravity (`agy`)**: `env "AGY_APP_DATA_DIR=$WORKER_APP_DATA" agy --log-file "$WORKER_LOG_DIR/$WORKER-<launch-seq>.log"` plus `--model "$ACTIVE_MODEL"` (only when known) and `--effort "$EFFORT"` (using the phase-specific level from [WORKER.md](WORKER.md)). If the active model rejects `--effort`, retry once without `--effort` and record the fallback. Never pass `--dangerously-skip-permissions`, `--mode auto`, `--continue`, `--resume`, or `--conversation`.

Record the replacement block ID before closing the exited, run-owned old block with `rex block close -s SESSION OLD`. The replacement occupies its lane. An ambiguous replacement, unexpected process exit or failure to confirm ownership parks the lane.

Inspect the new pane with `rex capture -s SESSION -b PANE --trim --unwrap`. Handle visible startup dialogs under [Answer a dialog](ANSWER.md#answer-a-dialog).

- **Codex identity**: once Codex accepts input, send the native `/status` command and read the **Session** UUID from the new response. Resolve its exact rollout filename suffix under `SESSION_ROOT`, require a unique readable file with matching `session_meta.payload.id`, and retain the path in `SESSIONS`. If creation is lazy, recheck after the first turn. A restart must yield a new UUID.
- **Antigravity (`agy`) identity**: deterministically bind the pane's exact conversation ID from the worker's dedicated `--log-file` (or an authoritative non-destructive status/inspection command verified during Rex qualification), resolve `<SESSION_ROOT>/<conversation-id>/.system_generated/logs/transcript.jsonl`, confirm that the canonical path stays inside `SESSION_ROOT`, and retain the conversation ID and transcript path in `SESSIONS`. If creation is lazy, bind deterministically after the first turn. Never guess a conversation directory by modification time across shared `brain/` directories. A fresh restart must yield a new, distinct conversation ID.

Park the lane immediately if identity or the verified transcript cannot be established deterministically. Keep account and usage details out of reports.

## Drive the worker

- **Send.** Check that the pane is showing the expected Codex or Antigravity input or dialog. For an instruction, build DISPATCH and TASK as in [Worker](WORKER.md#dispatch-preamble), translating skills with [Skill notation](SKILL.md#skill-notation) (`$<name>` for Codex, `/<name>` for Antigravity). Record the transcript end position before submission (or the beginning for a newly created first-turn transcript). Send the entire prompt as one bracketed paste with `rex send -s SESSION -b PANE -- TEXT`, enclosing the literal text between ESC `[200~` and ESC `[201~`. Reject embedded control characters except tabs and newlines. Confirm the paste reached the editor, then submit with `rex send-key -s SESSION -b PANE enter`. Native slash commands use plain text and Enter. Reconcile the visible pane and transcript before retrying any uncertain delivery.
- **Wait and read.** Monitor all busy lanes independently. Inspect each pane for pending dialogs (`ask_question`, tool permission prompts, or plan approvals under [ANSWER.md](ANSWER.md)) while following complete JSONL records appended to its own transcript.
  - **Codex**: bind the submitted prompt to its new user message and `event_msg` / `task_started` turn ID. Accept only the matching `task_complete` after that submission. Read its `last_agent_message` or the visible reply.
  - **Antigravity (`agy`)**: bind the submitted prompt to its new `USER_INPUT` step in `<SESSION_ROOT>/<id>/.system_generated/logs/transcript.jsonl`, and accept turn completion only after a settled `PLANNER_RESPONSE` step (`status: "DONE"` with no pending tool call steps or open dialogs). Read its `content` (resolving `truncated_fields` from sibling `transcript_full.jsonl` when present) or the visible reply.
  - An old reply, silence, or process exit cannot advance the lane. Recheck after 15 seconds for resumed work and apply the shared BUSY check for background workers. A partial final line waits for more bytes. A missing turn, aborted turn, or unreadable required evidence must be reconciled or parked. Keep servicing other lanes during waits.
- **Answer.** Inspect the current visible controls. Apply [Answer the worker](ANSWER.md) before sending a displayed key with `rex send-key`. Capture again after each submission. A blocked or parked lane keeps its pane and worktree for inspection.
- **Show phase.** Use `rex window rename -s SESSION WINDOW TITLE` with the shared busy-lane phase list.
- **Stop and restart.** Retain the transcript, send native `/exit` to the idle worker and wait for its child exit in the background with `rex wait --for 30s -s SESSION PANE`. Continue servicing other lanes. On a timeout or nonzero exit, inspect the pane and `rex block call -s SESSION -b PANE process`. Park if a clean exit cannot be confirmed. Use this wait only for process exit. Start a fresh worker in its lane as above and verify its new distinct conversation/session ID. At run shutdown close only idle blocks created by this run and clean up `WORKER_LOG_DIR`. Keep parked blocks open.
