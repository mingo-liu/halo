# Runtime, Persistence, and Recovery

This document describes Halo's Pi Durable execution lifecycle, subagent and schedule execution models, dual SQLite storage boundaries, restart recovery and receipt invariants, and backup/atomic reset mechanisms.

## 1. Run Execution Model and Lifecycle

Core modules: `apps/server/agent/runtime.ts`, `apps/server/agent/projection.ts`, `apps/server/agent/execution-policy.ts`, `apps/server/storage/store.ts`.

### 1.1 Entity Hierarchy and Invariants

| Entity (`app.sqlite`) | Semantics and Invariants |
| --- | --- |
| `threads` | Each conversation maps 1:1 to a Pi Durable `ConversationId` (`piId`, created lazily on first run); partial unique index `threads_one_main` enforces a single permanent `main` thread |
| `runs` | States: `queued`, `running`, `retry_wait`, `waiting_approval`, and terminals `succeeded`, `failed`, `cancelled`; partial unique index `runs_one_active_thread` allows at most one non-terminal run per thread; submissions are deduplicated by UUID `requestKey` |
| `run_inputs` | Ordered initial and mid-run follow-up prompts; `runs.revision` tracks the latest `run_inputs.id`, while `runs.appliedRevision` tracks the revision dispatched in the current attempt |
| `run_attempts` | Individual execution passes with `phase` (`preparing`, `running`, `superseding`, `superseded`, `succeeded`, `failed`, `cancelled`) and `reason` (`initial`, `correction`, `retry`) |

### 1.2 Concurrency Slots and Scheduler Loop

`AgentRuntime` drives all state transitions through a single-flight `#pump()` loop running every `350 ms` and nudged immediately after HTTP mutations:

- **Separate concurrency pools**: Top-level runs are bounded by `HALO_MAX_ACTIVE_RUNS` (`1..8`, default `2`); subagent runs share a dedicated fixed pool of `3` active slots.
- **Slot occupancy**: Only `submissionId !== null && status === 'running'` occupies a slot. `queued`, `retry_wait`, and `waiting_approval` runs do **not** occupy slots, so waiting on approval never blocks other conversations or schedules.
- **Execution budgets**: Top-level runs are capped at `8` turns and `20` tool calls; subagents are capped at `6` turns and `12` tool calls. Each run has a `15`-minute execution deadline (`deadlineAt`).
- **Wait and wakeup ordering**: Entering `waiting_approval` records `waitingSince` and pauses deadline expiry; resuming extends `deadlineAt` by `now - waitingSince`. In `#wakeTools()`, Halo persists `markWaiting(id, false)` in `app.sqlite` **before** signaling Pi (`approvalSignal` / `subagentDone`), ensuring a crash still accounts for the resumed task as active.

### 1.3 Mid-Run Steering, Cancellation, and Retry

- **Mid-run instruction updates**: Posting a message to a thread with an active run appends to `run_inputs`, bumps `runs.revision`, and marks pending/queued `mail_drafts` for that run `stale`. When `#reconcile()` sees `attempt.revision !== run.revision`, it cancels active foreground subagents and pending approvals, aborts the Pi conversation, marks the attempt `superseded`, and opens a `correction` attempt. `#prepare()` writes a `halo.revision` `ContextEdit` that trims incomplete assistant turns (preserving only `toolCall` parts with matching `toolResult`s), appends uncommitted `run_inputs`, and resumes execution.
- **Cancellation**: `cancelRequested = 1` bypasses concurrency limits and retry backoff, cascades cancellation to active foreground subagents, and marks unsent `mail_drafts` `stale`.
- **Automatic retry (`retry_wait`)**: Triggered only on transient Pi `unanswered` failures (interruption or retryable non-`401`/`403` model error) when there are no unsafe/unreceipted side effects, no rejected/expired approvals, and remaining time before `deadlineAt`. Halo disables Pi's internal retries (`maxRetries: 0`) and enforces its own cap of `2` retries with exponential backoff (`5 s` base, `60 s` cap, with jitter).
- **Manual retry**: Valid on `failed` or `cancelled` runs (excluding foreground subagents). Creates a new `runId` (`retryOf` linking to the prior run), copies all `run_inputs` and attachments, and preserves `trigger` and `scheduleId`.

### 1.4 Projection and Paginated History (`projection.ts`)

