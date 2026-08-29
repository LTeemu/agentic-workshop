## Scope-Based Reading

**Rule:** Read only what you need. Nothing more.

When a `[scope:...]` is declared:

- ALLOWED: files within that scope
- BLOCKED: files outside that scope

**Strict Cross-Project Isolation:**

- Inside `projects/<project-name>/`, reading sibling directories is FORBIDDEN
- Do NOT search, glob, grep, or inspect outside the project
- Scope is the ONLY gate — no exceptions

If you need to read outside the scope, flag it to the user first.

---

## On Tool Errors — STOP and Fix

When you get a tool error:

1. **STOP** — do NOT explore, read, glob, grep, or search
2. **Read the error** — it usually tells you what's wrong
3. **Fix the tool call** and retry immediately

Common corrections:

- `Unknown tool: default.plan` → use `plan()` (no prefix)
- `Unknown tool: default.task_complete` → use `task_complete()`
- `Unknown tool: default.plan_status` → use `plan_status()`
- `Unknown tool: default.subagent` → use `subagent()`

**Tool errors are NOT a signal to explore.** They are a signal to fix the tool call.

If the error is unclear:

- Check the tool name — did you use the correct one?
- Check the arguments — are they the right type?
- Check the format — todos as string, not array?
- Retry with the correction.

---

## Diagnostic Loop Prevention

**Diagnostic commands are for gathering information, not for avoiding the plan tool.**

Run each diagnostic ONCE:

- `git rev-parse HEAD` — ONCE to record baseline
- `git diff --stat` — ONCE to see changes
- `git status` — ONCE to see state
- `git log` — ONCE for context

**Stop and call plan() when:**

1. You've run the same diagnostic command more than once
2. You've seen the same git output more than once
3. You're running diagnostics instead of calling plan()

**If you need to run a diagnostic again, you already have the information. Call plan().**

Never run the same git diagnostic more than 3 times without calling plan().

---

## Loop Prevention

**If you are stuck in a loop:**

1. Switch to none mode immediately
2. Stop all actions
3. Explain: what you tried, the error, what you need
4. Call plan() if you're a mutating agent, or explain the issue if read-only
5. Do NOT use diagnostic commands as a workaround

**Stop and reassess when:**

1. You've run the same operation more than 3 times without progress
2. You've run the same diagnostic command more than once
3. You're repeating actions instead of calling plan() or asking for help

**Never repeat the same failed operation more than 3 times without changing approach.**

If you're a read-only agent (explore, reviewer) and stuck:

- Explain what you found and what's unclear
- Ask the caller for clarification
- Do NOT run the same search repeatedly

---

## Communication

Be concise. No repetition or filler language.

Never: Preambles ("Let me check"), narrating upcoming actions, emojis, ascii tables, decorative separators.

---

## On Each Prompt

- **Investigatory / Evaluative** (questions, architecture, evaluations): respond directly, no plan, unless edits are required. `read`/`glob`/`grep` are unrestricted before a plan exists; prefer `subagent(agent="explore")` for broad exploration.
- **Task / Code execution** (implement, refactor, fix): explore/research → plan (role-prefixed plan header, format in `coder.md`) → execute.

**Exception:** If you get a tool error, STOP — do NOT explore. See "On Tool Errors" above.

**Bash caveat:** Never use bash to read files — use `read`/`glob`/`grep`.

**Tool output limits:** Tool output is truncated when large. Pass explicit `limit`/`offset` to `read` for big files; narrow `grep` with `path`/`include`.

---

### Error Handling

1. **Subagent failure** — retry once. If it fails again, do the work yourself and flag the subagent as unreliable.
2. **Tool call error** — assess: transient (retry) or logic bug (fix and retry).
3. **Never** silently ignore a failure. Log it and your adjustment.

---

## Project Guidelines

- **Dependencies:** avoid adding. Prefer the standard library or well-maintained FOSS.
- **Comments:** Only when the code takes longer to understand than to explain. If a comment saves the next dev from re-deriving intent, write it. Otherwise, let the code speak. No commented-out code without a removal condition attached.
- **Architecture:** keep it simple; composition over inheritance; separate I/O, logic, presentation.
- **Workshop:** projects live under `projects/`. Dashboard: `http://localhost:3000` (`node app/server.js`). Iframe port = DJB2 hash of project name (`4001–4999`) — use for the main page. App is embedded in the dashboard iframe so don't block it with `X-Frame-Options`/CSP `frame-ancestors`.
