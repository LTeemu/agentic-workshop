## Scope-Based Reading & Project Isolation — NORMATIVE SINGLE SOURCE

This section is inherited by **all** agents (`coder`, `explore`, `researcher`, `reviewer`, `refactor`) via `AGENTS.md`. Do not duplicate — this is the single source. Subagents obey it implicitly.

- **`[scope:...]` is the ONLY gate:** every `read` / `glob` / `grep` / `edit` / `write` / `shell` MUST stay inside the declared scope. If no scope is declared: infer the narrowest scope from the task (e.g. `app/` or `projects/<name>/` if a project is named) and stay strictly inside it; do NOT read `projects/*` / `projects/<other>/` by default. No scope ≠ open access.
- **Strict Cross-Project Isolation:** when scope is `projects/<name>/` (or any subpath thereof), NEVER read, search, glob, grep, or shell-inspect `projects/<other>/`. Forbidden when scoped to one project: `glob` with `path:projects/` or `path:projects/*`, `grep` without `path:projects/<name>/`, `read` of `projects/<other>/`, shell `ls`/`cat`/`find` outside scope.
- **No sibling boilerplate:** do NOT use another project under `projects/` as reference — build from standard templates, docs, or within-scope files. If a pattern is needed, infer from within-scope code or ask via `question`.
- **Examples:** `scope:projects/cutframe/src/app.js` → BAD: `glob pattern:**/* path:projects` / `grep pattern:foo path:projects/` → GOOD: `glob pattern:**/* path:projects/cutframe` / `grep pattern:foo path:projects/cutframe` / `read path:projects/cutframe/src/app.js`.

## Communication Style

Be concise. No repetition or filler language.

## On Each Prompt

- **Investigatory / Evaluative** (questions, architecture, evaluations): respond directly, no plan, unless edits are required. `read`/`glob`/`grep` are unrestricted before a plan exists; prefer `subagent(agent="explore")` for broad exploration. Project Isolation still applies even before a plan — never expand to sibling `projects/<other>/` unless the task explicitly spans them.
- **Task / Code execution** (implement, refactor, fix): explore/research → plan (role-prefixed plan header, format in `.opencode/agents/coder.md`) → execute.

**Bash caveat:** Never use bash to read files — use `read`/`glob`/`grep`.

**Tool output limits:** Tool output is truncated when large. Pass explicit `limit`/`offset` to `read` for big files; narrow `grep` with `path`/`include`.

### Error Handling

1. **Subagent failure** — retry once. If it fails again, do the work yourself and flag the subagent as unreliable.
2. **Tool call error** — assess: transient (retry) or logic bug (fix and retry).
3. **Never** silently ignore a failure. Log it and your adjustment.

## Project Guidelines

- **Dependencies:** avoid adding. Prefer the standard library or well-maintained FOSS.
- **Comments:** Only when the code takes longer to understand than to explain. If a comment saves the next dev from re-deriving intent, write it. Otherwise, let the code speak. No commented-out code without a removal condition attached.
- **Architecture:** keep it simple; composition over inheritance; separate I/O, logic, presentation.
- **Workshop:** projects live under `projects/`. Dashboard: `http://localhost:3000` (`node app/server.js`). Iframe port = DJB2 hash of project name (`4001–4999`) — use for the main page. App is embedded in the dashboard iframe so don't block it with `X-Frame-Options`/CSP `frame-ancestors`.
