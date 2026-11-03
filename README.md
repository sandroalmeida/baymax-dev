# Baymax

> Autonomous multi-agent development cockpit and queue orchestrator.

Baymax is a local-first engineering daemon and orchestration cockpit designed to drain task catalogs, serially on each project's repository, using external coding agent harnesses (`claude`, `codex`, `opencode`, `agy`). It maintains deterministic task lifecycle progression directly on disk using Window Tide HTML documents, executes sandboxed CLI subprocesses, streams live execution telemetry over WebSockets, and enforces fresh-context peer reviews before atomic main-branch commits.

---

## Companion Documentation

The project architecture and design are maintained in the companion documentation spine under `docs/`:

- [**Product Vision**](docs/vision.html) (`docs/vision.html`) — Product tenets, problems solved, and non-goals.
- [**System Architecture**](docs/architecture.html) (`docs/architecture.html`) — Component boundaries, data model, and home-lab endpoint topologies.
- [**Implementation Plan**](docs/implementation-plan.html) (`docs/implementation-plan.html`) — 6 milestones spanning 85 PR-sized delivery steps.
- [**Task Catalog**](docs/tasks/index.html) (`docs/tasks/index.html`) — The authoritative disk-backed state machine tracking all active and completed tasks.
- [**Harness Compatibility**](docs/harness-compatibility.html) (`docs/harness-compatibility.html`) — Which seeded pipeline stages run with the installed CLIs, from the last `npm run smoke:harnesses`.

---

## Prerequisites

Before setting up Baymax, ensure your environment meets the following requirements:

1. **Operating System**: macOS (Apple Silicon / Intel) or modern Linux.
2. **Git**: Version 2.30+ installed and configured on your shell path.
3. **Node.js**: Version `>= 22.0.0` and `npm >= 10.0.0`. The repository pins Node.js 22 in `.nvmrc`, and GitHub Actions CI runs on that version. Run `npm run ci` on it (for example `nvm use`) so local results match CI. After switching Node versions, run `npm rebuild better-sqlite3`.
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

