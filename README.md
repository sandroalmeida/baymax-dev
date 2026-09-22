# Baymax

> Autonomous multi-agent development cockpit and queue orchestrator.

Baymax is a local-first engineering daemon and orchestration cockpit designed to drain task catalogs serially using external coding agent harnesses (`claude`, `codex`, `opencode`, `agy`). It maintains deterministic task lifecycle progression directly on disk using Window Tide HTML documents, executes sandboxed CLI subprocesses, streams live execution telemetry over WebSockets, and enforces fresh-context peer reviews before atomic main-branch commits.

---

## Companion Documentation

The project architecture and design are maintained in the companion documentation spine under `docs/`:

- [**Product Vision**](docs/vision.html) (`docs/vision.html`) — Product tenets, problems solved, and non-goals.
- [**System Architecture**](docs/architecture.html) (`docs/architecture.html`) — Component boundaries, data model, and home-lab endpoint topologies.
- [**Implementation Plan**](docs/implementation-plan.html) (`docs/implementation-plan.html`) — 5 milestones spanning 69 PR-sized delivery steps.
- [**Task Catalog**](docs/tasks/index.html) (`docs/tasks/index.html`) — The authoritative disk-backed state machine tracking all active and completed tasks.

---

## Prerequisites

Before setting up Baymax, ensure your environment meets the following requirements:

1. **Operating System**: macOS (Apple Silicon / Intel) or modern Linux.
2. **Git**: Version 2.30+ installed and configured on your shell path.
3. **Node.js**: Version `>= 22.0.0` (Node.js 22 LTS or Node.js 25 recommended) and `npm >= 10.0.0`.
   ```bash
   node --version  # v22.0.0 or higher
   npm --version
   ```
4. **macOS C++ Build Tools** (for native `better-sqlite3` compilation):
   If building on macOS where Xcode license prompts occur, point `DEVELOPER_DIR` to Command Line Tools:
   ```bash
   export DEVELOPER_DIR=/Library/Developer/CommandLineTools
   ```
5. **Agent CLI Harnesses** (available on your `$PATH` for supervisor execution):
   - **Anthropic Claude Code**: `claude` (e.g. `npm install -g @anthropic-ai/claude-code`)
   - **OpenAI Codex CLI**: `codex`
   - **OpenCode**: `opencode`
   - **Antigravity CLI**: `agy`

---

## Quickstart

Get up and running in under 5 minutes:

```bash
# 1. Clone the repository
git clone https://github.com/sandroalmeida/baymax-dev.git
cd baymax-dev

# 2. Install dependencies
# On macOS, prepend DEVELOPER_DIR if Xcode license is pending:
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm install

# 3. Verify all checks pass
npm run ci

# 4. Build TypeScript bundle
npm run build
```

---

## Available Scripts

| Command | Purpose |
|---|---|
| `npm run ci` | **Local CI pipeline** — runs typecheck, lint, format check, tests, and build. |
| `npm run build` | Compiles TypeScript source from `src/` to `dist/`. |
| `npm run typecheck` | Validates TypeScript compilation without emitting output (`tsc --noEmit`). |
| `npm run lint` | Runs ESLint across `src/` and `test/`. |
| `npm run format` | Checks file formatting against Prettier rules. |
| `npm run format:fix` | Automatically formats TypeScript files in place using Prettier. |
| `npm test` | Runs the test suite via Vitest. |

---

## Runtime Conventions & Architecture

- **Daemon Server**: Fastify service binding locally to `http://127.0.0.1:4000`.
- **WebSocket Gateway**: Live telemetry and child process output streaming at `ws://127.0.0.1:4000/ws/terminal`.
- **Configuration & Storage**: Embedded SQLite database located at `~/.baymax/baymax.db` with automated migrations and WAL mode enabled.
- **Source Layout**:
  - `src/server/` — Core Fastify daemon, REST endpoints, and WebSocket terminal multiplexer.
  - `src/supervisor/` — Subprocess manager, lifecycle traps, and CLI harness adapters.
  - `src/catalog/` — Window Tide document parser, milestone scanner, and disk badge mutator.
  - `src/db/` — SQLite storage manager, migrations runner, and repository queries.
  - `src/types/` — Core domain types, harness types, task statuses, and configuration interfaces.

---

## Task Execution Loop

Baymax uses the **Window Tide Serial Drain Loop** for unattended task execution:

```
[Open] ──> /refine-report ──> [Ready] ──> /implement-report ──> [In Review]
                                                                     │
  ┌──────────────────────────────────────────────────────────────────┘
  ▼
/review-report (fresh-context subagent)
  ├─ Confidence < 90  ──> [In progress] ──> /address-report-review ──> (re-review)
  └─ Confidence >= 90 ──> [QA] ──> /commit-push-task ──> [Done] (committed & pushed)
```