- **Thread messages**: `GET /api/threads/:id/messages?before=` fetches up to `60` persisted Pi entries descending and synthesizes uncommitted `run_inputs` with negative IDs (`-input.id`).
- **Run view and SSE**: Live `ConversationView` (`80..120` entry window) is used only while `!isTerminal(status) && before === undefined`. Terminal runs and paginated `before` queries always read persisted Pi pages (`120` entries) so a lagging watch window never truncates final output. SSE streams drop connections above `256 KB` write backpressure and auto-close on terminal status.

## 2. Subagents (`apps/server/agent/subagents.ts`)

Parent runs delegate independent work via the `subagent` tool, capped at `3` subagents per parent run with no nested delegation.

| Aspect | Foreground Subagent | Background Subagent |
| --- | --- | --- |
| Pi conversation ownership | `{ kind: 'task', taskId }` | `{ kind: 'ownerless' }` |
| Parent behavior | Tool parks on `subagentDone`; if the child enters `waiting_approval`, the parent also enters `waiting_approval` and frees its slot | Child creation and `tool_receipts` commit in one transaction; parent continues immediately |
| Result delivery | `#settleSubagents()` stores result and signals parent; `finishForegroundTool()` merges sources and writes receipt in one transaction, returning inline | Once the parent thread has no active runs, appends `halo.background-result` idempotently via `halo.background-delivery` and inserts an `inbox` notification |
| Parent interruption | Auto-cancelled if the parent cancels, finishes, or is superseded | Continues independently; manual retry rebinds `subagents.childRunId` |

**Isolation boundaries**: Each subagent runs in an internal thread hidden from thread listings and blocked from direct submission or deletion. It inherits the parent's `executionMode`, pinned model selection, and attachment snapshot, but receives **no** `SOUL.md`, `MEMORY.md`, topic summaries, or user `preferences`. Offered and permitted tools are restricted to `childToolNames`: `search_web`, `read_source`, `read_attachment`, `analyze_pdf`, `github_read`, `create_report`, and `reuse_operation`.

## 3. Schedules (`apps/server/schedules.ts`)

- **Cadence and DST handling**: Uses `@js-temporal/polyfill` with strict IANA time zones for `daily` and `weekly` (ISO weekday `1..7`) schedules. Scans up to 14 days ahead, skipping nonexistent spring-forward wall-clock times and choosing the earlier occurrence on fall-back repeats.
- **Downtime catch-up and deduplication**: Every `#pump()` checks enabled schedules where `nextRunAt <= now`. Missed slots older than `24` hours are skipped (recorded in `schedule_skips`); multiple missed slots within `24` hours collapse to at most one run for the latest due slot. `nextRunAt` updates via CAS, and runs are created with deterministic idempotency key `schedule:<id>:<dueAt>`.
- **Trial runs and delivery**: Both `schedule` and immediate `trial` runs execute in fresh threads, deliver results or failures to `inbox`, and never enqueue background memory extraction. Manual retries preserve `trigger` and `scheduleId`.
- **Capability restrictions**: Scheduled and trial runs load `SOUL.md` and `preferences`, omit `MEMORY.md` and topic summaries, and disable all memory tools and `propose_email`.

## 4. Dual SQLite Storage and Cross-DB Consistency

A single-process exclusive lock on `<dataDir>/.halo-lock` guards all writes across two SQLite databases:

| Database | Owner | Stored State |
| --- | --- | --- |
| `app.sqlite` | `Store` (`WAL`, `synchronous = FULL`, `STRICT` relational tables, sequential `PRAGMA user_version` migrations) | Threads, runs, inputs, attempts, subagents, `pi_deletions`, attachments, sources, artifacts, workspace snapshots, pinned models, encrypted model/connector credentials, approvals (`access_requests`, `mail_drafts`), receipts/budgets (`tool_receipts`, `tool_operations`, `tool_budget`), schedules, inbox, and memory index/revisions/batches/distillation tables |
| `pi.sqlite` | `@earendil-works/pi-durable` | Conversations, entries, tasks, submissions, built-in Pi docs (`pi.live`, `UsageDoc`), and Halo coordination docs (`halo.attempt`, `halo.subagent`, `halo.background-delivery`) |

