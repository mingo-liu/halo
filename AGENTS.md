# Halo Development Guidelines

## Communication

- Keep responses concise and concrete. Explain non-trivial changes with the problem, an example of the behavior, and the solution.
- Answer questions before starting implementation. Report what changed, which checks ran, and any remaining limitations.
- Use plain technical language without filler or emojis in code, commits, issues, or PR comments.

## Project Context

Halo is a personal agent built on Pi Durable, with web conversations, background tasks, research, attachment analysis, note approvals, and scheduled delivery. It uses Node.js 24+, TypeScript, Fastify, SQLite, React, and Vite.

- `apps/server/`: HTTP API, agent runtime and tools, model providers, attachments, schedules, and persistence.
- `apps/web/`: React UI, API client, conversation views, settings, speech input, and styles.
- `packages/contracts/`: shared API types and validation schemas. Coordinate server and UI changes here when an API changes.
- `test/`: tests run with Node's built-in test runner, plus fixtures.
- `README.md`: setup, configuration, runtime behavior, deployment, and backup instructions. Update it when user-visible behavior or setup changes.
- `doc/`: optional local documentation, ignored by Git. Keep instructions needed by all contributors in tracked files.

## Code Quality

- Read each file in full before editing it. For broad changes or investigations, read the connected implementation and tests rather than relying on search snippets.
- Check sibling implementations before introducing a new pattern. Keep changes focused on the requested behavior.
- Preserve intentional functionality unless its removal is part of the request. Explain any necessary behavior change.
- Follow the root TypeScript configuration. Server and test files run directly in Node, so use erasable TypeScript syntax; avoid enums, parameter properties, and namespaces that require JavaScript emit.
- Use explicit module imports and `import type` for type-only dependencies. Follow the repository's `.ts` import convention.
- Prefer `unknown` over `any` for external data. Validate at HTTP, provider, file, and storage boundaries using the existing schemas; trust validated types inside the application.
- Use discriminated unions for state variants. Avoid casts or redundant runtime checks that hide a modeling problem.
- Inspect installed dependency types and implementations before using an unfamiliar API. Fix the integration rather than deleting functionality to silence type errors.
- Keep helpers and abstractions proportional to their use. Comments should explain non-obvious decisions, invariants, or recovery behavior.

## Persistence and Agent Execution

- Preserve stored conversations, task history, approval state, and scheduled work across restarts. Account for existing databases when changing storage schemas or persisted formats.
- Review `apps/server/agent/runtime.ts`, `apps/server/agent/tools.ts`, and `apps/server/storage/store.ts` when changing execution, recovery, or tool side effects.
- Keep replay and retry behavior safe: reuse persisted operation receipts where required, and keep a business write and its receipt in the same transaction. Do not automatically repeat file or shell side effects whose outcome is uncertain.
- Keep permission and approval enforcement on the server. Reflect API and state changes in shared contracts and the UI.
- Keep tests and manual checks isolated from real user data. Use temporary data directories and fake providers or demo mode instead of live model calls unless explicitly requested.
- Keep credentials, databases, attachments, backups, and generated output out of Git. Preserve `.env` and existing local data during development.

## Development and Validation

Run commands from the repository root. Use `package.json` as the source of truth for scripts.

- Install dependencies with `npm ci` for a clean checkout.
- Run `npm run dev` and `npm run dev:web` for server and frontend development.
- After code changes, run `npm run check` and the tests relevant to the change. Read the full check output and resolve failures introduced by the change.
- Run a specific test with `node --test test/<name>.test.ts`. Run `npm test` when changes span multiple areas or need full regression coverage.
- Run every test file you create or modify. Use the existing fixtures and test patterns; exercise persistence and recovery when changing those mechanisms.
- For frontend changes, run `npm run build` and verify the affected flow in the running UI. The build checks types and produces the frontend assets served by Halo.
- For documentation-only changes, verify paths, commands, and the diff; application tests and a service restart are not required.

### Required Service Restart After Code Changes

After modifying code and completing the relevant checks:

1. Identify how the current Halo service is running.
2. Rebuild the frontend whenever frontend code changed. For Docker Compose, rebuild the service image when needed.
3. Restart Halo using its current startup method, then verify that `/health` returns HTTP 200 before handing off the work. The default local URL is `http://127.0.0.1:8788/health`; use the active configuration if it differs.
4. If restarting or the health check fails, report the reason and the current service state. Do not report successful delivery without verifying the running service.

## Dependencies

- Keep dependency changes limited to the task and review both `package.json` and `package-lock.json`.
- Refresh the lockfile when dependency metadata changes. Preserve the existing version policy rather than applying unrelated dependency upgrades or pinning changes.
- Review lifecycle scripts before executing scripts introduced by a new dependency.

## Git and Reviews

- Check `git status` before editing and before committing. Other sessions may have changes in the same working directory; preserve all work outside this task.
- Commit only when requested. Stage explicit paths and include only changes made for the current task.
- Avoid destructive workspace commands such as `git reset --hard`, `git checkout .`, `git clean -fd`, and `git stash`. Do not stage everything with `git add .` or `git add -A`, bypass commit hooks, or force-push.
- Keep commit messages concise and descriptive, using a suitable Conventional Commits type such as `feat`, `fix`, or `docs`.
- Review PRs through diffs and file reads without switching the current worktree's branch unless requested.
- When multiple reviewers are involved, collect their reports before presenting one consolidated review.
- Re-read the final diff before handing off. Identify pre-existing failures separately from failures caused by the current change.
