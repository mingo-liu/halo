# Long-Term Memory and Personality

This document describes Halo's workspace personality and cross-session memory layering, context injection rules, conflict-safe editing and undo mechanics, and background extraction, consolidation, and uncertain-batch recovery workflows.

Core modules: `packages/contracts/workspace.ts`, `apps/server/agent/instructions.ts`, `apps/server/agent/workspace-memory.ts`, `apps/server/agent/memory-distiller.ts`, `apps/server/storage/memory-store.ts`.

## 1. Workspace File Layout and Format

The workspace defaults to `~/.halo/workspace/` (overridable via `HALO_WORKSPACE_DIR`). On first start, `initializeWorkspace()` seeds template files with `wx` (`0o600`) without overwriting existing files:

| File | Role and Tier | Size Limit |
| --- | --- | --- |
| `SOUL.md` | Personality, values, and communication style | `8 KiB` hard limit |
| `MEMORY.md` | Hot memory: durable core facts, strong preferences, standing rules | `8 KiB` soft target, `32 KiB` hard limit |
| `memories/<topic>.md` | Cold topic files retrieved on demand (`topic` matches `^[a-z0-9][a-z0-9-]{0,63}$`) | `32 KiB` per file |
| `memories/archive.md` | Archive topic file used as the demotion target during consolidation | `32 KiB` hard limit |

- **Entry format**: The parser reads entries after `## Memories` (falling back to offset `0` if absent). Managed entries are delimited by HTML comments:
  `<!-- halo-memory:<id> updated:<ISO-8601> -->` … `<!-- /halo-memory -->`.
  Entry text cannot contain `<!--` or `## Memories`. Unmanaged hand-written paragraphs remain supported with synthetic IDs (`manual-...`).
- **File safety and sandbox protection**: Bounded reads use `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, rejecting symlinks, non-regular files, hard links (`nlink > 1`), oversized files, and invalid UTF-8. `SOUL.md`, `MEMORY.md`, and `memories/` are protected in `SrtExecutionEnv` (`denyRead` + `denyWrite`) so local coding tools cannot bypass memory APIs.
- **Corruption quarantine**: Duplicate IDs within a file, unbalanced markers, or duplicate managed IDs across files cause `syncIndex()` to quarantine affected files, excluding them from injection and search until repaired.

## 2. Context Injection and Tool Availability

Instruction precedence in `instructions.ts` is fixed: **current explicit user instructions > Settings `preferences` > `SOUL.md`**. Memory is treated as private background that may be stale; it never grants permissions, and the model must not restore forgotten entries from past conversations.

| Run Type | `SOUL.md` and Preferences | `MEMORY.md` and Topic Summaries | Memory Tools |
| --- | --- | --- | --- |
| Private manual chat (`main` / `chat`) | Injected | Injected (non-quarantined `MEMORY.md` + up to `20` topic summaries) | All 5 tools enabled |
| Scheduled / trial run | Injected | **Omitted** | **Disabled** (tool list, hook, and service guards) |
| Subagent | **Omitted** | **Omitted** | **Disabled** |

- **Memory tools (`MEMORY_TOOL_NAMES`)**:
  - Write tools (`replay: 'safe'`, sequential, receipted): `remember`, `update_memory`, `forget_memory` (all require the target file's 64-hex SHA-256 `version`).
  - Read tools (read-only, increment `accessCount` / `lastAccessedAt`): `search_memory` (SQLite FTS5 `trigram` for terms `>= 3` chars, escaped `LIKE` for shorter terms, capped at `6,000` chars) and `read_memory` (loads all entries and current `version` for a topic).
- **Snapshot reuse**: Each run persists its initial context snapshot in `workspace_snapshots(runId)`. Automatic retries, mid-run corrections, and restart recovery reuse that snapshot; manual retries create a new `runId` and load fresh workspace state.

## 3. Conflict Safety, Revisions, Undo, and Forget Suppression

### 3.1 Content-Hash Optimistic Concurrency
- File versions are full-content **SHA-256 hashes** (`EMPTY_SHA256` for missing files), never `mtime`.
- `writeFileAtomically()` validates byte limits and current hash (`409` on mismatch), writes a sibling `.tmp` file with `fsync`, re-checks current hash right before `renameSync`, and `fsync`s the parent directory.
- **Conflict handling**: On `409`, the UI preserves the user's draft and shows the latest server contents; agent write tools receive fresh `{ filePath, version, entries }` to review and retry. External disk modifications detected by `syncIndex()` promote modified managed entries to `origin: 'manual'` so background extraction will not overwrite them.

### 3.2 Revisions and One-Click Undo
- Finalized batches record per-file rows in `memory_revisions` with before/after existence, hashes, metadata snapshots, and full content. Retention keeps the latest `100` complete revision batches and prunes completed/cancelled batch journals and distill jobs after `7` days (never deleting `pending` or `uncertain` journals).
- `POST /api/memory/revisions/:id/undo` handles:
  - **Multi-file batch undo**: Preflights every file in the batch before any disk write and restores the full batch atomically.
  - **Fast path**: Restores exact prior content and metadata when the file has not changed since the revision.
  - **Subsequent-edit fallback**: For single-entry `remember`, `update_memory`, or `forget_memory` revisions after unrelated edits, applies an entry-level inverse mutation if the target entry was not modified again; whole-file actions (`replace_file`, `consolidate`, `revert`) reject subsequent-edit undo (`409`).

### 3.3 Forget and Re-Extraction Suppression
- `forget_memory` removes the block from Markdown, sets `memory_entries_meta.forgotten = 1` (keeping raw and normalized hashes), and copies all linked `memory_evidence` spans into `memory_suppressed_sources` (`reason: 'forgotten'`). Reverting an auto-extracted addition records `reason: 'reverted'`, and confirmed external removals (when scanning succeeds with zero quarantined files) record `external_removal`.
- Background extraction checks both forgotten text hashes and suppressed source spans during validation and apply, without mutating original chat transcripts or task history.

## 4. Background Extraction, Consolidation, and Uncertain-Batch Recovery

### 4.1 Opt-In, Generation Fencing, and Scheduling
- Background extraction is off by default (`memory_settings.autoDistillEnabled`, fenced by monotonic `generation`). Toggling the setting increments `generation`; disabling or deleting a thread aborts in-flight extraction, cancels unfinished jobs (redacting `actions`), and clears queued events.
- Only succeeded private manual runs (`main` / `chat`) enqueue. Idle debounce is `5` minutes (capped at `30` minutes max wait); switching away from or archiving a thread accelerates idle wait to at most `30` seconds. `AgentRuntime` polls extraction every `5 s` and checks automatic consolidation every `60 s` when no active runs exist.

### 4.2 Budget Dropping, Protections, and Parked Jobs
- Batch caps: `20` runs and `12,000` estimated input tokens. If over budget, `#invokeExtractor()` drops optional context in strict order: (1) `referenceTurns` (up to 2 prior turns for pronoun resolution only), (2) `assistantReply` in `newTurns`, (3) cold `topics` summaries; if still over budget, the job is parked immediately without retries. Pure acknowledgment turns skip the model call.
- Server-side validation freezes actions (`state = 'planned'`, max `5` actions, max `500` chars per entry):
  - Never modifies `SOUL.md`, forbids `forget_memory`, and rejects secret patterns and reserved markers;
  - Never overwrites unmanaged, `manual`, `explicit_tool`, `pinned`, or `explicitCorrection` entries, verifying frozen `expectedEntryHash` at apply time;
  - Requires verbatim `quote` matches in the cited user prompt and excludes forgotten/suppressed content.