**Cross-database consistency** (because `app.sqlite` and `pi.sqlite` cannot share one SQLite transaction):
- **Pi to App mirroring**: Pi state mutations commit atomically with Halo coordination docs; `#reconcile()` and `#settleSubagents()` idempotently mirror those IDs back into `app.sqlite`.
- **App to Pi deletion**: `store.deleteThread()` enqueues the thread and its subagents' `piId`s into `pi_deletions` within the same `app.sqlite` transaction that removes thread rows. `#drainDeletedHistory()` aborts Pi conversations, deletes history inside a `pi.sqlite` transaction via `deletePiHistory()` (`apps/server/storage/pi-history.ts`, refusing if any task is non-terminal), and only then clears `pi_deletions`.

## 5. Restart Recovery, Receipts, and Replay Safety

Core invariants live in `apps/server/agent/execution-policy.ts`, `apps/server/agent/tools.ts`, and `apps/server/agent/runtime.ts`:

```mermaid
flowchart TD
    Start["Tool call enters beforeTool"] --> HasReceipt{"tool_receipts exists?"}
    HasReceipt -->|Yes| Reuse["Return persisted receipt without re-running"]
    HasReceipt -->|No| UnsafeCheck{"Any started/uncertain unsafe op in run?"}
    UnsafeCheck -->|Yes| Block["Block further tools and fail with unsafe_operation"]
    UnsafeCheck -->|No| Exec["Insert tool_operations (started) and execute"]
    Exec --> Safe{"replayPolicy === safe?"}
    Safe -->|Yes| Tx["Commit business write + tool_receipts in one transaction"]
    Safe -->|No| Settle{"Error or crash during execution?"}
    Settle -->|Yes| Uncertain["Mark uncertain; suppress automatic retry"]
    Settle -->|No| Done["Mark completed"]
```

1. **Fail-closed replay policy**: `replayPolicy(tool)` treats only explicitly listed read and receipted tools as `safe`; `write`, `edit`, `bash`, and any unlisted tool default to `unsafe`.
2. **Atomic business write and receipt**: `create_report`, `propose_email`, `subagent`, and memory write tools commit business state and `tool_receipts` / `tool_operations(completed)` in one `app.sqlite` transaction. On retries, completed operations are surfaced in `taskContext`, and the model can call `reuse_operation` instead of re-executing side effects.
3. **Halt on uncertain side effects**: A failed or interrupted `unsafe` operation transitions to `uncertain` (or remains `started`). `beforeTool` blocks subsequent calls and `#reconcile()` fails the run with `unsafe_operation` rather than auto-retrying, leaving verification to the user.
4. **Startup recovery order**: Workspace reset journal recovery → memory write-journal/index recovery → marking any `sending` mail drafts `unknown` → stale sandbox spill cleanup → draining `pi_deletions` → reconciling pending cancellations and stale `waiting_approval` runs → settling subagents → `harness.resume()`.

## 6. Backups, Exports, and Atomic Workspace Reset

- **Consistent offline snapshots (`apps/server/storage/backup.ts`)**: Acquires `.halo-lock`, runs `recoverWorkspace()`, copies `app.sqlite` and `pi.sqlite` via Node's SQLite Online Backup API into a `0o700` staging directory, quarantines active mail drafts in the backup copy (`pending -> stale`, `queued`/`sending -> unknown`) so restores never auto-send old drafts, copies `connector.key` (`0o600`) and `workspace/`, and atomically renames the snapshot directory.
- **Web export and archive (`apps/server/storage/data-routes.ts`)**: `GET /api/data/export` streams NDJSON under maintenance mode containing business records, attachments, mail drafts, status-only connector summaries, and paginated Pi history (excluding credentials and workspace files). `/api/data/memory` exports/imports legacy notes and preferences idempotently.
- **Atomic workspace reset (`apps/server/storage/data-files.ts`)**: `POST /api/data/reset` resets only `app.sqlite`, `pi.sqlite` (including WAL/SHM/journal sidecars), and `connector.key`, preserving Markdown files under `HALO_WORKSPACE_DIR`. A persistent `.reset-state.json` journal tracks `staging -> initializing -> committed` (or `restoring` on rollback): old files are moved into `.reset-<id>` with directory `fsync`s before creating fresh databases, and are deleted only after `committed` is durable. If interrupted pre-commit, the next startup or backup restores the previous databases and key together.
