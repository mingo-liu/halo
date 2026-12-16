# Architecture Overview

This document describes Halo's repository layering, server startup and HTTP request lifecycle, frontend state synchronization model, and shared contract boundaries. For installation, configuration, and user workflows, see [README.md](../README.md).

## 1. Repository Layering and Runtime Foundation

Halo is a single ESM repository (`"type": "module"`) targeting Node.js 24+. Server and test code execute directly under Node's native TypeScript type stripping (`noEmit: true`, `erasableSyntaxOnly`), while the frontend is bundled by Vite into `dist/web/`.

```mermaid
flowchart LR
    Web["apps/web (React 19 + Vite)"] -->|HTTP / SSE + Zod validation| Server["apps/server (Fastify + Pi Durable)"]
    Web -.->|Shared schemas and types| Contracts["packages/contracts (Zod v4)"]
    Server -.->|Shared schemas and types| Contracts
    Server --> AppDB["app.sqlite (control plane and state)"]
    Server --> PiDB["pi.sqlite (Pi Durable engine)"]
    Server --> Workspace["~/.halo/workspace/ (workspace and memory files)"]
    Server --> SRT["Anthropic SRT Worker (local tool sandbox)"]
```

| Path | Responsibility |
| --- | --- |
| `packages/contracts/` | Shared Zod v4 validation schemas and inferred TypeScript types; no server or browser runtime dependencies |
| `apps/server/` | Fastify HTTP API, configuration, agent runtime and tools, SRT sandbox environment, workspace memory and distillation, model providers, OAuth connectors, schedules, and SQLite persistence/backups |
| `apps/web/` | React 19 SPA: three-pane workspace, conversation/task/inbox/schedule views, settings dialog, API client, localization, and speech input |
| `dist/web/` | Production SPA assets served directly by Fastify when `dist/web/index.html` is present |

## 2. Server Architecture and Lifecycle

### 2.1 Startup and Shutdown Sequence

Process entry is in `apps/server/main.ts`; server assembly and runtime orchestration live in `apps/server/http.ts` and `apps/server/agent/runtime.ts`:

1. **Process and config initialization**: Sets `process.umask(0o077)` and parses environment variables with Zod via `readConfig(process.env)` (`apps/server/config.ts`).
2. **Exclusive data lock and reset recovery**: Ensures `HALO_DATA_DIR` (`0o700`), acquires an exclusive SQLite lock on `.halo-lock` (`apps/server/storage/data-lock.ts`) to prevent concurrent server/backup writers, and runs `recoverWorkspace()` to finish or roll back any interrupted workspace reset journal.
3. **Opening workspace and runtime (`openWorkspace()`)**:
   - Opens `app.sqlite` (`Store`) and applies sequential schema migrations (through `user_version = 5`, including unified `connector_accounts` / `connector_services` / `connector_apps` / `permission_policies`); instantiates `ConnectorManager` (hosting in-process MCP servers via `@modelcontextprotocol/sdk`).
   - `AgentRuntime.open()` initializes `~/.halo/workspace/`, builds `SandboxPolicy`, syncs the memory index (`WorkspaceMemory.syncIndex()`), and restores cached model catalogs (`ModelService.restoreCatalogs()`).
   - Runs the SRT startup self-check (`SrtExecutionEnv.verify()`). Failure is non-fatal to the server, but marks `sandboxAvailable = false` and omits local coding tools from registration.
   - Opens `pi.sqlite` and starts the Pi Durable `Harness` (`toolExecution: 'sequential'`, Halo-controlled retry budget).
4. **Route registration and runtime recovery (`runtime.start()`)**:
   - Registers security headers, CSRF/Origin checks, the maintenance gate, API route groups, and static SPA serving.
   - Recovers in-flight mail drafts, cleans stale sandbox spill directories, drains queued Pi conversation deletions, reconciles interrupted cancellations and stale `waiting_approval` runs, settles subagents, calls `harness.resume()`, and starts the `350 ms` scheduler loop.
5. **Graceful shutdown**: Handles `SIGINT`/`SIGTERM` and fatal runtime termination (marking `/health` `503` on fatal exit). Shutdown closes all active SSE streams, stops the scheduler loop and awaits active pump/distiller/mail cycles, closes `Harness` and `ModelService`, closes `Store`, and releases `.halo-lock`.

### 2.2 HTTP Route Groups and Request Boundaries

`apps/server/http.ts` mounts domain route groups and maps `ZodError` (`400`), `HttpError` (explicit status), and unexpected failures (`500`, without leaking sensitive payloads) through a central error handler:

| Route Group | Module | Scope |
| --- | --- | --- |
| Health and app config | `apps/server/http.ts` | `/health`, `/api/config` |
| Threads, runs, attachments, approvals, schedules | `apps/server/http.ts` | `/api/threads/*`, `/api/runs/*` (including SSE `/events`), `/api/attachments/*`, `/api/artifacts/*`, `/api/inbox/*`, `/api/mail-drafts/*`, `/api/schedules/*`, `/api/access-requests/*`, `/api/permissions`, `/api/execution-security`, `/api/preferences` |
| Workspace and memory | `apps/server/http.ts` | `/api/workspace-files/*`, `/api/memory/*` (topics, revisions/undo, distill jobs, consolidation, uncertain-batch resolution) |
| Models and providers | `apps/server/models/routes.ts`, `http.ts` | `/api/providers/*`, `/api/provider-auth/*` (including SSE), `/api/model` |
| Third-party connectors | `apps/server/connectors/routes.ts` | `/api/connectors/*` (unified catalog, authorize/cancel, token, check, disconnect, provider revoke, and OAuth callbacks) |
| Data export and reset | `apps/server/storage/data-routes.ts` | `/api/data/summary`, `/api/data/memory`, `/api/data/export`, `/api/data/reset` |

**Global HTTP invariants**:
- Every response sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and a strict `Content-Security-Policy`; all `/api/*` responses set `Cache-Control: no-store`.
- All mutating `/api/*` requests (non-GET/HEAD) and `GET /api/data/export` require `x-halo-request: 1`; when an `Origin` header is present, it must match the expected server origin (`403` otherwise).
- Export and reset operations enter `maintenance` mode, returning `503` to other `/api/*` calls and rejecting entry (`409`) if mutating requests, active runs, or pending OAuth sessions are in flight.

## 3. Frontend Architecture and State Synchronization

### 3.1 Shell and Navigation

- **Bootstrapping and appearance**: `apps/web/public/appearance.js` applies saved appearance settings before React mounts to prevent theme flash. `apps/web/main.tsx` intercepts standalone OAuth callback result views on `/settings` hash parameters and otherwise mounts `<App />`, which fetches `/api/config` before rendering `<Workspace />` (`apps/web/app/workspace.tsx`).
- **History API routing**: `apps/web/shared/navigation.tsx` provides a lightweight History API wrapper with no external router, serving `/` (chat), `/runs` (tasks), `/inbox`, `/schedules`, and `/settings` (modal `<SettingsDialog>`).
- **Supporting modules**:
  - `apps/web/i18n/`: `zh-CN` / `en` localization via `useSyncExternalStore` and cross-tab `localStorage` sync, plus provider auth message translation.
  - `apps/web/speech/`: Browser `SpeechRecognition` wrapper with secure-context checks and transcript merging.
  - `apps/web/settings/`: Seven settings sections with shared dirty tracking and auto-save on dialog close (blocking close on save failure).

### 3.2 Three-Layer State Synchronization

The frontend combines low-frequency visibility polling, single-run SSE streaming, and change-driven thread history fetches:

1. **Workspace visibility polling (`apps/web/shared/polling.ts`)**: `Workspace` polls `/threads`, `/runs`, `/inbox`, `/schedules`, `/access-requests`, and `/mail-drafts` in parallel every `3.2 s`, pausing while `document.visibilityState === 'hidden'`, skipping overlapping ticks, and polling immediately on tab focus.
2. **Active run SSE and initial hydration (`apps/web/conversation/run-view.tsx`)**: `useRunView` opens an `EventSource` to `/api/runs/:id/events` alongside a one-shot `GET /api/runs/:id` for fast hydration. A monotonic guard rejects out-of-order snapshots whose `revision` or `attemptId` regresses, and closes the stream once the run reaches a terminal status.
3. **Demand-driven thread sync (`apps/web/conversation/thread-sync.ts`, `chat-page.tsx`)**:
   - `threadSyncKey()` hashes the selected thread timestamp, detailed state/revisions of runs on that thread, and statuses of other runs so `/threads/:id/messages` and `/threads/:id/subagents` are refetched only when relevant state changes.
   - `mergeTimeline()` deduplicates persisted history and live SSE items by tool call, input, and message IDs, prefers persisted positive IDs, and retains `superseded` markers during mid-run steering.
   - Submissions carry a client-generated idempotency `key` (UUID) reused across retries; navigating away from a thread sends a best-effort `/api/memory/threads/:id/accelerate` hint for background memory extraction.

## 4. Shared Contracts Pattern (`packages/contracts/`)

`packages/contracts/` is the single source of truth between server and web, implemented exclusively with **Zod v4** (`@earendil-works/pi-schema` is used only inside `apps/server/agent/` for Pi Durable tool parameter JSON Schemas):

- **Symmetric boundary validation**: The server parses inbound params, queries, and bodies (`schema.parse()`, generally `.strict()` on write payloads) and normalizes outbound responses; the frontend validates every HTTP response in `api()` (`apps/web/shared/api.ts`) and every SSE payload in `useRunView()` with the same schemas.
- **Discriminated unions**: Variants such as `timelineItem`, `scheduleInput.period`, connector views/authorizations (`connectors.ts`), and provider auth prompts/events (`providers.ts`) use `z.discriminatedUnion` for exhaustive handling across both sides.
- **Embedded security constraints**: Attachment size/filename rules (`attachments.ts`), IANA timezone and mail header control-character checks (`index.ts`, `mail.ts`), OAuth origin and HTTPS/localhost endpoint constraints (`connectors.ts`, `google.ts`, `providers.ts`), and workspace file size limits and SHA-256 optimistic concurrency hashes (`workspace.ts`) are enforced centrally in the shared schemas.
