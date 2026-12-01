# agentic-workshop

A local development sandbox for building and running small agentic coding projects with a shared AI agent configuration.

> Mostly AI-generated, reviewed code.

## Features

- **Shared AI Agent Workspace**: Pre-configured OpenCode V2 setup with custom agents (`coder`, `explore`, `researcher`, `reviewer`, and `refactor`), reusable skills, workspace commands, a post-code verification pipeline, and the `plan-enforcer` plugin.
- **Interactive Dashboard**: Live project management interface for starting, previewing, testing, and inspecting sandbox projects.
- **Real-Time Agent Workflow**: The same agentic workflow applies to every project without requiring separate per-project agent configuration.
- **Embedded Terminal**: In-browser shell with PowerShell support on Windows, `$SHELL` support on Unix, terminal output replay, and `opencode2` integration.
- **Cross-Project Test Runner**: One-click project and global test execution with aggregated results.
- **Project Management**: Automatic project detection, dependency installation, project builds, and backups when projects are deleted.

## Interactive Dashboard

A live control panel for spinning up, previewing, and testing any project in the sandbox.

**Sidebar** — Lists all projects with type badges (`npm`, `static`, `Python`, etc.), running indicators, and active-project state. Click a project to start and preview it; click it again to stop it. The sidebar can be collapsed into compact mode, and its state is persisted. The per-project details panel shows the description, npm scripts with copy controls, dependencies, and development dependencies.

**Live preview** — Displays the running project in a sandboxed iframe. The preview automatically reloads when files change and shows startup progress and error states in a central overlay. A device-emulation toolbar offers preset phone/tablet sizes and a custom resizable mode; the chosen mode persists across sessions. An **Open in Tab** action is available for external browsing.

**Log panel** — Collapsible/resizable panel with real-time SSE streaming. Output is color-coded by type (`stdout`/`stderr`/`system`), with text filtering, auto-scroll toggle, clearing, and persisted height.

**Terminal** — Real shell via `node-pty` + `xterm.js` (PowerShell on Windows, `$SHELL` on Unix). Output streams over SSE, input/resize via JSON, shortcut launches `opencode2` TUI, rate-limited respawn, and replay buffer survives refresh. Requires `npm install` (`node-pty` pre-approved via `allowScripts`).

**Testing** — **Run Tests** per project and **Test All** across sandbox. Each project declares its test command in `package.json` under `scripts.test` (any language). Dashboard executes it directly, bypassing npm lifecycle overhead. Modal shows pass/fail per project with expandable output and summary.

**Project management** — Automatically detects common run configurations, including `package.json` scripts, `server.js`, and `index.html`. It can install missing dependencies, build projects on demand, and create or delete projects through the API. Deleted projects are automatically backed up under `_backups/`.

## Requirements

- **Node.js**: >= 18
- **OpenCode CLI**: `opencode2` (OpenCode V2 beta)

