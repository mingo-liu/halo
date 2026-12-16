# Execution Sandbox, Permissions, and Approvals

This document describes Halo's server-side security boundaries: the Anthropic SRT local tool sandbox, `manual` and `full` execution modes, the unified approval state machine, Gmail send approval, and credential encryption boundaries.

## 1. Anthropic SRT Local Tool Sandbox

Core modules: `apps/server/agent/srt-execution-env.ts`, `apps/server/agent/srt-worker.ts`, `apps/server/agent/srt-protocol.ts`, `apps/server/agent/sandbox-policy.ts`.

### 1.1 Worker Architecture and IPC Protocol

Pi Durable's local coding tools (`read`, `write`, `edit`, `bash`) are wrapped by `sandboxTool()` in `apps/server/agent/runtime.ts` and forced to execute through `SrtExecutionEnv`:

- **Isolated sandboxed worker**: Each invocation allocates a temporary session directory (`<tmpdir>/halo-srt-*/` with a `tmp/` scratch subdirectory) and a `0o600` `policy.json`, then launches `srt-worker.ts` inside a detached process group via `@anthropic-ai/sandbox-runtime`. The worker delegates filesystem/shell calls to Pi's `NodeExecutionEnv` under a minimal environment (`PATH`, `HOME`, `TMPDIR`, `LANG`, `OPENSSL_CONF=/dev/null`).
- **Validated JSON IPC**: Parent and worker communicate via line-delimited JSON over `stdin`/`stdout`, validated on both sides by Zod schemas in `srt-protocol.ts`. Unsupported `ExecutionEnv` methods return `not_supported` with no host-side fallback.
- **Cleanup and spill retention**: On `cleanup()`, `stdin` is closed, a `1500 ms` grace period precedes `SIGKILL` to the process group, and the session directory is removed. If a shell command created an output spill file inside `scratch`, `policy.json` and sibling entries are removed while keeping the spill path; `cleanupStaleSpills()` prunes spill directories older than 7 days on startup.
- **Fail-closed startup check**: `AgentRuntime.open()` runs `SrtExecutionEnv.verify()` (probing the workspace directory inside SRT with a `5 s` timeout). If platform requirements are missing (macOS: Seatbelt + `ripgrep`; Linux/Docker: `bubblewrap`, `socat`, `ripgrep`, and namespace support), verification fails closed: local coding tools are not registered and `GET /api/execution-security` reports `srtAvailable: false`.

### 1.2 Filesystem and Network Isolation

| Boundary | Enforcement Rule |
| --- | --- |
| Working directory | Defaults to `~/.halo/workspace/` (`HALO_WORKSPACE_DIR` override); startup rejects overlap with `HALO_DATA_DIR` or the application root |
| Protected paths (`denyRead` + `denyWrite`) | `HALO_DATA_DIR` (databases and `connector.key`), `<appRoot>/.env`, `SOUL.md`, `MEMORY.md`, `memories/`, `HALO_SANDBOX_CONFIG`, and session `policy.json` |
| Read/write allowlists | `read` restricts `allowWrite` to `scratch` only; `write`/`edit`/`bash` allow `workspace`, `scratch`, and explicitly granted external files |
| External file grant validation | `SandboxPolicy` rejects directories, missing files, symlinks, hard links (`nlink !== 1`), and any protected path |
| Outbound network | Disabled by default (`allowedDomains: []`, `strictAllowlist: true`); blocks private/loopback CIDRs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`) and Halo's local HTTP server; allowed destinations must be `hostname:port` and cannot be IP literals |

## 2. Execution Security Modes (`manual` vs `full`)

An optional server-owned JSON file configured via `HALO_SANDBOX_CONFIG` defines separate `writePaths` (max `16` absolute file paths) and `domains` (max `16` `hostname:port` entries) for `manual` and `full` modes. Without this file, Halo defaults to `full` mode with empty lists. Runtime mode selection is persisted in `app.sqlite` (`execution_settings`).

| Behavior | `manual` Mode | `full` Mode |
| --- | --- | --- |
| Offline workspace local tools | Run directly in SRT without approval | Run directly in SRT without approval |
| External file writes / sandbox network | Must be in `manual` allowlists (`403` otherwise); requires single-invocation `sandbox` approval | Fixed grants from `full` allowlists (`403` if outside); no local SRT approval |
| `bash` resource declarations | Declared via `sandbox.writePaths` / `sandbox.domains` | Same; declarations cannot exceed `full` allowlists |
| Public web tools (`search_web`, `read_source`) | Overrides `permissions.web === 'allow'` to require approval | Follows `permissions.web` |
| Connector and cloud PDF approvals | Enforced outside SRT | Enforced outside SRT |

**Mode pinning**: Each run snapshots the active mode into `runs.executionMode` at creation time (subagents inherit their parent's mode). Switching modes in settings affects only newly created runs; queued, running, waiting, and recovering runs retain their pinned mode.

## 3. Unified Permission and Approval State Machine

Core modules: `packages/contracts/permissions.ts`, `apps/server/agent/tools.ts`, `apps/server/storage/store.ts`, `apps/server/agent/runtime.ts`.

### 3.1 Permission Policies

- **Configurable permission groups (`permission_policies` table: `allow` / `ask` / `deny`)**: `web` defaults to `allow` (still asks in `manual` execution mode); connector permission groups (`github`, `gmail` read-only, `calendar`) default to `ask`.
- **Cloud PDF analysis (`analyze_pdf`)**: Outside demo mode, whenever the resolved tool model endpoint is not loopback (`localhost`, `127.0.0.1`, `[::1]`), Halo always requires per-invocation `pdf` approval showing the file name and destination origin.
- **Immediate revocation**: Setting a permission group to `deny` immediately rejects its `pending`/`approved` `access_requests` and wakes waiting runs; external read tools check `permissions[group] === 'deny'` both before and after executing the external request. Disabling or changing a Google service cancels its open requests.

### 3.2 `access_requests` State Transitions and Anti-Replay Checks

Approval groups are `web`, `github`, `gmail`, `calendar`, `sandbox`, and `pdf`. Each request is uniquely bound to `taskId` with a `24`-hour TTL:

```mermaid
stateDiagram-v2
    [*] --> pending: beforeTool creates request and sleeps
    pending --> approved: User approves
    pending --> rejected: User rejects or group set to deny
    pending --> expired: Past 24h TTL (expireApprovals)
    pending --> cancelled: Run cancel / supersede / retry / connector change
    approved --> applied: Consumed after digest and TTL check
    approved --> rejected: Group set to deny
    approved --> expired: Expired before consumption
    approved --> cancelled: Run cancel / supersede / retry / connector change