- Non-budget failures retry with exponential backoff (`30 s` base, max `3` attempts) before entering `parked`. From settings, users can **retry** a parked job (resetting attempts) or **skip** it (advancing the cursor and deleting skipped events while retaining already saved memories; blocked if uncertain batches exist).

### 4.3 Authority-Ranked Consolidation
- **Triggers**: Enabled extraction, no uncertain files, and either (`MEMORY.md` exceeds `8 KiB` with hash changed since last consolidation) or (`>= 7` days elapsed with `>= 20` automatic writes since last consolidation), plus manual trigger via `POST /api/memory/consolidate`.
- **Authority ranking**: `explicitCorrection` (`5`) > `manual` / `explicit_tool` / unmanaged (`4`) > multi-run `auto_distill` (`3`) > single-run `auto_distill` (`2`). Protected entries (unmanaged, non-auto origins, `pinned`, `explicitCorrection`, and categories `core`/`preference`/`rule`) are never dropped or demoted; only unpinned auto-extracted `detail` entries are eligible.
- **Crash-safe write order**: After deduplicating normalized duplicates in `MEMORY.md`, if hot memory still exceeds `8 KiB`, eligible entries demote in ascending `(rank, updatedAt)` order to `memories/archive.md` (without exceeding its `32 KiB` limit), while surfacing advisory promotion suggestions for frequently accessed cold entries (`accessCount >= 3`). Multi-file writes always update `memories/archive.md` **before** removing entries from `MEMORY.md` so mid-batch failures never lose data.

### 4.4 Multi-File Write Journal and `uncertain-batch` Resolution

```mermaid
flowchart LR
    Preflight["Preflight all target files (not quarantined, size, hash, markers)"] --> Pending["Insert memory_batches (pending)"]
    Pending --> Disk["Atomic disk writes in safe order"]
    Disk -->|All succeed| Complete["Finalize metadata, revisions, FTS -> completed"]
    Disk -->|Crash or partial failure| Recover["MemoryMutationService.recover()"]
    Recover -->|All files match afterHash| Complete
    Recover -->|Any mismatch| Uncertain["Mark uncertain and quarantine affected files"]
    Uncertain --> Resolve["User resolves in Settings (CAS on current disk hashes)"]
    Resolve -->|accept_current| Accept["Mark completed + syncIndex()"]
    Resolve -->|restore_before| Restore["Restore beforeContent atomically -> failed + syncIndex()"]
```

Any file in an `uncertain` batch is quarantined from context injection, search, tool writes, UI saves, consolidation, undo, and skipping parked jobs. In **Settings → Personality and memory**, users inspect before/after/current states and choose `accept_current` or `restore_before`; the server verifies every file's current disk hash still matches the reviewed snapshot (`409` on drift) before finalizing and re-indexing.