Antigravity stages use the official installed `agy` CLI as the daemon's OS user, with its saved subscription login. Install it using [Google's instructions](https://antigravity.google/docs/cli/install/), sign in with `agy`, and confirm a headless response before starting the daemon. Baymax adds no authentication environment variables, requests no API key, reads no login tokens and changes no authentication settings. An expired login is reported by the CLI; sign in again as the same OS user.

Google's [FAQ](https://antigravity.google/docs/faq/) says wrapping `agy` in third-party coding agents or applications is unsupported under consumer plans. The owner's subscription choice does not establish an exemption or vendor approval.

Initial protocol and continuation probes used CLI 1.3.1; the later live Baymax queue phase recorded CLI 1.3.3. Models come from `agy models`; discovered models remain unverified until tested through **Register and verify**. Efforts are `low`, `medium`, `high`, `xhigh` and `max` from installed help; the CLI rejects unsupported model/effort combinations without a fallback. An unset permission/sandbox choice preserves CLI defaults, which denied an edit in our disposable probe. Choose `accept-edits` for native `--mode accept-edits` when a phase must edit workspace files; `plan` passes `--mode plan`, and `sandbox` passes the boolean `--sandbox`. Shell-command permissions still depend on the CLI's own configuration. Baymax keeps slash expansion enabled and aligns phase skills under `~/.gemini/antigravity-cli/skills/<key>/SKILL.md`, using the same missing/drifted-copy start gate as Claude and Codex. The CLI's native permissions still decide which tools run: a denied tool or unchanged report cannot establish phase success.

Antigravity uses `--output-format stream-json` and a bounded `--print-timeout`. Baymax saves raw envelopes, normalized tools/text, the conversation ID, final usage, exact invocation and schema outcome. Missing, malformed, multiple or non-success final results fail the run even when the process exits zero. Replies are unavailable for CLI 1.3.1: a continuation probe returned the preceding turn's structured outcome. The cockpit explains this and offers a retry in a new session.

---

### Claude subscription and optional Anthropic API connections

Claude stages default to the native `claude auth login` subscription. Baymax checks the installed CLI's subscription login, clears inherited API/cloud/gateway authentication selectors, and leaves the native configuration and Keychain namespace implicit. It does not read or copy native OAuth credentials. A subscription stage records token consumption without treating the CLI's price estimate as an API charge.

For optional API billing, place one API key in a private, user-owned regular file outside the repository (mode `0600`, no symlink). Add an owner-local profile to `~/.baymax/claude-connections.json` (or `$BAYMAX_HOME/claude-connections.json`):

```json
{
  "connections": [
    {
      "id": "anthropic-api",
      "name": "Anthropic API",
      "billingMode": "api",
      "credentialFile": "/absolute/private/path/anthropic-api-key",
      "workspaceId": "wrkspc_REPLACE_WITH_YOUR_WORKSPACE_ID",
      "maxBudgetUsd": 0.5
    }
  ]
}
```

Replace the file and workspace references locally. An API key already scoped to one workspace may omit `workspaceId`; unscoped keys require the accessible workspace ID from the Anthropic Console. The default subscription profile is included automatically. HTTP requests accept only `parameters.connection` with an existing profile ID; they cannot supply keys, file paths, environment overrides or authentication helpers.

Refresh model discovery in the Harness registry, then choose the connection in each Claude pipeline stage. API model identities and verification are scoped to the connection, credential revision and workspace. Failed or partial discovery preserves the last successful list and its timestamp; unavailable, changed or retired routes cannot become new selections. Selecting or verifying an API model incurs API usage. Availability from the Models API alone does not verify native phase execution.

API execution uses the installed Claude CLI with `--bare`, a separate private configuration directory, the direct Anthropic endpoint and explicit access to the same aligned phase skills. Every API invocation passes its profile's positive `--max-budget-usd`; this is a client-side estimated limit that can overshoot, so use Anthropic account controls for account-wide limits. Authentication, credit, rate-limit and tool failures halt without changing connection. Task snapshots and execution records bind the connection, account/workspace and credential revision. Session replies keep that binding; changed or removed connections refuse continuation. Older Claude executions without a saved connection identity require a fresh phase retry.

Run details show connection, billing mode, workspace and estimated budget. The CLI's `total_cost_usd` is a conversation estimate including earlier resumed turns. Baymax retains that total, charges only the new turn's delta when previous evidence exists, and marks estimates accordingly. A missing prior total uses the existing token/rate-card estimate rather than attributing the entire conversation to the reply.

A run that reaches its limit halts as `BUDGET_LIMIT_REACHED`. The halt dialog shows the limit and what the task has spent across all its runs, and offers two actions. **Add $N to this task's limit** continues the same session, with a turn budget of the session's spend so far plus one more limit, because the CLI counts a resumed session's earlier spend. **Stop and keep the work** ends the run and leaves the changes uncommitted in the project folder, to finish outside Baymax or to continue by starting the queue again. A halt on the limit raised before this reason existed is recognized by its message.

### Model updates

Baymax checks model availability in the background at startup and when the Pipelines tab or editor opens. Automatic checks are due 15 minutes after the last attempt, including failed attempts. Set `BAYMAX_DISABLE_AUTOMATIC_MODEL_REFRESH=1` for offline deployments; an explicit daemon `modelDiscovery.automaticRefresh: false` also disables automatic checks. **Check for model updates** retries immediately, and concurrent requests share the same work.

Native Claude discovery uses a metadata-only initialization with isolated subscription authentication, tools and session persistence disabled. Codex discovery uses the installed CLI's paginated `model/list`, retaining hidden model history and explicit upgrade targets. Codex freshness requires a recent upstream cache timestamp, not just the time Baymax checked. API connections, OpenCode providers and home-lab servers retain separate freshness, failure and new-model summaries; failed or partial listings preserve the last successful catalog.

Suggestions use known model-family releases or source-supplied upgrade targets within the saved connection/provider/server. Local replacements are choices when a saved model disappears. Check and refresh leave pipeline selections intact. Open the editor, **Verify candidate** for the displayed model and effort, then **Apply** and **Save**. Verification runs a real harness call and may consume subscription or API usage. Refresh preserves unsaved edits; Apply changes only the selected phase's model and disclosed effort. Running tasks keep their saved snapshots.

## Quickstart

Get up and running in under 5 minutes:

```bash
# 1. Clone the repository
git clone https://github.com/sandroalmeida/baymax-dev.git
cd baymax-dev

# 2. Install dependencies
# On macOS, prepend DEVELOPER_DIR if Xcode license is pending:
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm install

# 3. Verify all checks pass (typecheck, lint, format, build, tests) on the pinned Node version
npm run ci

# 4. Start the Baymax daemon and web cockpit
npm start
```

Once started, open your browser to **[http://127.0.0.1:4000](http://127.0.0.1:4000)**.

Open **Settings → Managed repositories** and add the absolute path to a Git repository on the
Baymax host containing `docs/tasks/index.html`. Baymax stores the repository list and active
selection in `~/.baymax/baymax.db`; it does not automatically register the directory from which
the daemon was started. Select a repository in the header to browse its catalog and task documents.
The path is resolved on the server, so a repository on another machine must first be made available
to the Baymax host.

---

## Running the Application

### 1. Production Daemon & Web Cockpit (Default)

Baymax starts a local Fastify daemon on `127.0.0.1:4000` that serves the compiled React SPA dashboard from `ui/dist/`, provides REST endpoints, and hosts the live WebSocket terminal stream:

```bash
# Using npm script:
npm start

# Or from any working directory, using the compiled entry point's absolute path:
node /absolute/path/to/baymax/dist/src/start.js
```

#### Environment Configuration

The daemon supports configurable runtime variables:

| Variable | Default | Description |
|---|---|---|
| `BAYMAX_PORT` | `4000` | Port for the HTTP daemon and WebSocket gateway. |
| `BAYMAX_HOST` | `127.0.0.1` | Bind interface. Only loopback values (`127.0.0.1`, `::1`, `localhost`) are accepted; anything else stops startup. |
| `BAYMAX_HOME` | `~/.baymax` | Directory for persistent application data. |
| `BAYMAX_DB_PATH` | `$BAYMAX_HOME/baymax.db` | Optional full path override for the SQLite database. |
| `BAYMAX_AGENTS_HOME` | your home directory | The directory skill alignment looks under for the agents' folders (`.claude/skills`, `.codex/skills`, `.gemini/antigravity-cli/skills`, `.config/opencode/skills`; home-lab uses OpenCode). It is there for tests. Set on a real daemon, align writes where no agent reads, and every preview after that answers `same`. |

Baymax's server files, data directory, and managed repositories are separate locations. The
runtime does not infer a project from its current working directory. Remote browser access for a
home-lab installation still needs an authenticated private gateway or tunnel; the current API has
no user authentication. The daemon rejects requests whose `Host` is not a loopback name (403
`FORBIDDEN_ORIGIN`, which blocks DNS-rebinding pages), and it rejects writes and terminal WebSocket
upgrades whose `Origin` is not its own. A gateway or tunnel in front of it must therefore
present a loopback `Host` and, for browser writes, the daemon's own origin including the port
(for example, an `ssh -L 4000:127.0.0.1:4000` forward opened at `http://127.0.0.1:4000`); a proxy
that keeps its external hostname gets `403` on every request. Pipeline stage `parameters` accept only `endpoint`,
`endpointUrl`, `baseUrl`, `server`, and `timeoutMs`. A stage can also set a `sandbox`, a separate
field that takes one value from a fixed list for its harness and never arguments: for Codex
`read-only`, `workspace-write` or `danger-full-access` (passed as `--sandbox`), and for Claude
`acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk` or `plan` (passed as
`--permission-mode`). OpenCode and home-lab stages accept none. A stage with no `sandbox` passes no
flag, so the CLI's own configuration decides what the agent may touch; no built-in pipeline sets one.
`danger-full-access` and `bypassPermissions` run the agent without a sandbox on the daemon host.
`PUT /api/pipelines/:id` with `"sandbox": null` on a stage clears it, a value outside the stage's
harness list is refused with `400`, and the start preflight checks the flag for every stage that
sets a mode. Each execution record stores the mode its run was issued with (`sandbox`, or `null`). Each stage also names one `skill`, the key of a stored skill (see **Skills** under the REST API), and the phase's prompt is `/<key> <report path>`. `POST /api/pipelines` needs a `skill` in each of the four stages; a stage without one, or one that names a key the registry does not hold, returns `400`. On `PUT /api/pipelines/:id` a stage edit that leaves `skill` out keeps the saved one, and a clone copies it. The built-in pipelines, and every pipeline that existed before stages had a skill, name the built-in skill of each phase (`refine-report`, `implement-report`, `review-report`, and `address-report-review` for rework), so they send the prompts they sent before; so does a queued task whose pipeline copy was taken earlier. Each execution record stores the `skillKey` its stage named and the `skillVersion` that skill had in the registry when the phase started; a reply turn repeats those of the execution it continues. Each harness phase runs with a 60-minute default
time limit (`timeoutMs` overrides it). On timeout, Baymax terminates the harness's whole process
group and halts the run with `HARNESS_EXECUTION_FAILED`, whatever the CLI exited with (Codex exits 0
when it is stopped). Baymax requests an outcome report from each Claude, Codex and Antigravity phase: an object with
`outcome` (`completed`, `halted` or `needs_owner_decision`), `summary` (what was done, or why the
agent stopped) and `questions` (what the owner must answer). Claude and Antigravity are given the schema with
`--json-schema` and Codex with `--output-schema <file>`; the file is `schemas/outcome-report.schema.json`
beside the database file, never inside a managed repository. A review (and a reply turn of one) is
given a schema of its own, `schemas/review-outcome-report.schema.json`, which also requires
`verification`: how the change was verified — `live` (the project's documented live check ran),
`ci-only` (the project documents none) or `could-not-run` (the environment stopped it). A review report
without a valid `verification` is an invalid report. Baymax appends a short instruction to the
phase prompt, and the start preflight refuses a start (`409`) when the installed CLI does not list the flag.
The report never promotes a task: the Status badge still decides, so `completed` with the badge unchanged
halts as `STATUS_UNCHANGED`. An agent that reports `needs_owner_decision` halts the run as
`NEEDS_OWNER_DECISION`, and one that reports `halted` halts it as `AGENT_HALTED`, even on exit code 0
and whatever the badge says; both are resolved with `retry`, `skip` or `abort`, or answered with `reply` when the execution has an eligible resumable session. Antigravity continuation is unsupported. A review that stops at `could-not-run` halts as `ENVIRONMENT_LIMIT` instead, with no questions: the access it lacks is a limit of the run (`codex exec` cannot show a Computer Use approval, and every browser aborts at launch under `workspace-write`), so no chat answer grants it. The review prompt says so, and the owner waives the check by name in a `reply` or a `retry` note, so that the agent scores the rest, or passes the whole review with `approve` and a note. The halts that existed
before keep their reasons (a failed or timed-out run, `NEEDS_CLARIFICATION`, a commit made by the
agent, the review halts). Every halt that follows a harness run carries what the agent said, as
`agentSummary` and `agentQuestions` on the halt (`GET /api/projects/:id/run/halt` and the `task:halt`
frame), and the halt dialog shows them as text under Baymax's own message. A present requested payload that fails outcome validation halts an otherwise successful or
status-unchanged phase as `INVALID_OUTCOME_REPORT`, even when the badge changed. This includes
invalid outcome values, blank summaries, malformed questions, non-object JSON, blank text and
null. The same gate applies to resumed reply turns. Native process exits, timeouts, repository
and disk/review safety failures keep their existing priority. The invalid parsed report is
recorded as unreported, with its explicit halt reason, native exit metadata and raw transcript
retained. A missing (undefined) report or an unrequested report keeps the unreported fallback;
an Antigravity run missing its requested schema output fails; OpenCode and
home-lab stages are never asked for one. Stages must name a supported harness (`claude`, `claude-code`, `codex`, `opencode`,
`homelab`, `agy`). A report reaches finalize only when its newest review
callout (review-report places it first in the report) reads `confidence NN — promoted to QA`
with NN ≥ 90; a QA badge alone halts the run (`REVIEW_GATE_FAILED`, `MISSING_CONFIDENCE_SCORE` or `INVALID_CONFIDENCE_SCORE`). Pipelines can be edited while a queue runs. Each task runs on a copy of its pipeline, taken when the drain first starts work on it and kept across halts, retries and daemon restarts, so an edit reaches only tasks that have not started. A task halts (`REWORK_CAP_EXCEEDED`) when its failed review rounds reach that copy's `maxReviewRounds` (3 by default); the halt reports `failedRounds` and `maxReworkRounds`. Baymax counts the rounds itself: a review that leaves the Status badge at `In progress` is a failed round on its execution record, whatever heading the reviewer wrote. A task's failed rounds are the larger of two numbers: those records for its queue item, and the failed review headings in the report (`Review YYYY-MM-DD — confidence NN`, or the same heading beginning `Re-review`), which still count when the database is lost or a review was made outside Baymax. A report sent back to `In progress` with no heading Baymax can read therefore goes to rework. The recorded count is not reset while the task stays in the queue. At that halt the owner can give the task one more round (`extra_round`, **One more round** in the halt dialog): it raises that task's own limit just past its failed rounds, so the task goes to rework and then a fresh review, and it can be given again at each later cap halt. The grant is stored on the queue item (`extra_review_rounds`), so it survives a restart, and the pipeline and its copy are not changed. A `note` with it goes to the rework agent, as a retry's does. It returns `409` for any other halt. Since M9.4·1 each verdict callout the review writes (in the report and the writeup) also answers the report's acceptance criteria one by one, apart from the score: a `ul.review-criteria` list with one `li.criterion` per criterion (`data-verdict` `met`, `partly-met` or `not-met`, the criterion in `.criterion-text` and its evidence in `.criterion-evidence`), and a `ul.review-unrequested` list of work the report did not ask for. The review history (`GET /api/tasks/:id/history`) returns them as each round's `criteria` and `unrequested`, absent for a round written before; an unreadable verdict is read as `not-met`. The heading keeps its form, so round counting and the finalize gate read it as before. Since M9.4·2 the review gate also needs every criterion of the newest verdict's own callout `met`: a QA badge with a criterion `partly-met` or `not-met` (or unreadable) halts as `REVIEW_GATE_FAILED`, naming each one, before anything is committed, whatever the score; the owner may approve it as is, as any review gate failure. A round with no criteria list is gated on the confidence alone. The review skill promotes only at the threshold with every criterion met. A review's execution record holds how many criteria it found met and of how many (`reviewCriteriaMet`, `reviewCriteriaTotal`; `null` without a list), and the review history drawer shows **Criteria M / N** beside the confidence, marked ⚠ when not all are met.

A report left In progress with no review means an implementation stopped before it finished. The run does not halt on it: it sets the report back to Ready and starts implement in a new session, whose prompt names the files already changed and says to continue from them. This happens on a retry and when the queue starts again. A start accepts a dirty tree only when every changed path belongs to the first unfinished task, as recorded from any of its runs.

A queue run refuses to start while local `main` is behind `origin/main` or ahead of it with commits
the run did not create; the `409` names the unpushed SHAs. HEAD may move only through the active
task's own commits, so any other commit that appears during a phase halts the run
(`UNAUTHORIZED_COMMITS_DETECTED`) before anything is pushed. The task's own commits are finalize's
and a refine's: the refine skill publishes the report to `main` itself, so the run goes on past a
straight line of commits that each change only the task's report or a catalog page
(`docs/tasks/**/index.html`). Baymax pushes only commits it made, so such a commit left unpushed
halts the run, naming it; push `main` and retry. A start also refuses, with a `409`
naming the phase, harness, flag and CLI version, when a queued pipeline stage would invoke a CLI
that is not on `PATH` or pass a flag that CLI's `--help` does not list (`codex exec --help` for
Codex). This preflight runs only `--help` and `--version`, so it cannot tell whether a model is
available to your account. Claude phases run as `claude … --output-format stream-json --verbose -p
<prompt>`, Codex phases as `codex exec … --json <prompt>`, and OpenCode/home-lab phases as
`opencode run … --dir <repository> --format json <prompt>`. Antigravity uses its native JSON stream
as well; the preflight checks each harness's required flags. Baymax reads native events for the
session ID (stored on the execution record as `sessionId`) and reported token counts, retains the
original events in transcripts, and renders assistant text and tool calls/results for the terminal.
Phase decisions also apply native failure, requested-outcome and report/badge safety checks.
OpenCode/home-lab do not request structured outcomes. Finalize commits (`commitTimeoutMs`,
which also covers commit hooks) and pushes (`pushTimeoutMs`, which also covers pre-push hooks) each
default to five minutes; a project can set longer limits (see **Git time limits** below). It never
force-pushes or rewrites history. A failed push is retried up to three times, then leaves the commit
local and halts (`GIT_PUSH_FAILED`). A push that reaches its time limit is not retried, since it
would run the same hooks again: it halts at once with a message that gives the limit, not the hook's
partial output. A commit that times out halts the same way (`GIT_COMMIT_FAILED`). Commits and pushes
run in their own process group, so a time limit, a stop, an `abort` or the daemon's exit also ends
what their hooks started: SIGTERM, then SIGKILL a second later for what is left (a process that
starts its own session escapes this). They therefore have no controlling terminal, so a credential
prompt on the terminal fails instead of waiting. The commit is recorded in SQLite (`finalize_progress`), so the record survives
a restart. Resolving the halt with `retry` pushes that same commit instead of creating another one.
A failed Done commit restores the report to QA, so the Done step is retried rather than read as
complete. Pushing the recorded commits by hand is also fine: the retry sees them on `origin/main`
and finishes only the remaining Done step. Removing them by hand makes the retry refuse once,
naming the commit, and clears the record. A record whose task commit is on `origin/main`, with no
Done commit recorded and a report already Done at `HEAD`, is finished, so the next retry or start
clears it and other tasks can finalize. While the report is not Done, the record stays and the next
run retries the Done step; until then, another task that reaches finalize in that repository halts
as `UNAUTHORIZED_COMMITS_DETECTED`.

The default SQLite database is a file on disk, and daemon restarts reopen that file. For a future
Docker installation, mount the entire data directory (for example, set `BAYMAX_HOME=/var/lib/baymax`
and mount `/var/lib/baymax` as a persistent volume). Reuse that volume when a container is replaced.
SQLite uses WAL mode, so the database and its `-wal`/`-shm` companion files must stay together on
the same mount. `:memory:` is available for tests and does not persist.

### 2. Frontend Hot-Reload Development Mode (Optional)

If you are developing or modifying UI React components in `ui/src/` with Vite Hot Module Replacement (HMR):

1. Keep the Baymax daemon running on port 4000 (`npm start`).
2. In a second terminal window, launch the Vite dev server:
   ```bash
   npm run --prefix ui dev
   ```
3. Open **[http://localhost:5173](http://localhost:5173)**. The Vite dev server proxies `/api`, `/docs`, `/projects/<id>/docs`, and `/ws` requests to `http://127.0.0.1:$BAYMAX_PORT` (default `4000`) and presents them to the daemon as same-origin.

---

## Exploring the Web Cockpit

When you navigate to **`http://127.0.0.1:4000`**, you have access to the complete multi-agent management cockpit:

1. **Cockpit Header & Lifecycle Controls**:
   - Live state badges: `Idle`, `Running`, `Paused`, `Halted`.
   - Visual phase progression bar (`Refining` → `Implementing` → `Reviewing` → `Finalizing`).
   - Run state, active task, phase and halts come from the daemon. They load from the selected project's `GET /api/projects/:id/run` and `GET /api/projects/:id/run/halt`, and from `GET /api/runs` for a run under way in any project, when the page opens and refresh every 2 s while a run is active. **Start** posts `POST /api/projects/:id/run/start` for the selected project, and the run appears only once the daemon reports it. A refused start shows its error, and nothing advances on a timer. A start refused because a skill is not aligned also shows, for each skill it names, a button that opens that skill in the **Skills** tab. The button opens the skill once: a later visit to the tab shows the list. Every snapshot sets the phase, so nothing carries over from an earlier run or another project. The header stays on standby until the run names a task. The queue rows reload when the run finishes a task or changes state. A failed refresh is shown in the cockpit until the daemon answers again.
   - **Run details**: the **Runs** button on a queue row, or beside the cockpit's active task, opens a page listing every execution of that task, newest first (`GET /api/executions?projectId=…&taskId=…`): phase, harness, model, effort, start time, duration, exit code or timed out, the halt it led to, session ID and token counts (estimates are marked). A review's row also shows how it verified the change (`reviewVerification`: **Live check**, **CI only** or **Live check could not run**); a review that passed without running the live check is marked with ⚠, and a review from before levels were kept shows none. The review history drawer shows the same level beside each round's verdict and confidence: `GET /api/tasks/:id/history` sets `verification` on the round each review execution wrote (matched oldest first by its verdict and confidence), and none on a round no execution wrote, such as a human approval. **Show** on a row reveals the exact call Baymax made: the binary and arguments as one line quoted for a POSIX shell, with a **Copy** button, plus the working directory and the environment variables Baymax added. The page only reads, with one exception: the reply to a halted agent (below). It refreshes every 2 s while the task has a running execution or the queue is on that task, reads once more when that stops, and says so when the daemon cannot be reached or answers with an error. **Back**, any tab, or selecting another project leaves it.
   - **Run output**: **Output** on a run row opens everything that execution output, under the row, one run at a time. The saved lines come from `GET /api/executions/:id/transcript` in pages. For a run that has ended the first 500 lines are shown and **Load more** adds the next page. For a running execution every saved page is read and the view then goes on with the socket's `task:event`, `task:stdout` and `task:stderr` frames by sequence number, so each line is shown once and none is skipped; it reads from the API again when a frame skips ahead, when the socket reconnects and when the run ends. Assistant text, tool calls with their whole input, tool results (closed until clicked), errors and plain output are separate entries, and **Raw** shows the saved lines as JSON instead. The view follows new output until you scroll up; **Jump to end** returns. It is not limited to the cockpit console's 1,000 frames, and it sends nothing but `GET` requests. A run whose transcript could not be saved shows no output here; the cockpit console still shows it live.
   - **Reply to a halted agent**: when the run halts on one of the nine reasons a `reply` answers, the halt dialog shows a reply field and **Send reply** beside the other actions, and a button that opens the task's run details on the output of the halted run. When the agent listed questions, each one gets its own answer field and the reply field takes anything else: the UI sends one reply with every question and its answer in the agent's order, marks a question left blank as not answered, and needs at least one answer or other text. A single reply box is on the run details page, under the output of the task's newest execution, while the run is halted on that task. Both send `{ "action": "reply", "taskId", "reply" }` to `POST /api/projects/:id/run/resolve` of the halted run's project. Before it offers the field, the UI reads the task's newest execution (`GET /api/executions?taskId=…&limit=1`) and repeats the daemon's checks that need no CLI: the run has ended, its turn was not answered by another session, the halt followed that execution (or was read from the report), it stored a session ID, and its harness is Claude Code, Codex, OpenCode or home-lab. When one fails there is no field: the reason is shown in its place, and the retry button reads **Retry in a new session**, because a retry starts the phase again without the conversation. A `SESSION_LOST` halt says that the agent's session could not be continued and that nothing further ran. The daemon decides in the end: a send it refuses (another unfinished task is ahead in the queue, or the installed CLI lost a resume flag), or one that gets no answer, shows the error and keeps the typed text. On the run details page the reply turns that continued an execution are shown under its output, in order: for each, the message as Baymax sent it (the reply, followed by an outcome instruction only for a schema-requesting harness; OpenCode/home-lab receive the reply without that instruction) and that turn's output, live while it runs. A reply turn also has its own row.
   - **Retry note and answers**: the halt dialog's note field says what a note does: a retry sends it to the agent that runs next, and a skip or an abort only records it. A clarification halt shows one answer field for each question the report asks, and **Submit Answers** stays disabled until each has an answer. The answers go into the report and, where the refine session that asked can be continued, to that session.
   - **Running projects**: above every tab there is one chip for each project with a run under way (`GET /api/runs`), with its task and phase, the halt holding it, or what it waits for (a home-lab slot). A chip's **Open** selects its project and opens the cockpit; its Pause, Resume and Abort act on that project's run. A halt in a project that is not selected also shows a notice, `<project> halted: <message>`, whose **Open** selects that project, where the halt dialog opens. The queue's **Start** asks the daemon first (`GET /api/projects/:id/run/availability`): while a start would be refused, because another run holds the repository or the limit on running projects is reached, it stays disabled and shows the daemon's own reason. **Settings** has the limit on running projects (`GET/PUT /api/settings`).
   - Global emergency actions: **Pause**, **Resume**, and **Emergency Halt**. These act on the run of the project they are shown for (the cockpit's selected project, or the run chip's running project) through `POST /api/projects/:id/run/pause`, `POST /api/projects/:id/run/resume` and an `abort` resolution, and the cockpit shows the resulting state, and any toast, only after the daemon confirms it. Reset, from the cockpit or the Queue tab, reopens the halt resolution while the selected project's run is halted. Pause takes effect at the next phase boundary: the phase already running finishes, and nothing is killed. A resumed run re-runs its safety checks (HEAD, working tree, review gate) before dispatching again. While paused, a run still holds its repository and its place in the limit on running projects: another start of that project, or of a project on the same repository, is refused, and in its queue only the task it is on is held in place, as during a run. A paused run cut off by a stop or crash restores as halted.
2. **Visual Planning Execution Queue**:
   - **Catalog Staging Drawer**: Browse and stage pending tasks from the project's Window Tide task catalogs (`docs/tasks/`). Reports that discovery skipped (unreadable, or missing an ID or title) or that share an ID are listed in an expandable notice at the top of the drawer, and the daemon logs them as a warning.
   - **Drag-and-Drop Reordering**: Intuitively prioritize task execution order.
   - **Pipeline Presets**: Assign one of the presets saved in the daemon (`GET /api/pipelines`) to each queued task. The **Pipelines** tab lists every saved preset with its stages, its review round limit and any failed or stale model, offers New pipeline, Edit, Clone, Set default and Archive, and lists archived presets (`GET /api/pipelines?includeArchived=true`) with Restore (`POST /api/pipelines/:id/unarchive`). Archive shows which waiting tasks (never started) will leave their queues, in every project (`GET /api/pipelines/:id/archive-preview`), and asks for a new default when archiving the default; `POST /api/pipelines/:id/archive` then removes them and archives in one transaction. Started tasks keep running on their pipeline copy, and a running drain skips any task removed from its queue. The editor sets each stage as harness → model → effort → skill → sandbox, the skill from the stored skills (`GET /api/skills`) and the rest from the model catalog (`claude`, `codex`, `opencode`, `homelab`, `agy`; failed models are disabled), sets the review round limit, and can register and test a missing model in place; an edit sends only the fields you changed. Pipelines are global: the tab is the same whichever project is selected. The drawer re-reads the catalog from disk each time it opens. Beside each stage's skill the list shows how the copy installed for the stage's agent stands (`aligned`, `differs`, `missing` or `refused`). OpenCode and home-lab stages both show the standing of the shared OpenCode copy; `not checked` is reserved for a harness with no supported skill folder.
   - **Skills**: The **Skills** tab, between Pipelines and Costs, lists every stored skill (`GET /api/skills`) with its key, description, current version and last change, a mark on a built-in one, and each pipeline stage that names it (from `GET /api/pipelines?includeArchived=true`; an archived pipeline is marked). Opening a skill shows its name, description and body as plain text. Save sends only the fields you changed (`PUT /api/skills/:key`) and gives a new version; a save that fails shows the daemon's message and keeps what you typed. The history lists every version, newest first: an older one opens read only, and any two can be compared line by line, with removed lines marked `-` and added lines `+`. New skill creates one (`POST /api/skills`); nothing deletes one. Leaving a changed form (Cancel, another skill or version, a new skill, another tab, closing the page) asks before the change is dropped. Skills are global: the tab is the same whichever project is selected. Two browser windows that edit the same skill are not told apart: the later save wins, and both stay in the history. Each skill in the list also shows how its installed copy stands for Claude, Codex, Antigravity and OpenCode (from `GET /api/skill-alignment`); the home-lab entry directs you to align OpenCode, whose skill folder it shares. A skill's page has an **Installed copies** section with the same, the reason a copy differs, and **Align** for a copy that is missing or differs. Align first shows what it would do, read at that moment: the diff of a copy that differs, or the text of one that is missing. It writes only on **Write it**, for that agent and that skill alone (`POST /api/skill-alignment/apply`), and then reads the standings again; **Cancel** writes nothing. A save of a new version closes an open preview, since its lines were read for the version before. If the daemon refuses the apply (an agent is at work, or a path is a link), its message is shown and nothing changes. The standings are also read again after a save, which leaves the installed copies behind the new version.
   - Every list comes from the daemon: projects, catalogs, queue rows, pipelines, skills, CLI harnesses and home-lab servers. When the daemon is unreachable or a probe fails, the cockpit shows empty or error states, never sample records.
3. **Live Integrated Terminal Console**:
   - Shows the active task's harness stdout and stderr, streamed over `/ws/terminal`. The socket survives React StrictMode and reconnects after drops or a daemon restart (retrying again on a network or visibility change once its attempts run out). It refreshes the run on every reconnect (re-sending any subscription), shows only the active task's output, and keeps at most 1,000 frames. The server pings clients every 30 s and drops any that stop answering. A closed browser never stops a harness.
   - High-performance terminal emulator built with Xterm.js and the Fit addon.
   - Carries the child process's stdout, stderr and events from the daemon to the browser over `ws://127.0.0.1:4000/ws/terminal`. The console is display only: it takes no keyboard input, and nothing a client sends reaches a harness process. An answer to a halted agent goes through **Send reply** in the halt dialog.
4. **Cost Attribution & Analytics**:
   - Every harness execution in a queue run writes one `cost_ledger` row, including failed or aborted ones, since they still cost tokens. Tokens are parsed from the harness output when it carries a usage line the parser recognizes; otherwise the row holds a character-count estimate, which the ledger does not flag. Each row is attributed to the report file, milestone, project, phase, harness and model. Home-lab runs are kept at $0.00. Each row's ID is its execution ID, so writing the same execution again never duplicates it. A retry adds rows only for the phases it actually re-runs. A failed ledger write is logged and broadcast (`task:cost_error`) and never stops the run.
   - Real-time token consumption parsed across all agent CLI runs.
   - Dual-mode visualization toggle:
     - **Direct API Spend**: Raw provider token costs based on model rate cards.
     - **Total Effective Cost (Amortized)**: Incorporates monthly developer subscription seats (ChatGPT Plus, Claude Pro, etc.) amortized across active coding sessions.
5. **Halt Resolution Modal**:
   - Triggers when an agent run encounters a blocking defect, branch conflict, or review confidence below 90%.
   - Interactive options to **Retry** with guidance, **Abort** run, or **Skip** with documented reviewer rationale, and **Send reply** to answer the agent in its own session (see *Reply to a halted agent* above).

---

## Interacting via REST & WebSocket APIs

You can also interact with and script the daemon directly using `curl` or any HTTP/WebSocket client:

- **Health Check & DB Connection**:
  ```bash
  curl -s http://127.0.0.1:4000/health | jq .
  ```
- **Detected Coding Agent Harnesses**:
  ```bash
  curl -s http://127.0.0.1:4000/api/harnesses | jq .
  ```
- **Model Catalog** (models, effort levels and sandbox modes per harness):
  ```bash
  curl -s http://127.0.0.1:4000/api/harnesses/models | jq .
  ```
  The daemon fills the catalog in the background after it starts, and `POST /api/harnesses/models/refresh` fills it again. Codex models and their effort levels come from Codex's own `~/.codex/models_cache.json`; home-lab models come from each server's `/v1/models`; Claude Code lists no models, so only its effort levels (from `claude --help`) are discovered. A model a source stops reporting is marked `stale`, never removed. Models already used by a pipeline are kept as `registered`.

  A model no source discovers is registered, and tested, with `POST /api/harnesses/models` and `{ "harness": "claude", "model": "claude-opus-5-5", "effort"?: "high" }`. Baymax runs one short real call through that harness in a temporary directory (never a managed repository, 120 s limit) and stores the entry as `verified`, or as `failed` with the harness's error text; the response is 200 either way. `POST /api/harnesses/models/verify` re-runs the test for a catalog model. Creating a pipeline, or changing a stage's harness or model, is refused with `400` when that model is not in the catalog or its latest test failed.
- **Active Projects & Catalogs**:
  ```bash
  curl -s http://127.0.0.1:4000/api/projects/active/catalogs | jq .
  ```
  `active` is the selected project; any project ID works in its place. The selection is what the cockpit shows: changing it neither stops nor moves a run. A project's documents are served at `/projects/PROJECT_ID/docs/…` (for example `curl -I http://127.0.0.1:4000/projects/PROJECT_ID/docs/tasks/index.html`), so a document URL keeps naming the same project whichever project is selected; `/docs/…` serves the selected project's.
- **Cost Attribution Summary**:
  ```bash
  curl -s http://127.0.0.1:4000/api/costs/summary | jq .
  ```
  A Claude or Codex phase's cost row holds the token counts the CLI reported in its usage event. When no usage was reported, the counts are estimated from the length of the output (a usage-looking line in a tool's output is never read as the CLI's report), and the row is flagged (`is_estimated` in `cost_ledger`; `isEstimated` on the `task:cost_updated` frame). Rows written before the flag existed have no value for it.
- **Execution Records** (read-only; one per harness process a queue run started, newest first):
  ```bash
  curl -s 'http://127.0.0.1:4000/api/executions?projectId=PROJECT_ID&taskId=TASK_ID&limit=20' | jq .
  curl -s http://127.0.0.1:4000/api/executions/EXECUTION_ID | jq .
  ```
  Each record holds the run, project, queue item, task and phase; the harness, model and effort; the binary and its full argument list, the working directory, and the environment variables Baymax itself added (never the inherited environment; an API key is stored as `[redacted]`); the start and end time, duration, exit code, signal, whether the phase timed out, the halt reason it led to, the outcome report the agent ended with (`report`, or `null`) and whether it gave one (`reported`: `true`, `false` for a run that ended without a valid one, `null` while it runs or when it was cut off). A reply turn's record names the execution whose session it continues (`continuesExecutionId`, otherwise `null`). A review's record also holds how it left the Status badge (`reviewVerdict`: `promoted` for `QA`, `failed` for `In progress`, `null` for any other badge and for every other phase) and the score of the verdict heading it added (`reviewConfidence`, or `null` when it added none Baymax can read). When it records that verdict, Baymax also records the fingerprint of the change the review judged (`reviewFingerprint`): a SHA-256 over every path that differs from `HEAD`, untracked files included, with each path's working-tree bytes and executable bit, so it is the same whether or not anything is staged. It leaves out the files a review and finalize write themselves: the task report, its PR writeup, every catalog page (`docs/tasks/**/index.html`) and every findings note (`docs/tasks/**/notes.md`). It is `null` for every other phase, for records from before it was kept, and when Git could not be read (logged; the run goes on). `reviewFingerprintPaths` holds each path's own digest in it (path to SHA-256, `null` where the fingerprint is and for reviews from before it was kept), so a later change can be named path by path. `reviewVerification` is the `verification` level of the review's outcome report (`live`, `ci-only` or `could-not-run`; `null` for every other phase, for an unreported review and for records from before it was kept). The record's ID is the execution's cost ledger row ID. `projectId`, `taskId` and `limit` are optional; `limit` defaults to 100 and accepts 1–500. A record is written when the process starts (`state: "running"`) and again when it exits (`finished`). A record still `running` when the daemon starts belongs to a daemon that died mid-phase and is reported as `interrupted`. The records are an audit trail in SQLite (`executions`). Three things only are read from them to decide what runs: a task's failed review count; for a `reply`, the newest execution of the halted task (its session, harness, model, effort and sandbox; and the session's earlier cost rows for a Codex turn); and, before a finalize, the fingerprint of the task's newest promoting review (`reviewFingerprint`, `reviewFingerprintPaths`), which decides whether finalize commits or halts. Without those records finalize finds no reference and commits unchecked, as for a review from before fingerprints were kept. A failed record write is logged without stopping the run. Each record also carries `tokens`: the input, output and cache token counts and the estimate flag of the cost ledger row with the same ID, or `null` when no cost row was written (a run still going, or one stopped before any harness output).
- **Execution Transcripts** (read-only; everything one harness process printed, in pages):
  ```bash
  curl -s 'http://127.0.0.1:4000/api/executions/EXECUTION_ID/transcript?after=0&limit=500' | jq .
  ```
  Each execution's output is saved as it arrives, one JSON object per line, in `transcripts/<executionId>.jsonl` beside the database file (`$BAYMAX_HOME/transcripts/` by default; never inside a managed repository). The directory and its files are readable by their owner only, and an execution that printed nothing has no file. A line has a sequence number `seq` (from 1, no gaps), a timestamp `ts`, a `stream` and a payload: `event` with the structured native event for Claude, Codex, Antigravity, OpenCode and home-lab, `stdout` with the raw `chunk` for an adapter that does not read events, and `stderr` with the raw `chunk` for any of them. The endpoint returns the lines after `after` (default 0), at most `limit` of them (default 500, 1–2000), with `lastSeq`, `hasMore`, the file `size` in bytes and `running`. An unknown execution ID is `404`; an execution with no saved transcript returns no lines. Transcripts survive a restart and are never deleted automatically. A transcript that cannot be written is logged and the run continues.
- **Model Prices** (USD per million tokens; a model with no price is costed at $0.00):
  ```bash
  curl -s http://127.0.0.1:4000/api/rate-cards | jq .
  curl -s -X PUT http://127.0.0.1:4000/api/rate-cards/claude-opus-5-5 \
    -H 'Content-Type: application/json' \
    -d '{"inputRatePerMillion":5,"outputRatePerMillion":25,"cacheReadRatePerMillion":0.5,"cacheWriteRatePerMillion":6.25}' | jq .
  ```
  The Costs tab's **Model prices** section lists every catalog model, marks the ones with **No price**, and edits the same values. Rates must be numbers of 0 or more. A price you change on a seeded model survives restarts; costs already recorded are not repriced.
- **Active Repository Docs** (available after a repository is configured):
  ```bash
  curl -I http://127.0.0.1:4000/docs/tasks/index.html
  ```
- **Registered Repositories**:
  ```bash
  curl -s http://127.0.0.1:4000/api/projects | jq .
  curl -s -X POST http://127.0.0.1:4000/api/projects \
    -H 'Content-Type: application/json' \
    -d '{"path":"/absolute/path/to/repository"}' | jq .
  curl -s -X PUT http://127.0.0.1:4000/api/projects/<project-id>/reference-repositories \
    -H 'Content-Type: application/json' \
    -d '{"paths":["/absolute/path/to/backend"]}' | jq .
  ```
  A project can name up to 10 **reference repositories**: other local repositories its phases may read but never write, such as the backend whose contracts and fixtures a mobile app follows. The `PUT` replaces the whole list (`[]` clears it); each path must be an existing git working-tree root that is not the project, not inside it and does not contain it, and holds none of `* ? [ ] { } ( ) \`. Each is stored as its real path (`referenceRepositories` on the project), and the list is also edited under **Managed repositories** in Settings. Every phase reads the list and checks each path again when it starts, so an edit applies from the next phase, a retry or a reply on, and a reference that moved or vanished halts the phase (`HARNESS_EXECUTION_FAILED`) before its CLI starts. The phase prompt, and a reply, then list them after any operator note under `Owner-approved read-only reference repositories for this run (inputs only, never the target repository):`, which the phase skills' repository boundary guard (item 6) lets the agent read and never write. Access depends on the harness. Claude gets `--settings` permission rules, `Read(//<path>/**)` allowed and `Edit`, `Write` and `NotebookEdit` there denied, in both billing modes; they hold in every permission mode, `bypassPermissions` included, and also stop shell writes Claude recognizes (redirects, `touch`, `cp`, `mkdir`, `sed -i`, `tee`). Under `bypassPermissions` or `--dangerously-skip-permissions` a command that writes by other means (an interpreter, `git -C <path> add`) is not stopped. The paths are never `--add-dir` working directories. Codex gets nothing: `read-only` and `workspace-write` read the whole disk and write only to the project and temp folders, while `danger-full-access` has no sandbox. Antigravity and OpenCode get no extra access, only the prompt. `BAYMAX_REAL_CLAUDE_PERMISSIONS=1 npx vitest run test/reference-repositories-claude-cli.test.ts` checks the rules against the installed `claude` with a local stand-in for the API (no model call, nothing billed).

  **Git time limits**: a repository whose hooks run longer than five minutes gets its own limits, under **Managed repositories** in Settings (in minutes) or with `PUT /api/projects/PROJECT_ID/git-timeouts` and `{ "commitTimeoutMs": 900000, "pushTimeoutMs": 1800000 }`. The `PUT` replaces both: a missing or `null` limit goes back to the default. Each is a whole number of milliseconds from 1,000 to 86,400,000, or the route returns `400`. Finalize reads the limits at each commit and push, so raising one on a halted run reaches its `retry`.
- **Saved Planning Queue** (use a registered project ID from `/api/projects`):
  ```bash
  curl -s 'http://127.0.0.1:4000/api/queue?projectId=PROJECT_ID' | jq .
  curl -s -X POST http://127.0.0.1:4000/api/queue/stage \
    -H 'Content-Type: application/json' \
    -d '{"projectId":"PROJECT_ID","tasks":[{"id":"M1.1·1","href":"m1/task-example.html","milestoneId":"m1","milestoneTitle":"M1"}]}' | jq .
  ```
  The queue is stored per project in SQLite. `GET /api/queue` reads each task's current status from its HTML report. `PUT /api/queue/reorder` accepts every queued `queueId` exactly once; `PUT /api/queue/:queueId/pipeline` changes an assignment and drops the task's pipeline copy, so its next phase uses the newly assigned pipeline as it is at that point (the way to move a halted task off the pipeline it started with), `DELETE /api/queue/:queueId?projectId=…` removes an item, and `DELETE /api/queue?projectId=…` clears the project's queue.

  Every run control names the project whose run it acts on, under `/api/projects/:id/run`; none acts on an implied “current” run. Start serial execution with `POST /api/projects/PROJECT_ID/run/start` (no body). `GET /api/projects/PROJECT_ID/run/availability` answers `{ canStart, reason }` before a start: the same repository-lock and limit checks a start makes, with the same sentences as its `409`, and `canStart: false` with no reason for a project whose own run is under way. It is advisory: a start checks again. `GET /api/settings` returns `{ maxRunningProjects }` (1 by default); `PUT /api/settings` with `{ "maxRunningProjects": N }` sets it (a whole number of at least 1, else `400` and nothing saved). Lowering it stops no run under way; it only refuses further starts. The daemon returns `202` with a run ID; `GET /api/projects/PROJECT_ID/run` reports that project's run, task, phase, and halt or completion message, and `GET /api/projects/PROJECT_ID/run/halt` its halt. `GET /api/runs` lists the run of every project that has one, each with its halt. For a registered project with no run the two reads return `404` and pause, resume and resolve return `409`, each saying the project has no queue run; an unknown project ID returns `404`. A start requires a registered Git root on `main` with a clean working tree. It also requires that each stage's skill is installed, for that stage's agent, as Baymax stores it (see **Skill alignment** below): otherwise it returns `409` and starts nothing. During a run, the daemon halts with `FOREIGN_GIT_CONFLICT` if a changed file is missing from the task writeup's file-by-file tour, or if the companion writeup or `docs/tasks/index.html` is a symlink. While the limit on running projects is reached, or another run holds the project's repository, another start returns `409`, naming the runs that hold it. Selecting another project and editing another project's queue are allowed, and the run keeps its own project and repository. The running queue may change too: the run reads it again before each next task, so a task added or moved there runs in queue order and one removed does not. Only the task the run is on is held in place: removing it, moving it, changing its pipeline, or clearing the running queue returns `409`. A task the run did not check at its start gets the same skill, permission and CLI checks before its first phase, and a failure halts the run on it (`HARNESS_EXECUTION_FAILED`). Phase output and halt events stream through the terminal WebSocket.

  A harness that exits non-zero with text naming a usage limit (`usage limit`, `limit reached`, `rate limit`, `quota`; the list is `USAGE_LIMIT_PATTERNS` in `src/orchestrator/usageLimit.ts`) halts its run as `USAGE_LIMIT_REACHED`, with the message `The <harness> account reached a usage limit: <the line that named it>`; a run stopped by its time limit, or any other failure, still halts as `HARNESS_EXECUTION_FAILED`. Only that run halts: another project's run goes on. It is resolved with `retry` (once the limit has reset), `skip` or `abort`; a `reply` does not answer it.

  A halted run is resolved with `POST /api/projects/PROJECT_ID/run/resolve` and `{ "action": "retry" | "skip" | "abort" | "add_budget" | "extra_round" | "clarify" | "approve" | "reply", "taskId"?, "note"?, "answers"?, "reply"? }`. The run records the action first and then applies it. An action it cannot apply returns `409` (`400` for malformed answers), and the halt stays in place. While the daemon is stopping, start and resolve return `503`. Every action but `abort` first makes the check a start makes on the skills of the tasks still to run (see **Skill alignment** below): while one is not aligned it returns `409` with the same list, the halt stays, and no answer or approval is written to the report. `retry` resumes the halted task from its disk status with its uncommitted bundle, which must still pass the bundle check. On a `NEEDS_CLARIFICATION` halt it returns `409` while the report still asks, since the run would halt again before any phase starts; it goes on once the report was edited by hand. A `retry` with a `note` gives the note to the agent: the first harness phase the run then starts for that task has it in its prompt, after the slash command and the report path (`Note from the operator, who is retrying this phase: <note>`). That phase starts a new session. The note is used once. A retry that leads to finalize, or that halts before it starts a phase, tells no agent; the note of any other action is only recorded. `skip` moves past the halted task for the rest of the run, and needs a clean working tree. `abort` kills the running harness's whole process group, then ends the run as `aborted` with the bundle left on disk. `clarify` is valid only for a `NEEDS_CLARIFICATION` halt. It writes the answers into a dated **Clarification** section of the report, marks the `<!-- CLARIFY -->` block as answered, and resets a `Needs clarification` status to `Open`. It then continues the refine session that asked, with each question and its answer as that session's next message, when three things hold: the report, with the answers in it, calls for refine; the task's newest execution is a refine execution; and that execution passes every check a `reply`'s must pass (below). Otherwise the task goes on from the report in a new session, and the clarify is not refused. One case differs: when a task that is neither finished nor skipped is ahead in the queue, no session is continued and the run takes that task first, as it did before. The response says which: `data.session` is `"continued"` or `"new"`, and `data.message` names the session or the check that failed. A clarification halt lists every question of the report's `<!-- CLARIFY -->` block (`clarificationQuestions`), also when the runner of a phase raised it after the agent wrote the block, and a clarify needs one answer for each. A retry note or an answer that holds a NUL character returns `400`: it cannot be passed to a CLI. `reply` answers the halted agent in its own session: `{ "action": "reply", "reply": "<text>" }` continues the session of the task's newest execution (`claude … --resume <session-id> -p -- <text>`, `codex exec resume … -- <session-id> <text>`, or `opencode run --session <session-id> --dir <repository> --format json … -- <text>` for OpenCode/home-lab; the `--` ends the options, so a reply may begin with a hyphen) with the model, effort and sandbox that execution's record holds, not the pipeline's current ones; on `codex exec resume`, which has no `--sandbox` flag, the sandbox goes as `-c sandbox_mode="<mode>"`. The halted phase is not started again from its slash command. The turn is then held to what the phase must do: the time limit and the exit code, HEAD unchanged, a halt read from the report, the badge the phase must leave, and the phase's requested-outcome contract, including the documented absent/unrequested fallback. OpenCode/home-lab are not asked for a structured outcome. The run goes on to the next phase or halts again, and a halt can be answered again. A reply is valid for `NEEDS_OWNER_DECISION`, `AGENT_HALTED`, `STATUS_UNCHANGED`, `HARNESS_EXECUTION_FAILED`, `BLOCKED_SELF_CHECK`, `INTERRUPTED_IMPLEMENTATION`, `UNEXPECTED_STATUS` and `INVALID_OUTCOME_REPORT`, and returns `409` for every other halt. It goes only to the agent that halted: it also returns `409` when the halt did not follow that newest execution and was not read from the report before a dispatch. The halt itself names the execution it followed (`executionId` on the halt), so a halt raised in finalize (a failed fetch there halts as `HARNESS_EXECUTION_FAILED`, and no agent halted) or by a phase that failed before its process started is refused, also when that newest execution once halted for the same reason. It returns `409` as well when a task that is neither finished nor skipped is ahead of the halted one in the queue: an accepted reply is the next thing the run does. It is never sent to a new session: it returns `409` when the execution stored no session ID, when its harness cannot resume (including Antigravity), or when the installed CLI's resume command lacks a flag the reply passes (the `409` names it), and `400` when the text is blank. If the resumed process reports another session ID, Baymax stops it at once and halts as `SESSION_LOST`, which is resolved with `retry`, `skip` or `abort`; a turn that exits 0 without naming its session is `SESSION_LOST` too. A turn that another session answered stores no session ID, and no later reply continues it, also after a retry. A reply that was accepted is kept until the run takes it or ends; a later request that is refused does not drop it. Each reply turn is its own execution, with `continuesExecutionId` naming the one it continues, its own transcript and its own cost row. Codex reports a continued session's total token counts, so a Codex reply's row holds the total less what the session's earlier executions were recorded with. A reply turn of a review counts as a failed round only when it moved the Status badge. The reply text is stored with the run's other operator actions. The run position, its halt, skipped tasks, operator actions, and any unpushed finalize commit are stored in SQLite (`drain_runs`, `finalize_progress`). After a restart, the project's `GET /api/projects/:id/run/halt` and `GET /api/projects/:id/run` report the same halt. A run cut off by a stop comes back halted as `DAEMON_STOPPED`. Stopping the daemon, or sending it SIGINT, SIGTERM or SIGHUP, stops the run before its next step: no new phase starts, an in-flight fetch or push is killed, and finalize takes no further Git step. It also kills harness process groups before the database closes. A retry resumes from the recorded finalize state. A second signal, or a stop that runs past 10 s, exits at once, and the exit handler SIGKILLs any remaining harness. `abort` interrupts a finalize the same way, so it never publishes a Done step. `approve` is the operator approving the work as it is. It is valid only for a review halt (`REWORK_CAP_EXCEEDED`, `REVIEW_GATE_FAILED`, a missing or invalid confidence score, or `REVIEWED_CHANGE_DIFFERS`) and needs a `note` giving the reason (`400` without one). It sets the report to `QA`, adds a `Review <date> — human approval — Approved → QA` verdict with the note to the report and the writeup, and resumes, so the task goes straight to commit and push. The finalize gate accepts that verdict only when the run recorded the `approve` action for the task; the same heading written by a harness halts with `REVIEW_GATE_FAILED`. The approval approves the tree as it stands at that moment: the recorded action holds that tree's fingerprint and each path's digest (`409` when Git cannot be read to take it), and finalize compares with it as it does with a review's. Before every finalize, Baymax computes the fingerprint of the tree (see `reviewFingerprint` above) and compares it with the newer of the task's newest promoting review and the run's newest approval of the task. When they differ, nothing is committed: the run halts as `REVIEWED_CHANGE_DIFFERS`, the message names the paths that changed (each path whose digest differs or that only one side has, up to 20, then `and N more`), and the report goes back from `QA` to `In Review`, so `retry` reviews it again and `approve` takes the tree as it is. A review recorded without a fingerprint (one from before fingerprints were kept, or whose Git read failed) finalizes as before; one recorded before per-path digests were kept is still compared, and its halt names every path of the current change. When the tree cannot be read at that moment, the run halts with the same reason and leaves the badge at `QA`. A finalize that commits no bundle is not compared: one that resumes after its own recorded task commit (a failed push or Done step, a push made by hand, a stop), whose commit holds the bundle the comparison let through, and one whose tree has nothing at all that differs from `HEAD` (a task commit made without a record, by a stop during a long commit hook or by hand), which halts as `NOTHING_TO_COMMIT` as before. A tree where only the report or the writeup still differs, with the reviewed code gone, is compared and halts.
- **Skills** (the text each phase's agent works by, held in the daemon's database):
  ```bash
  curl -s http://127.0.0.1:4000/api/skills | jq .
  curl -s http://127.0.0.1:4000/api/skills/review-report | jq .
  curl -s http://127.0.0.1:4000/api/skills/review-report/versions/1 | jq -r .data.body
  curl -s -X PUT http://127.0.0.1:4000/api/skills/review-report \
    -H 'Content-Type: application/json' \
    -d '{"body":"# Review report skill\n\n…"}' | jq .
  ```
  A skill has a `key` (kebab-case, at most 64 characters, never changed), and at each version a `name`, a one-line `description`, a `body` and a `contentHash`: the SHA-256, in hex, of the name, the description and the body, each followed by a newline. The body is agent-neutral Markdown: it has no agent's front matter, and it names another skill as `{{skill:<key>}}`, not as `/name` or `$name`. `GET /api/skills` lists every skill at its current version, without the body. `GET /api/skills/:key` returns the current version with its body and the list of its `versions`; `GET /api/skills/:key/versions/:version` returns the skill as it was at that version. `POST /api/skills` with `key`, `name`, `description` and `body` creates a skill at version 1 (`400` for a key that is not kebab-case or for an empty field, `409` for a key that exists). `PUT /api/skills/:key` with any of `name`, `description` and `body` saves a new version (`400` when none is given or one is empty, `404` for an unknown key); a save that changes nothing adds no version. Earlier versions stay readable, the body is limited to 200,000 characters, and there is no delete. On its first start with this table the daemon seeds the four phase skills (`refine-report`, `implement-report`, `review-report`, `address-report-review`) as built-ins, once by key: a built-in you have edited is not overwritten at a restart. The seeded text merges the rules of the Claude Code and Codex copies of each skill, and adds two stops for unattended runs: a reviewer whose required check cannot run because of the environment stops without scoring, and a rework agent stops when no review note asks for a code change. A pipeline stage names a skill by its key, and the phase's prompt is `/<key> <report path>`. **The agent still runs the copy installed in its own folder** (`~/.claude/skills`, `~/.codex/skills`, `~/.gemini/antigravity-cli/skills`, `~/.config/opencode/skills`, shared by home-lab): the daemon reads and writes those folders only when you ask it to (see **Skill alignment** below), so a skill you create or change here runs only once it is installed for the stage's agent. A queue run does not start, and a halted run does not go on, until it is. The `skillVersion` on an execution record says which stored version the stage pointed at.
- **Skill alignment** (writing the stored skills into each agent's own folder; nothing is written until you ask):
  ```bash
  curl -s http://127.0.0.1:4000/api/skill-alignment | jq '.data.agents[] | {agent, supported, files: [.files[] | {key, file, status}]}'
  curl -s 'http://127.0.0.1:4000/api/skill-alignment?agent=claude&key=review-report' | jq '.data.agents[0].files[0].diff'
  curl -s -X POST http://127.0.0.1:4000/api/skill-alignment/apply \
    -H 'Content-Type: application/json' \
    -d '{"agents":["claude","codex"],"keys":["review-report"]}' | jq .
  ```
  A stored skill is rendered for Claude as `~/.claude/skills/<key>/SKILL.md`, for Antigravity as `~/.gemini/antigravity-cli/skills/<key>/SKILL.md`, and for Codex as `~/.codex/skills/<key>/SKILL.md` plus `agents/openai.yaml`. A `SKILL.md` has front matter (`name:` is the skill's key, `description:` the stored description as a double-quoted string), then the body with each `{{skill:<key>}}` written as `/<key>` for Claude, Antigravity and OpenCode and `$<key>` for Codex, then a marker as its last line: `<!-- baymax-skill: <key> version <n> hash <contentHash> -->`. `GET /api/skill-alignment` is the preview: it reads only the files it would write and writes nothing. For each agent it lists every file with a `status`: `missing` (with the text that would be written), `same` (the installed bytes are the ones that would be written), `differs` (with a `diff`: each line `same`, `removed` when only the installed file has it, or `added` when only the new one does), `kept`, or `refused`. It also gives the registry's version and the version the installed file's marker names (`null` for a file with no marker of that skill: one written by hand, or copied from another skill's folder). Beside `files`, each agent has `skills`: one entry for each skill with its `status` for that agent (`aligned`, `differs`, `missing` or `refused`, with the `reason` of a refusal), the registry's version and the installed one. It is the status of `SKILL.md` alone, since that is the file the agent reads: `same` there is `aligned`, and a Codex `agents/openai.yaml` that is missing or written by hand changes nothing. A file that `differs` only in the line break at its end says so in a `note`, since no line of its diff is marked. `agent` and `key` narrow it. OpenCode is supported at `~/.config/opencode/skills/<key>/SKILL.md`. Home-lab stages use that same OpenCode agent; the `homelab` preview entry directs the owner to align OpenCode. An `agents/openai.yaml` that is there is `kept`: Baymax never compares or replaces it, since the registry holds no short description or default prompt; one that is missing is created from the skill's name and description, with the marker as its first line. Only that first line of a kept file is looked at, so the preview says which version a yaml of Baymax's own came from, also once the skill has moved on. `POST /api/skill-alignment/apply` writes only the agents and keys it names (both lists required). A skill or an agent named twice is written once. Applies are carried out one at a time: of two sent at the same moment the second waits, finds the file already written and answers `unchanged`, with no backup of its own. A file that is `same` is not touched; one that differs is first copied to `$BAYMAX_HOME/skill-backups/<UTC time>/<agent>/<key>/`, which Baymax never cleans up, and then replaced in one step, with the permissions it had. The answer lists each file as `created`, `replaced`, `unchanged` or `kept`, with the path of its backup. Apply answers `409` while an agent is at work on a phase or a reply (also after a pause was asked for, until that phase ends); it is allowed while every run is paused between phases, halted or ended. A key that is not kebab-case or an unknown agent is `400`, an unknown key `404`, and then nothing is written for the other names of the request either. A skill folder or a file of Baymax's that is a symbolic link is never followed: it is `refused` in the preview, with the reason, and makes apply answer `409` with nothing written. So is a file that cannot be read, and a skills folder, or a folder above it up to the home, that is a file or a link leading nowhere; the rest of the preview still answers. Such a folder that is a link to a folder is used as it is. Other skills and other files in those folders are never read or changed. The agents' folders are looked for under your home directory, or under `$BAYMAX_AGENTS_HOME` when that is set (the test suite sets it, so no test reaches the real folders).

  **A run starts only on aligned skills.** `POST /api/projects/:id/run/start` reads, for every unfinished task on the queue, the skill of each of the four stages of its pipeline (a started task's own copy of the pipeline, the live pipeline for the others) and compares the `SKILL.md` installed for the stage's agent with what Baymax would write. A stage on `claude` or `claude-code` reads Claude's folder and one on `codex` reads Codex's. A stage on `agy` reads `~/.gemini/antigravity-cli/skills`. If any is not `aligned`, the start returns `409` and nothing is started or written. The message names each such stage (`Skill preflight failed: review runs review-report on codex: the installed copy differs from the stored skill. Align the skill in the Skills tab, then try again.`), and `error.skills` lists the same as data: `phase`, `skill`, `agent`, `status`, and `reason` for a refused path. A stage whose skill the registry does not hold (a damaged database: no skill can be deleted) is listed with the status `unknown`; aligning cannot clear that one, so the message then says to give the stage a skill the registry holds, and the cockpit offers no button for it. `POST /api/projects/:id/run/resolve` makes the same check before a halted run goes on (`Resume preflight failed: …`). A task further down the queue whose report can no longer be read is not checked there: the run halts on it when it reaches it, as before. The check reads files only: nothing is ever installed for you. OpenCode and home-lab stages read and check the OpenCode copy at `~/.config/opencode/skills/<key>/SKILL.md`. Their phase prompt explicitly asks the native skill tool to load the selected skill. The check is made at a start and at a resume after a halt: a skill saved while a run is going, or while it is paused, is not caught until the next of those.

  **The first start on a machine where Align was never applied is refused** for every stage on Claude, Codex, Antigravity, OpenCode or home lab. Skill files written by hand in the agents’ skill folders carry no marker and are not the text Baymax writes, so they are `differs`. Applying the four phase skills for the agents used by your pipeline clears it. Each replaced file is backed up first. For Claude and Codex:
  ```bash
  curl -s -X POST http://127.0.0.1:4000/api/skill-alignment/apply \
    -H 'Content-Type: application/json' \
    -d '{"agents":["claude","codex"],"keys":["refine-report","implement-report","review-report","address-report-review"]}'
  ```
  The **Skills** tab does the same for one skill and one agent at a time, with the diff shown first.
- **WebSocket Terminal Stream**:
  Connect to `ws://127.0.0.1:4000/ws/terminal` (or `ws://127.0.0.1:4000/api/ws/terminal`) for the terminal stream. The daemon sends output and events; a client sends only `subscribe` and `unsubscribe` messages (`{ "action": "subscribe", "taskId"?, "processId"?, "projectId"?, "runId"? }`) and a `ping`, which is answered with a `pong`. A subscription keeps only the frames that match every field it names (a frame that does not carry a field passes that field): two projects can hold reports with the same ID, so a client following one task names its project, or its run, too. The cockpit's console shows output only for the selected project's run, matched by task, project and run.
  `task:stdout` frames carry a phase's readable output. For Claude, Codex, Antigravity, OpenCode and home-lab phases, each step also arrives as a `task:event` frame whose `data.event` has a `kind` (`session`, `text`, `tool_call`, `tool_result`, `error`, `turn_completed`, or `unknown` for an event Baymax does not interpret) and the CLI's own object in `raw`. A stdout line that is not an event at all arrives with `kind: "raw_text"`, the line in `text`, and no `raw`. Antigravity text fragments carry `delta: true` and render inline without added line breaks. Output frames also carry `executionId`, and a frame that is a transcript line carries that line's `seq`: `task:event` and `task:stderr` for Claude, Codex, Antigravity, OpenCode and home lab, `task:stdout` and `task:stderr` for the others. A client connects to the socket first, then loads the execution's saved transcript, notes its `lastSeq`, and keeps only the socket frames whose `seq` is greater. For a Claude message, `raw` is one content block; the first event from each message line also carries `envelope`, the rest of that line (`parent_tool_use_id`, `uuid`, `timestamp`, `tool_use_result`, …), so the CLI's line can be rebuilt from the two. The readable `task:stdout` frames of a Claude, Codex, Antigravity, OpenCode or home-lab phase have no `seq`: each repeats an event. Every frame a queue run broadcasts, including its halt and resolution frames, also carries the run's `projectId` and `runId`; `GET /api/projects/:id/run`, `GET /api/projects/:id/run/halt` and `GET /api/runs` return the same two fields.

---

## OpenCode hosted providers

Install the official CLI with `npm install -g opencode-ai`. Authenticate providers using
`opencode auth login` or the provider's documented environment key, such as
`OPENROUTER_API_KEY` or `DEEPSEEK_API_KEY`. Baymax inherits native CLI authentication;
pipelines contain provider/model identifiers, with no API key or credential-store copy.
[OpenCode provider setup](https://opencode.ai/docs/providers/) describes each provider.

Refresh the catalog with `POST /api/harnesses/models/refresh`. The installed CLI's
`opencode models --refresh --verbose` supplies configured provider IDs, per-model variants,
base prices, release/family metadata and tool-call support. A listed model is unverified until
its test call succeeds. The editor's Provider selector filters model choices; the saved ID stays
qualified, for example `openrouter/qwen/qwen3.7-flash` or `deepseek/deepseek-chat`.
Retired OpenCode choices are unavailable and show their historical test result; saved selections remain editable. Only the tested variant is labeled verified; unsupported variants fail before agent execution.
A capabilities change invalidates the previous verification, and a failed listing preserves the
last catalog rather than retiring models from incomplete output.

OpenCode phases use `run --dir <repository> --format json --model <provider/model>` and
`--variant` when selected. Provider selection is explicit: hosted Qwen/Gemma IDs stay hosted. Choosing a native provider on an existing local stage clears its saved endpoint/server selectors while retaining its timeout. Unchanged local stages keep their route. Inline parameters take precedence over a phase’s top-level stage override, matching pipeline storage and validation.
An explicit local endpoint/server uses a native inline OpenAI-compatible provider configuration;
endpoint override variables such as `OPENCODE_BASE_URL` are not routing controls. Baymax records
that configuration as redacted and passes credentials as environment references. Configurable
home-lab server management is delivered by ADHOC·4.

The phase time limit includes native model validation. Its listing process and the agent run
share the phase supervisor and remaining budget, so cancellation or an expired deadline stops
validation and prevents agent dispatch. Recorded execution duration includes the model check.
Standalone catalog refresh keeps its separate ten-second listing and 4 MiB output bounds.

Align OpenCode in the Skills tab before starting its stages (including home-lab stages).
The native skill tool loads `~/.config/opencode/skills/<key>/SKILL.md`; startup checks its exact
registry version. JSON events feed readable live output, original saved envelopes, session IDs,
and per-step input/cache/output/reasoning tokens. Provider-reported cost is preserved in the raw
step-finish metadata; the cost ledger continues to use its configured rate cards. Replies use
`--session` and the same-session guard. Usage on a reply belongs to that invocation, not the
whole session. Structured outcome reports are unavailable in this CLI's headless interface;
report badges and visible clarification/review callouts continue to control phase outcomes.

Live compatibility evidence on 2026-10-10: OpenCode 1.18.35 executed
`openrouter/qwen/qwen3.7-flash`, resumed its session, and loaded a disposable phase skill that
changed a temporary report from Open to Ready. The adapter also validates direct provider IDs;
DeepSeek was not live-verified because no DeepSeek credential was configured.

## Testing Guide

Baymax includes comprehensive unit, integration, and UI component test suites powered by Vitest.

```bash
# Run all tests (UI interaction tests opt in to happy-dom per file; run `npm run build` first, or use `npm run ci`)
npm test

# Run tests in interactive watch mode
npx vitest

# Run targeted test suites
npx vitest test/http-websocket-integration.test.ts   # Gateway & WebSocket integration
npx vitest test/ui-app.test.ts                       # UI Application Shell & routing
npx vitest test/drain-state-machine.test.ts          # Queue state machine
npx vitest test/cost-ledger.test.ts                  # Cost attribution engine
npx vitest test/subscription-amortization.test.ts    # Developer seat amortization
```

### Release gate

`test/release-gate-e2e.test.ts` runs inside `npm test` (and so `npm run ci`) and takes one report through the whole lifecycle with everything the daemon ships:

- the HTTP API and the `/ws/terminal` WebSocket;
- the default coordinator and the default adapters of the default preset;
- the review gate, the cost ledger, and finalize with its push.

It runs against a throwaway Git repository whose `origin` is a local bare repository. The only double is the harness executable. `test/helpers/fakeHarnessCli.mjs` is installed as `claude` and `codex` on a test-only `PATH`; it answers `--help` and `--version`, prints each CLI's JSON event stream with its session ID, continues a session it is asked to resume, reports through the schema it is given, records the arguments of every call, and plays each phase skill's disk effects. The suite rests on these scenarios:

- a report goes from Open to Done on `origin` through a failed review (confidence 70), a rework round and a passing review;
- a daemon stopped mid-phase restarts halted as `DAEMON_STOPPED`, and `retry` finishes the report;
- three failed reviews halt with `REWORK_CAP_EXCEEDED`, with nothing committed or pushed;
- an agent that asks, and a reply in its own session: implement ends with `needs_owner_decision`, the run halts as `NEEDS_OWNER_DECISION`, and the reply continues the same session with the session ID, model and effort stored on the execution's record. The report reaches Done on `origin`, and every turn (refine, implement, the reply turn, review) has an execution record and a transcript of its own;
- a lost session: a reply turn that another session answers halts as `SESSION_LOST`, with nothing committed or pushed;
- Baymax's own round count: a reviewer that heads its failed rounds `Re-review …` still halts with `REWORK_CAP_EXCEEDED` at the limit, and again after a restart;
- the skill drift check: with an installed copy that differs from the stored skill, the start answers `409` and names the stage; after Align the same start runs to Done on `origin`.

The other tests of the file hold the details of these behaviors: replies that are refused, retry notes and clarifications, the skill each stage runs, and Align while an agent is at work.

The suite asserts that `origin` is the local bare repository and that `claude` and `codex` resolve to the fakes, so it never reaches a real remote or an installed agent CLI. It also moves `HOME` to a folder of the test's own and asserts that none of the folders a daemon writes to by default (`~`, the data directory, the agents' home, the skill backups) is under the real home. Run it alone with `npx vitest run test/release-gate-e2e.test.ts` (about two and a half minutes).

### Live check of Baymax itself

The release gate proves the lifecycle inside the test runner. The **live check** proves the built daemon as it ships: it starts `dist/src/start.js` as its own process and takes one report through it over HTTP. One runner (`src/verification/liveCheck.ts`) is behind two entry points:

- the **application action** on the running daemon. As every route does, it answers under `data`. `POST /api/live-check` starts a check and answers `202` with `{ data: { id, state: "running", startedAt, steps: [], evidenceDir } }` (`409` while one is running; one at a time). `GET /api/live-check/:id` answers `{ data: result }` as it stands, steps included (`404` for an unknown ID), and `GET /api/live-check` answers `{ data: [result, …] }`, the 20 most recent. A finished result is `{ id, state: "passed" | "failed", startedAt, endedAt, steps: [{ name, ok, message, durationMs }], failedStep?, evidenceDir, error? }`; `error` is set only for a check that failed outside its steps (its evidence folder could not be written), which has no `result.json` and is answered from memory. A daemon given one stop signal while a check runs stops the check, which still runs its evidence and cleanup steps before the daemon exits. Under `npm start` a single Ctrl-C usually reaches the daemon twice (npm forwards it), and the daemon then exits at once: the check keeps no `result.json`, but its exit hook still kills the scratch daemon and removes its folder;
- the **command** `npm run live-check` (after `npm run build`), which prints each step, the result and the evidence folder, and exits `0` when every step passed and `1` otherwise. Ctrl-C, SIGTERM or a hangup (a closed terminal or SSH session) stops the check and still runs its evidence and cleanup steps; a second signal within a second (npm forwarding the same Ctrl-C) is the same stop, and a later one exits at once, the exit hook still removing the scratch daemon and its folder.

The five steps run in order: **launch** (a scratch `HOME`, `BAYMAX_HOME` and `BAYMAX_AGENTS_HOME`, none of the machine's Git configuration or inherited `GIT_*` variables (so a check run from a Git hook never touches the caller's repository), the scratch daemon in its own process group so that stopping it also stops what it started, a free loopback port of its own, never 4000, and a `PATH` holding only `test/helpers/fakeHarnessCli.mjs` as `claude` and `codex`); **doctor** (`/api/health`, every migration applied, the four built-in skills and the pipelines seeded); **drive** (Align into the scratch agents home, a writing mode for each stage, then one report in a disposable repository with a bare `origin` goes Open → Done, through a clarification halt that the check answers); **evidence**; and **cleanup** (the daemon stopped and the scratch folders removed, after a failure too). A failed step is named in `failedStep`, and the steps after it except evidence and cleanup do not run. No model is called and nothing leaves the machine. The owner's database, home, agent skill folders, registered projects and queue are never touched, and a daemon already on port 4000 keeps running.

The evidence folder is `$BAYMAX_HOME/live-checks/<id>/` of the daemon or command that ran the check, and is kept: `result.json`, `requests.jsonl` (every request to the scratch daemon with its status and answer), `daemon.log`, the final report, `git-log.txt` of `origin`, and the scratch daemon's `transcripts/`.

A reviewer checking a change to Baymax (M9.3·2) runs the check the same way: `npm run build && npm run live-check`, or `POST /api/live-check` on a daemon built from the change, then reads `result.json` and the steps. `test/live-check.test.ts` runs the check against the built daemon in `npm run ci`, which builds before it tests.

---

## Available Scripts

| Command | Purpose |
|---|---|
| `npm start` | **Starts the Baymax daemon** and serves the Web Cockpit at `http://127.0.0.1:4000`. |
| `npm run build` | Compiles the Vite React UI bundle into `ui/dist/` and runs `tsc` to compile backend code to `dist/`. |
| `npm run build:ui` | Compiles the Vite React SPA application bundle only. |
| `npm run ci` | **Full local CI pipeline** — runs typecheck, lint, format check, build, and then the full test suite. Build runs first because a UI route test serves the built `ui/dist` bundle. |
| `npm run typecheck` | Validates TypeScript compilation without emitting output (`tsc --noEmit`). |
| `npm run lint` | Runs ESLint across `src/`, `test/` and `ui/src/`. |
| `npm run format` | Checks file formatting against Prettier rules. |
| `npm run format:fix` | Automatically formats TypeScript files in place using Prettier. |
| `npm test` | Runs the Vitest test suite. |
| `npm run live-check` | Runs Baymax's own live check against the built daemon (run `npm run build` first) in scratch folders with stand-in agents; prints each step and the evidence folder, exits 1 when a step failed. See **Live check of Baymax itself**. |
| `npm run smoke:harnesses` | **Opt-in, spends tokens.** With `BAYMAX_HARNESS_SMOKE=1`, runs each seeded pipeline stage's harness command once with a trivial prompt (without the outcome-report schema flag/instruction real Claude, Codex and Antigravity phases request; OpenCode/home-lab do not request structured outcomes), plus a `/baymax-probe` slash-command probe per CLI, in a temporary Git repository it creates and deletes. For Claude, Codex, Antigravity and OpenCode it also compares each installed phase skill with the skill the daemon's database stores (`aligned`, `differs`, `missing` or `refused`); without a database it compares with the seeded text and says so, and it never creates one. It looks for the database where the daemon does (`BAYMAX_DB_PATH`, or `$BAYMAX_HOME/baymax.db`) and opens it to read only; SQLite may still leave `baymax.db-shm` and an empty `baymax.db-wal` beside it when the daemon is not running. The skill files are looked for under your home directory, also when `BAYMAX_AGENTS_HOME` is set. For any other CLI it says `not supported`. Writes `docs/harness-compatibility.html` and `.json`. Without the flag it refuses and exits 2. `BAYMAX_SMOKE_PROBE_MODEL_<CLI>` (for example `BAYMAX_SMOKE_PROBE_MODEL_CODEX=gpt-5.5`) sets the probe's model when a CLI's default model is unavailable. `npm run ci` never runs it. |

---

## Runtime Conventions & Architecture

- **Daemon Server**: Fastify service binding locally to `http://127.0.0.1:4000`.
- **WebSocket Gateway**: Live telemetry and child process output streaming at `ws://127.0.0.1:4000/ws/terminal`.
- **Configuration & Storage**: Embedded SQLite database located at `~/.baymax/baymax.db` with automated migrations and WAL mode enabled.
- **Source Layout**:
  - `src/server/` — Core Fastify daemon, REST endpoints, UI static server, and WebSocket terminal multiplexer.
  - `src/supervisor/` — Subprocess manager, lifecycle traps, and CLI harness adapters (`claude`, `codex`, `opencode`, `agy`).
  - `src/orchestrator/` — Drain state engine, confidence evaluator, halt supervisor, and git commit executor.
  - `src/catalog/` — Window Tide document parser, milestone scanner, and disk badge mutator.
  - `src/cost/` — Token usage parser, rate card calculator, subscription amortizer, and cost ledger.
  - `src/db/` — SQLite storage manager, migrations runner, and repository queries.
  - `src/types/` — Core domain types, harness types, task statuses, and configuration interfaces.
  - `ui/` — Single-page dashboard application built with React 19, Xterm.js, and Vite.

---

## Task Execution Loop

Baymax uses the **Window Tide Serial Drain Loop** for unattended task execution, one task in flight per repository; projects on different repositories can each run their own loop at once, within the limit on running projects:

```
[Open] ──> /refine-report ──> [Ready] ──> /implement-report ──> [In Review]
                                                                     │
  ┌──────────────────────────────────────────────────────────────────┘
  ▼
/review-report (fresh-context subagent)
  ├─ Confidence < 90  ──> [In progress] ──> /address-report-review ──> (re-review)
  └─ Confidence >= 90 ──> [QA] ──> /commit-push-task ──> [Done] (committed & pushed)
```

### Registered home-lab servers

The Harness & Inference Registry can register a server by stable ID, display name
and HTTP(S) endpoint, or edit its name and endpoint. Baymax seeds `llm-server` and
`tesla-server` once; their model names are discovered from `/v1/models`, with no
family aliases. The corresponding APIs are `GET/POST /api/homelab/servers`,
`PUT /api/homelab/servers/:id`, and `POST /api/homelab/refresh`.

Each server has a number of phases it runs at once, `maxConcurrentPhases` (1 to 16, 1 by
default). It is shared by every queue run in the daemon, so two projects draining at once never
put more phases on a server than it is set to take. A home-lab phase that finds no free slot
waits for one, in the order the phases asked; while it waits, its project's
`GET /api/projects/:id/run` has `waitingFor` (for example
`Waiting for a free slot on home-lab server "llm-server" (1 of 1 in use)`). The wait does not
count toward the phase's time limit and starts no execution record; an abort or a daemon stop
ends it, and the phase never starts. `POST` and `PUT /api/homelab/servers` take
`maxConcurrentPhases` as an optional whole number; left out of a `PUT`, the stored value stays.

A successful list (including an empty list) updates that server independently.
An offline or malformed result retains its last successful advertised list and
shows the failed observation and last successful time. Advertised availability
and loaded state are separate: loaded state is unknown. Duplicate model IDs on
different servers have separate catalog identities and verification histories.
Changing an endpoint invalidates the old route's compatibility verification.

In a pipeline, choose home lab, then a server, then its exact advertised model.
The saved stage keeps the raw API model ID and explicit server ID/endpoint in its
parameters. **Verify local tools** runs a disposable write/read operation through
OpenCode; a text-only OK response is insufficient. Unverified advertisements are
labelled separately from tested routes. OpenCode skill alignment is still required.
A failed current model remains selectable for an explicit verification retry; a
pipeline save rejects it until its test succeeds. Saved endpoint aliases resolve
in the order `endpoint`, `endpointUrl`, `baseUrl` across task preflight, phase
execution and cockpit verification. Equivalent accepted URLs compare by their
normalized API root without rewriting saved snapshots.
Every phase probes its saved endpoint for the exact model before starting the CLI,
within its time limit and cancellation lifecycle. A missing model or unreachable
endpoint produces an actionable failure; refresh and edit the affected selection.
The catalog's `affectedPipelines` lists disappeared models, failed discovery and
endpoint changes for shared update checks. Registry refreshes never substitute
models or rewrite saved selections or active task snapshots.

Legacy explicit endpoint stages remain saved. Model names alone no longer choose
a server, and no default model is inferred; edit legacy stages to select a current
registered server/model. The initial legacy server IDs still resolve their initial
URLs when an old stage omitted its endpoint. No model loading or pooled routing is
performed. A disposable live refinement check on 2026-10-10 exercised native skill,
read and edit tools on both Gemma at `llm-server` and Qwen at `tesla-server` using
their exact advertised IDs. Verification applies only to the server/model tested.
