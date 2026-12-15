# Halo Technical Documentation

This directory contains living technical documentation for Halo developers, covering module boundaries, core data flows, state machines, and system invariants.

## Index

| Document | Scope |
| --- | --- |
| [Architecture Overview](architecture.md) | Repository layering (`apps/server`, `apps/web`, `packages/contracts`), server startup/shutdown lifecycle, frontend state synchronization, and shared contracts |
| [Runtime, Persistence, and Recovery](runtime-and-persistence.md) | Pi Durable run scheduling and projection, foreground/background subagents, schedules, dual SQLite boundaries, operation receipts and restart recovery, backups, and atomic resets |
| [Execution Sandbox, Permissions, and Approvals](security-and-approvals.md) | Anthropic SRT local tool sandbox, Manual/Full execution modes, unified approval state machine, Gmail send approval, and credential encryption boundaries |
| [Long-Term Memory and Personality](memory-system.md) | `SOUL.md` / `MEMORY.md` / topic memory layering, context injection rules, conflict-safe editing and undo, background extraction, consolidation, and uncertain-batch recovery |

## Relationship to Root Documentation

- Setup, configuration, everyday usage, and capability limits: [README.md](../README.md) ([简体中文](../README.zh-CN.md)).
- Docker Compose deployment, backup, and restore procedures: [DEPLOYMENT.md](../DEPLOYMENT.md) ([简体中文](../DEPLOYMENT.zh-CN.md)).
- Contributor workflow and coding conventions: [AGENTS.md](../AGENTS.md).