```

**Key invariants**:
1. **Slot release**: Creating a `pending` request atomically calls `markWaiting(runId, true)`, freeing the run's concurrency slot and pausing deadline expiry.
2. **Digest and version verification**: On resume, `beforeTool` re-validates `expiresAt` and a SHA-256 `digest`:
   - `sandbox`: hashes `[policyVersion, runId, revision, callId, tool, args, scope]`;
   - `pdf`: hashes `[runId, revision, callId, fileId, question, endpointUrl, model]`;
   - `web` and connector MCP tools (`github__list_repositories`, `github__list_issues`, `gmail__search_messages`, `gmail__get_message`, `gmail__get_thread`, `calendar__list_calendars`, `calendar__list_events`): hashes `[toolName, args, connector service revision]`.
3. **One-time claim**: For `sandbox` and `pdf`, `beforeTool` does not re-accept `applied` requests; `execute()` atomically transitions `approved -> applied` via `store.claimAccess(taskId, group, digest)`. `sandboxTool()` also re-checks that the run is not cancelling or superseding before launching SRT.
4. **No auto-retry on rejection**: Rejected or expired approvals suppress automatic retries (`approval_rejected`).

## 4. Gmail Drafts and Explicit Browser Send Approval

Core modules: `packages/contracts/mail.ts`, `apps/server/storage/mail-drafts.ts`, `apps/server/connectors/google/gmail-send.ts`.

Gmail sending is isolated from `permissions.gmail` (read-only) under a separate `gmailSend` OAuth scope (`gmail.send`), and is disabled in demo mode, scheduled/trial runs, and subagents.

1. **Authorized browser binding**: Completing `gmailSend` OAuth mints a 32-byte reviewer token, stores its SHA-256 digest and 30-day expiry in `connector_services.state` (`serviceId = 'gmailSend'`), and sets an `HttpOnly; SameSite=Strict` cookie (`halo_mail_reviewer`, or `__Host-halo_mail_reviewer` on HTTPS). Draft edits and send approvals require both origin verification and constant-time cookie digest verification.
2. **Draft persistence**: `propose_email` creates at most one plain-text draft per `(runId, revision)` together with `tool_receipts` in a single transaction, and never sends mail directly. Editing a draft checks and increments optimistic `version` and resets its `24`-hour TTL.
3. **Dispatch state machine and uncertain-outcome safety**:

```mermaid
stateDiagram-v2
    [*] --> pending: propose_email creates draft
    pending --> queued: Authorized browser approves (checks version/account/grant/from)
    pending --> rejected: User rejects
    pending --> expired: Past 24h TTL
    pending --> stale: Run cancel/supersede or gmailSend grant change
    queued --> stale: Run cancel/supersede/grant change or pre-send 409
    queued --> sending: dispatchMail atomic claim
    sending --> submitted: Gmail API 2xx (stores messageId)
    sending --> failed: Definite refusal (400/401/403/404/413/429)
    sending --> unknown: Network/timeout/5xx or server restart
```

`dispatchMail()` sends plain-text MIME with deterministic `Message-ID: <draftId.version@halo.local>` using `redirect: 'error'` and a `15 s` timeout. On restart, `mail.recover()` marks any `sending` draft `unknown` (never auto-retrying); offline backups quarantine active drafts in the snapshot copy.

## 5. Credential Encryption and Data Boundaries

Core modules: `apps/server/connectors/connector-credentials.ts`, `apps/server/http.ts`.

- **Encrypted at rest**: `<dataDir>/connector.key` (32 random bytes, `0o600`) encrypts secrets in `app.sqlite` using **AES-256-GCM** with a fresh 12-byte IV per record. Covered records: `connector_accounts` credentials (GitHub tokens, Google OAuth credentials), `connector_apps` credentials (auto-registered GitHub App credentials), and `model_data` entries (API keys, OAuth tokens, provider configs, cached catalogs).
- **Unencrypted local data**: Conversation transcripts (`pi.sqlite`), task/attachment/draft/schedule tables, and `~/.halo/workspace/` files are stored unencrypted locally and rely on host filesystem permissions. Cloud model providers receive prompts, tool outputs, and approved PDFs used during tasks.
- **Web export exclusions**: `GET /api/data/export` emits status-only connector summaries and excludes `connector.key`, all encrypted credentials, reviewer cookie digests, `model_data`, workspace Markdown files, `.env`, and `HALO_SANDBOX_CONFIG`.
- **Authentication boundary**: Halo has no built-in web login. Native runs bind `127.0.0.1:8788` by default; remote deployments behind a reverse proxy (such as Caddy) must enforce access control at the proxy layer.