Targets OpenCode V2 (`opencode2`, not V1 `opencode`): `npm i -g @opencode-ai/cli@next` — see [docs](https://opencode.ai/v2/docs).

## Quick Start

Install:

```bash
npm install          # includes node-pty + @opencode-ai/plugin via postinstall (allowScripts pre-approved)
```

Configure models:

Currently uses OpenCode free models, which can be discontinued. If one is unavailable, pick a replacement from https://opencode.ai/inference/v1/models or another connected provider, and update `model` in `opencode.json` (root default — variants aren't retained there) and the `model:` line in each `.opencode/agents/*.md` (add a variant only if the model supports one).

Start:

```bash
node app/server.js   # http://localhost:3000
```

Verify:

```bash
opencode2 --version
opencode2 api get /api/health
opencode2 api get "/api/plugin?location[directory]=<absolute-path>" # location[directory] required — else checks global context
```

> **Note:** `default_agent` may not take effect — if wrong agent selected, `/agents` → **coder**.

## Project Structure

| Path                                | Purpose                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `app/server.js`                     | HTTP server + bootstrap (~75 LOC), serves `public/` and delegates `/api/*` |
| `app/constants.js`                  | Shared constants (`ROOT`, `PORT`, `MIME`, `ARTIFACT_DIRS`)                 |
| `app/project-manager.js`            | Core state + lifecycle orchestration (`startProject`, `stopActive`)        |
| `app/api-handler.js`                | All API route handlers (dispatched per resource)                           |
| `app/execution/detect.js`           | `detectRun`, `describeProject`, `startStaticServer`                        |
| `app/execution/npm-runner.js`       | npm-specific: `ensureDependencies`, build output, `dev` fallback           |
| `app/services/platform.js`          | OS ops: `killPortOwner`, `killProcessTree`, `backupProject`                |
| `app/services/liveness.js`          | `httpGet`, `waitForLiveness`, `watchLateLiveness`                          |
| `app/services/watcher.js`           | File watchers (`watchProjectsDir`, `watchProject`, `isIgnoredPath`)        |
| `app/services/sse.js`               | SSE clients, `broadcastSSE`, `startSSE`                                    |
| `app/services/logger.js`            | `projectLogs`, `pushLog`, `MAX_LOG_LINES`                                  |
| `app/server-utils/project-utils.js` | Shared project discovery, dependency, build, and run-command utilities     |
| `app/test-runner.js`                | Shared test execution logic                                                |
| `app/terminal.js`                   | Terminal PTY sessions (`node-pty`)                                         |
| `app/server-utils/color-utils.js`   | Terminal color helpers                                                     |
| `app/public/`                       | Dashboard frontend single-page application                                 |
| `projects/`                         | Each subdirectory contains a sandbox project                               |
| `_backups/`                         | Automatic backups created when projects are deleted                        |
| `tests/`                            | Workshop test suites                                                       |
| `tests/agents/`                     | Agent configuration and plugin tests                                       |
| `tests/workshop/`                   | Dashboard application tests                                                |
| `tests/projects/`                   | Cross-project test-runner tests                                            |
| `.active-project`                   | State file tracking the currently active project                           |
| `.githooks/`                        | Git hooks for formatting and scoped test validation                        |
| `opencode.json`                     | OpenCode workspace configuration                                           |
| `AGENTS.md`                         | Shared instructions, scope rules, and task execution guidelines            |
| `.opencode/agents/`                 | Agent definitions                                                          |
| `.opencode/skills/`                 | Reusable domain-specific skills loaded on demand                           |
| `.opencode/plugins/`                | Workspace plugins, including `plan-enforcer.js`                            |

The `.opencode/agents/` directory contains:

- `coder.md`
- `explore.md`
- `researcher.md`
- `reviewer.md`
- `refactor.md`

If a disabled `general.md` file exists, it is not available for normal agent or subagent use.

## API Reference

The dashboard backend exposes a JSON API under `/api/`:

| Endpoint                      | Method | Description                                                                                    |
| ----------------------------- | ------ | ---------------------------------------------------------------------------------------------- |
| `/api/health`                 | GET    | Server health, uptime, memory usage, and sandbox statistics                                    |
| `/api/projects`               | GET    | List all projects                                                                              |
| `/api/projects`               | POST   | Create a new project; currently not used in the UI                                             |
| `/api/active`                 | GET    | Retrieve the currently active project name                                                     |
| `/api/projects/:name`         | GET    | Retrieve project running status; equivalent to `/status`                                       |
| `/api/projects/:name/status`  | GET    | Retrieve project running status                                                                |
| `/api/projects/:name`         | DELETE | Delete a project and back it up to `_backups/`; currently not used in the UI                   |
| `/api/projects/:name/details` | GET    | Retrieve project description, scripts, dependencies, and metadata                              |
| `/api/projects/:name/logs`    | GET    | Retrieve buffered project logs                                                                 |
| `/api/projects/:name/select`  | POST   | Select and start a project                                                                     |
| `/api/projects/:name/stop`    | POST   | Stop a running project                                                                         |
| `/api/projects/:name/test`    | POST   | Run the project’s configured test script                                                       |
| `/api/projects/:name/build`   | POST   | Build the project’s distribution assets                                                        |
| `/api/projects/test-all`      | POST   | Run tests across all projects that define a test script                                        |
| `/api/projects/stop-all`      | POST   | Stop all active projects                                                                       |
| `/api/events`                 | GET    | SSE stream for real-time dashboard events                                                      |
| `/api/terminal`               | POST   | Spawn a terminal session; accepts optional `cwd`, `cols`, and `rows`, and returns a session ID |
| `/api/terminal/:id`           | GET    | SSE stream for terminal output                                                                 |
| `/api/terminal/:id/stream`    | GET    | Alias for the terminal output stream                                                           |
| `/api/terminal/:id/input`     | POST   | Send terminal input using a JSON `data` field                                                  |
| `/api/terminal/:id/resize`    | POST   | Resize a terminal using `cols` and `rows`                                                      |
| `/api/terminal/:id/opencode`  | GET    | Check whether `opencode2` is active in the session                                             |
| `/api/terminal/:id/kill`      | POST   | Terminate a terminal session                                                                   |

The terminal endpoints require the `node-pty` dependency.

## Agent Workspace

Configures [OpenCode V2](https://opencode.ai) with specialized roles, skills, commands, and guardrails — same workflow for all projects, no per-project setup.

### Workspace Commands

Defined in `opencode.json`: `/review` (`@reviewer`), `/clean` (`@reviewer` → `@refactor`), `/research` (`@researcher`).

### Agent Roles

- `@coder` (`.opencode/agents/coder.md`): Primary coding agent. Plans and executes code changes and coordinates subagents using role-prefixed planning.
- `@explore` (`.opencode/agents/explore.md`): Read-only agent for fast file and codebase discovery.
- `@researcher` (`.opencode/agents/researcher.md`): Read-only agent for web searches and documentation research.
- `@reviewer` (`.opencode/agents/reviewer.md`): Read-only agent for reviewing changes against a baseline commit.
- `@refactor` (`.opencode/agents/refactor.md`): Editing agent for cleanup, deduplication, and structural refactoring.

If a disabled `general.md` file exists, it is not available for normal agent or subagent use.

### Agent Workflow

#### 1. Reconnaissance

Before planning, `@coder` may delegate read-only discovery:

- `subagent(agent="researcher")` — Provides access to read, web search, and web fetch tools.
- `subagent(agent="reviewer")` — Provides access to read, glob, grep, skill, and read-only Git commands.
- `subagent(agent="explore")` — Performs fast file discovery and is called directly rather than as a role-prefixed plan entry.

This optional reconnaissance stage helps the coder understand the relevant code before committing to a plan.

#### 2. Task Planning

The planning format is defined in `.opencode/agents/coder.md`. Explores codebase/web and formulates a plan containing scoped tasks, asks confirmation/changes with `question` tool.

The coder uses role-prefixed plan entries:

```text
Researcher: investigate the relevant API behavior [scope:app/]
Reviewer: inspect the affected implementation [scope:app/server.js]
Coder: implement the change [scope:app/server.js]
Refactor: remove duplication after review [scope:app/]
```

The `plan-enforcer` plugin enforces the subagent validation gate described in "Plan Guardrails" below; review of plain coding work remains instruction-level rather than mechanically enforced.

#### 3. Execution

- `Coder:` entries are handled directly by the primary agent.
- `Researcher:` entries are delegated to `@researcher`.
- `Reviewer:` entries are delegated to `@reviewer`.
- `Refactor:` entries are delegated to `@refactor`.

Subagents are read-only except `@refactor` (edits). `@reviewer` may run read-only git (`diff`/`show`/`rev-parse`/`log`/`status`) to scope reviews to a baseline.

### Plan Guardrails

`plan-enforcer` (`plugins/plan-enforcer.js`) enforces: `task()`/`subagent()` only accept registered, active subagent types.

### Verification Pipeline

Non-trivial changes: **Assess scope** (trivial: one-line/comment/rename/CSS-only may skip) → **Review** vs baseline `git rev-parse HEAD` → **Refactor** if flagged → **Test** relevant suites → **Fix** (up to 3×).

### How It Is Wired

`opencode.json`: `default_agent: coder`, `AGENTS.md` as shared instructions, agents/skills, `plan-enforcer`, commands `/research`/`/review`/`/clean`. Hierarchy: `system → AGENTS.md → per-agent file` (`coder.md` adds planning + pipeline). Verify: `opencode2 api get "/api/plugin?location[directory]=<absolute-path>"`.

## Testing

Workshop tests are grouped by scope:

- `test:agents` — Agent configuration and plugin tests.
- `test:projects` — Cross-project test-runner tests.
- `test:workshop` — Dashboard application tests.

Run the complete test suite:

```bash
npm test
```

Run an individual suite:

```bash
npm run test:agents
npm run test:projects
npm run test:workshop
```

Each sandbox project can define its own test command through `package.json`:

```json
{
  "scripts": {
    "test": "..."
  }
}
```

The dashboard reads the configured test script and executes it directly, avoiding unnecessary npm lifecycle overhead.

## Git Hooks

Pre-commit via `.githooks/`:

- Prettier on staged files
- Project tests on `projects/*` change
- Agent tests on `agents/`/`opencode.json`/test config change
- Workshop tests on `app/`/`tests/workshop/` change
- Scoped to affected files where possible
- Skips duplicate when broader suite already covered

## Configuration Files

| File                                 | Purpose                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`                          | Shared instructions, scope-based reading rules, task classification, error handling, and project guidelines |
| `.opencode/agents/coder.md`          | Primary coding behavior, role-prefixed planning, and post-code verification                                 |
| `.opencode/agents/explore.md`        | Read-only codebase exploration                                                                              |
| `.opencode/agents/researcher.md`     | Web and documentation research                                                                              |
| `.opencode/agents/reviewer.md`       | Read-only code review and Git-based change inspection                                                       |
| `.opencode/agents/refactor.md`       | Deduplication and structural cleanup                                                                        |
| `.opencode/plugins/plan-enforcer.js` | Validates subagent calls                                                                                    |
| `opencode.json`                      | Registers agents, skills, plugins, and workspace commands                                                   |

## Project Detection

Detects `package.json` scripts, `index.html` (static), `server.js`, build/test scripts, and missing deps. Starts via detected config, installs/builds as needed, exposes via logs/preview.

## Known Issues

- Embedded opencode terminal visual often breaks when refreshing page while agents work, requiring resize/re-render trigger and may lose pointer events requiring restart or may linger after /exit requiring clear.

## Future Ideas

- Restricted agent workflow that works consistently and doesn't cause them to get stuck.

## Preview

<img width="900" alt="Screenshot 2026-08-27 Workshop Preview" src="https://github.com/user-attachments/assets/aa74d480-fe4e-4028-89e0-ea78f10c14df" />
