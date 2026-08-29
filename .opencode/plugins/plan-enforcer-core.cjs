/**
 * PlanEnforcer – state machine (CJS)
 *
 * Pure logic, no opencode API dependency. The plugin wrapper (plan-enforcer.js)
 * wires this to the V2 tool hook.
 *
 * Process flow:
 * 1. plan() called with todos including (review) tasks
 * 2. All tasks executed (mutations allowed for same plan)
 * 3. After all tasks complete → review required
 * 4. reviewer subagent called → review cleared
 * 5. Fixes allowed after review
 *
 * Mechanically enforced (state machine – no bypass via execute/search):
 *   - INVALID_SUBAGENT_TYPE: subagent/task must use a valid agent name
 *   - MISSING_PLAN: before edit/write/shell/execute throws if plan() not called
 *   - MISSING_REVIEW: all mutations blocked if pending review exists
 */

const fs = require('fs');
const path = require('path');

/** Fallback subagent types when the wrapper cannot derive them from disk. */
const DEFAULT_SUBAGENT_TYPES = ['explore', 'researcher', 'reviewer', 'refactor'];

/** Tool names that delegate to a subagent (task is a V1 alias of subagent). */
const DELEGATION_TOOLS = new Set(['subagent', 'task']);

/** Tools that mutate files/state and require a preceding plan(). */
const MUTATING_TOOLS = new Set(['edit', 'write', 'shell', 'execute', 'bash']);

/** Tools that are read-only and never require a plan or trigger MISSING_PLAN / MISSING_REVIEW. */
const READ_ONLY_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'question',
  'plan_status',
  'skill',
  'webfetch',
  'websearch',
]);

/** Shell commands that are ALWAYS blocked without a plan - no exceptions */
const SHELL_BLOCKLIST = new Set([
  'echo',
  'cat',
  'head',
  'tail',
  'more',
  'less',
  'grep',
  'sed',
  'awk',
  'find',
  'xargs',
]);

/** Diagnostic commands that are allowed SPARINGLY (rate-limited) */
const DIAGNOSTIC_SHELL_ALLOWLIST = new Set([
  'ls',
  'dir',
  'pwd',
  'whoami',
  'hostname',
  'clear',
  'printf',
  'uname',
  'date',
]);

const DIAGNOSTIC_PROBE_LIMIT = 3;
const diagnosticProbeCounts = new Map(); // sessionID -> count
const completionAttempts = new Map(); // planID:task -> attempts
const reminderTimestamps = new Map(); // sessionID:type -> timestamp
const reminderAttempts = new Map(); // sessionID:type -> attempts
const MIN_REMINDER_INTERVAL = 5000; // 5 seconds minimum
const MAX_REMINDER_INTERVAL = 60000; // 1 minute maximum

function checkDiagnosticRateLimit(sessionID) {
  if (!sessionID) return false;
  const c = (diagnosticProbeCounts.get(sessionID) || 0) + 1;
  diagnosticProbeCounts.set(sessionID, c);
  return c > DIAGNOSTIC_PROBE_LIMIT;
}

function resetDiagnosticProbeCount(sessionID) {
  if (sessionID) diagnosticProbeCounts.delete(sessionID);
}

function isShellCommandAllowedWithoutPlan(cmd, sessionID) {
  if (typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  // Block any command with redirection, pipe, chaining, or subshells
  if (/[>|;&(){}]/.test(trimmed)) return false;

  const first = trimmed.split(/\s+/)[0].toLowerCase();
  const base = first.replace(/^.*[\\/]/, '');

  // Block these ALWAYS (they can't be diagnostic)
  if (SHELL_BLOCKLIST.has(base)) return false;

  // Allow diagnostic commands ONLY if under rate limit
  if (DIAGNOSTIC_SHELL_ALLOWLIST.has(base)) {
    return !checkDiagnosticRateLimit(sessionID);
  }

  // Everything else requires a plan
  return false;
}

function getAdaptiveThrottle(sessionID, type) {
  if (!sessionID || !type) return true;
  const key = `${sessionID}:${type}`;
  const last = reminderTimestamps.get(key) || 0;
  const attempts = reminderAttempts.get(key) || 0;
  const now = Date.now();

  // Exponential backoff: 5s, 10s, 20s, 40s, 60s (capped)
  const interval = Math.min(MAX_REMINDER_INTERVAL, MIN_REMINDER_INTERVAL * Math.pow(2, attempts));

  if (now - last < interval) {
    return false; // Throttled
  }

  // Update timestamps
  reminderTimestamps.set(key, now);
  reminderAttempts.set(key, attempts + 1);

  // Reset attempts after 2 minutes of no reminders
  setTimeout(() => {
    reminderAttempts.delete(key);
  }, 120000);

  return true; // Allowed
}

/** Plan tool – explicit, task-scoped, not blocked. */
const PLAN_TOOL = 'plan';

/** Task completion tool – marks individual tasks as done. */
const TASK_COMPLETE_TOOL = 'task_complete';

/**
 * Matches YAML frontmatter delimited by --- lines.
 */
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Read a boolean/scalar field from a file's YAML frontmatter. */
function getFrontmatterField(content, key) {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return undefined;
  const keyRe = new RegExp('^\\s*' + key + '\\s*:');
  const line = match[1].split(/\r?\n/).find((l) => keyRe.test(l));
  if (!line) return undefined;
  const value = line
    .slice(line.indexOf(':') + 1)
    .trim()
    .replace(/\s+#.*$/, '')
    .trim();
  if (value.toLowerCase() === 'true') return true;
  if (value.toLowerCase() === 'false') return false;
  return value;
}

/**
 * Valid subagent types = agent files with mode: subagent that are not disabled.
 */
function deriveValidSubagentTypes(agentFiles) {
  return agentFiles
    .filter((file) => getFrontmatterField(file.content, 'mode') === 'subagent')
    .filter((file) => getFrontmatterField(file.content, 'disabled') !== true)
    .map((file) => file.name);
}

/**
 * Read an agents directory and derive the enabled subagent types.
 */
function loadValidSubagentTypes(agentsDir) {
  try {
    const files = fs
      .readdirSync(agentsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => ({
        name: path.basename(f, '.md'),
        content: fs.readFileSync(path.join(agentsDir, f), 'utf8'),
      }));
    const types = deriveValidSubagentTypes(files);
    return types.length > 0 ? types : undefined;
  } catch {
    return undefined;
  }
}

function missingPlanError(taskKey, tool, planTodosMap, planSessionsSet) {
  let detail = '';
  try {
    if (taskKey && planTodosMap) {
      const todos = planTodosMap.get(taskKey);
      if (todos && todos.length > 0) {
        const preview = todos
          .slice(0, 3)
          .map((t) => `- ${t.text}`)
          .join('\n  ');
        detail = `\n\n📋 Actual plan "${taskKey}" todos:\n  ${preview}`;
        if (todos.length > 3) {
          detail += `\n  ... and ${todos.length - 3} more tasks`;
        }
      }
    }
  } catch (_) {
    /* ignore */
  }

  // Check if plan exists
  const exists = planSessionsSet?.has(taskKey);
  if (!exists) {
    const available =
      planSessionsSet && planSessionsSet.size > 0
        ? `\n\n📌 Available plan IDs: ${[...planSessionsSet].join(', ')}`
        : '\n\n📌 No plans exist yet. Create one with plan().';
    return `MISSING_PLAN: Plan "${taskKey}" not found for ${tool}.${available}${detail}

Call plan() with your actual tasks:
plan({todos: "- Coder: [scope:path] your_task_here (review)", planID: "${taskKey}"})

todos = SINGLE STRING (NOT an array)`;
  }

  return `MISSING_PLAN: No active plan "${taskKey}" for ${tool}.${detail}

Call plan() with your actual tasks:
plan({todos: "- Coder: [scope:path] your_task_here (review)", planID: "${taskKey}"})

todos = SINGLE STRING (NOT an array)`;
}

function missingPlanErrorNoKey(tool, planSessionsSet) {
  let available = '';
  try {
    if (planSessionsSet && planSessionsSet.size > 0) {
      available = `\n\n📌 Available plan IDs: ${[...planSessionsSet].join(', ')}`;
    } else {
      available = '\n\n📌 No plans exist yet. Create one with plan().';
    }
  } catch (_) {
    /* ignore */
  }

  return `MISSING_PLAN: No planID provided for ${tool}.${available}

Create a plan with your actual tasks:
plan({todos: "- Coder: [scope:path] your_task_here (review)", planID: "my-plan"})

todos = SINGLE STRING (NOT an array)
💡 Replace "your_task_here" with what YOU need to do.
🚫 Do NOT probe with shell — shell is blocked without a plan. Call plan() directly; do not spam retries.`;
}

function missingReviewMessage(pending, planTodosMap) {
  let detail = '';
  try {
    if (pending && planTodosMap) {
      const pendingIds = Array.isArray(pending) ? pending : pending.split(',').map((s) => s.trim());
      const firstId = pendingIds[0];
      const todos = planTodosMap.get(firstId);
      if (todos && todos.length > 0) {
        const incomplete = todos.filter((t) => !t.completed);
        if (incomplete.length > 0) {
          detail = `\n\n⏳ Incomplete tasks for "${firstId}":`;
          incomplete.slice(0, 3).forEach((t) => {
            detail += `\n  - ${t.text}`;
          });
          if (incomplete.length > 3) detail += `\n  ... and ${incomplete.length - 3} more`;
        } else {
          detail = `\n\n✅ All tasks for "${firstId}" are complete. Call reviewer.`;
        }
      }
      if (pendingIds.length > 1) {
        detail += `\n\n📌 Other pending reviews: ${pendingIds.slice(1).join(', ')}`;
      }
    }
  } catch (_) {
    /* ignore */
  }

  const idStr = Array.isArray(pending) ? pending[0] : String(pending).split(',')[0].trim();
  const allPending = Array.isArray(pending) ? pending.join(', ') : String(pending);
  const isGlobalBlock = allPending !== idStr;

  return `MISSING_REVIEW: Plan "${idStr}" needs review before further mutations.${detail}

Call reviewer:
subagent({agent: "reviewer", planID: "${idStr}"})
${isGlobalBlock ? `\n⚠️ Global block: pending review for "${allPending}" blocks ALL mutations including other plans. Complete review for "${idStr}" first (sequential workflow).` : '\nNo mutations allowed until review is complete.'}`;
}

function derivePlanKey(args, sessionID) {
  // Explicit planID only — sessionID fallback removed for strict planID tracking
  return args?.planID;
}

/**
 * Parse plan todos into structured tasks.
 * Returns array of { text, hasReview, completed }
 * Accepts string or array (array is joined with \n for tolerance).
 * Consistent: ANY task with (review) triggers review, regardless of role
 */
function parsePlanTodos(todosText) {
  if (Array.isArray(todosText)) todosText = todosText.join('\n');
  if (typeof todosText !== 'string') return [];
  return todosText
    .split('\n')
    .filter((line) => line.trim().startsWith('-'))
    .map((line) => {
      const text = line.trim().substring(1).trim();
      // Consistent: any task with (review) triggers review
      const hasReview = text.includes('(review)');
      return {
        text: text,
        hasReview: hasReview,
        completed: false,
      };
    });
}

/**
 * Validate plan structure
 * Handles both string and array inputs for tolerance.
 */
function validatePlan(todosText) {
  if (Array.isArray(todosText)) todosText = todosText.join('\n');
  if (!todosText || typeof todosText !== 'string') {
    throw new Error('INVALID_PLAN: todos must be a non-empty string');
  }

  const lines = todosText.split('\n').filter((l) => l.trim());
  if (lines.length === 0) {
    throw new Error('INVALID_PLAN: todos must contain at least one task');
  }

  // Accept valid roles — Coder/Reviewer/Refactor/Researcher with colon, or explore via subagent
  // Also tolerate bare 'explore' prefix for backwards compat (but prefer Researcher:)
  const hasValidTask = lines.some((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('-')) return false;
    const task = trimmed.substring(1).trim();
    const validRoles = ['Coder:', 'Reviewer:', 'Refactor:', 'Researcher:', 'explore'];
    return validRoles.some((role) => task.startsWith(role));
  });

  if (!hasValidTask) {
    throw new Error(
      'INVALID_PLAN: Each task must start with a valid role (Coder:/Reviewer:/Refactor:/Researcher:/explore). Example: "- Coder: [scope:path] task (review)"',
    );
  }

  return true;
}

/**
 * Build a PlanEnforcer state machine.
 */
function PlanEnforcer(options = {}) {
  const { validSubagentTypes = DEFAULT_SUBAGENT_TYPES } = options;

  // Plan tracking
  const planSessions = new Set();

  // Review tracking
  const reviewExpected = new Set();
  const pendingReview = new Set();
  const planTodos = new Map();
  const planTaskCounts = new Map();
  const planCompletedCounts = new Map();

  // Session tracking — per-enforcer (enforcer is per terminal window / session)
  // planID is explicit tracking key; session maps only for convenience, not fallback
  const sessionPlanMap = new Map();
  const lastCustomPlanBySession = new Map();
  const planRawTodos = new Map(); // planID -> raw todos string for idempotency
  const planCreationCounts = new Map(); // planID -> count of parsePlan calls
  const planCreationTimestamps = new Map(); // planID -> last creation time

  function isCustomPlanID(id) {
    return (
      typeof id === 'string' &&
      id.length > 0 &&
      !id.startsWith('ses_') &&
      !id.startsWith('msg_') &&
      id !== 'global'
    );
  }

  // Loop guard for plan() spam — track recent plan calls per session to detect useless retry loops
  const recentPlanCalls = new Map(); // key: planID -> {todos, count, ts}

  function markPlan(planID) {
    if (planID) planSessions.add(planID);
  }

  function clearPlan(planID) {
    if (planID) {
      planSessions.delete(planID);
      reviewExpected.delete(planID);
      pendingReview.delete(planID);
      planTodos.delete(planID);
      planTaskCounts.delete(planID);
      planCompletedCounts.delete(planID);
      planRawTodos.delete(planID);
      planCreationCounts.delete(planID);
      planCreationTimestamps.delete(planID);
    }
  }

  function hasPlan(planID) {
    return !!planID && planSessions.has(planID);
  }

  function setSessionPlan(sessionID, planID) {
    if (sessionID && planID) {
      sessionPlanMap.set(sessionID, planID);
      if (isCustomPlanID(planID)) {
        lastCustomPlanBySession.set(sessionID, planID);
      }
    }
  }

  function getSessionPlan(sessionID) {
    return sessionPlanMap.get(sessionID);
  }

  function parsePlan(planID, todosText) {
    if (Array.isArray(todosText)) todosText = todosText.join('\n');
    if (!planID || typeof todosText !== 'string') return [];

    // Validate before parsing
    try {
      validatePlan(todosText);
    } catch (err) {
      console.error(`[PlanEnforcer] Invalid plan for ${planID}:`, err.message);
      throw err;
    }

    const normalized = todosText.trim();
    // Idempotency guard — prevent loop where agent spams identical plan() and resets progress
    const existingRaw = planRawTodos.get(planID);
    if (existingRaw && existingRaw.trim() === normalized) {
      const existingTasks = planTodos.get(planID);
      if (existingTasks && existingTasks.length > 0) {
        // Same todos, same planID — don't reset completion state, return existing
        console.log(`[PlanEnforcer] Duplicate plan "${planID}" ignored (idempotent)`);
        return existingTasks;
      }
    }

    // Loop detection — if same planID is recreated >5 times rapidly, throttle
    const now = Date.now();
    const lastTs = planCreationTimestamps.get(planID) || 0;
    const count = (planCreationCounts.get(planID) || 0) + 1;
    planCreationCounts.set(planID, count);
    planCreationTimestamps.set(planID, now);
    if (count > 5 && now - lastTs < 10000) {
      console.warn(
        `[PlanEnforcer] Plan "${planID}" recreated ${count} times rapidly — loop suspected`,
      );
    }

    const tasks = parsePlanTodos(todosText);
    if (tasks.length === 0) {
      throw new Error('INVALID_PLAN: No valid tasks found after parsing');
    }

    // Preserve completion state if re-planning with different todos but same planID?
    // For now, reset but store raw for idempotency check next time
    pendingReview.delete(planID);
    reviewExpected.delete(planID);
    planTodos.set(planID, tasks);
    planRawTodos.set(planID, normalized);
    planTaskCounts.set(planID, tasks.length);
    planCompletedCounts.set(planID, 0);

    if (tasks.some((t) => t.hasReview)) {
      reviewExpected.add(planID);
    }

    return tasks;
  }

  function completeTask(planID, taskText) {
    if (!planID || !taskText) return false;

    const tasks = planTodos.get(planID);
    if (!tasks) return false;

    // Track completion attempts to detect loops
    const attemptKey = `${planID}:${taskText}`;
    const attempts = (completionAttempts.get(attemptKey) || 0) + 1;
    completionAttempts.set(attemptKey, attempts);

    if (attempts > 3) {
      console.warn(`[plan-enforcer] Too many completion attempts for ${attemptKey}`);
      // Return true to break the loop, but log it
      completionAttempts.delete(attemptKey);
      return true;
    }

    // Check if all tasks are already complete — loop prevention: return false with status
    const currentCompleted = tasks.filter((t) => t.completed).length;
    const total = tasks.length;
    if (currentCompleted === total) {
      completionAttempts.delete(attemptKey);
      return false;
    }

    // Find matching task — error-proof: exact match preferred, substring only if unambiguous and length >= 8
    // Loop prevention: short substrings (<8) never match via substring to avoid false positives causing stuck loops
    const norm = (s) => s.trim();
    const tNorm = norm(taskText);
    let taskIndex = tasks.findIndex((t) => !t.completed && norm(t.text) === tNorm);
    let ambiguous = false;
    if (taskIndex === -1 && tNorm.length >= 8) {
      const candidates = tasks
        .map((t, i) => ({ t, i }))
        .filter(
          ({ t }) => !t.completed && (norm(t.text).includes(tNorm) || tNorm.includes(norm(t.text))),
        );
      if (candidates.length === 1) taskIndex = candidates[0].i;
      else if (candidates.length > 1) {
        // Ambiguous — require exact to prevent wrong task completion loop
        const exactCandidates = candidates.filter(({ t }) => norm(t.text) === tNorm);
        if (exactCandidates.length === 1) taskIndex = exactCandidates[0].i;
        else {
          ambiguous = true;
          completionAttempts.delete(attemptKey);
          return false;
        }
      }
    }

    if (taskIndex === -1) {
      const anyExact = tasks.findIndex((t) => norm(t.text) === tNorm);
      if (anyExact !== -1 && tasks[anyExact].completed) {
        completionAttempts.delete(attemptKey);
        return false;
      }
      // Also check ambiguous substring for already-completed case — still reject
      completionAttempts.delete(attemptKey);
      return false;
    }

    tasks[taskIndex].completed = true;
    const completed = (planCompletedCounts.get(planID) || 0) + 1;
    planCompletedCounts.set(planID, completed);

    const allComplete = completed >= total;

    if (allComplete && reviewExpected.has(planID)) {
      pendingReview.add(planID);
      console.log(`[PlanEnforcer] Review triggered for plan ${planID}`);
    }

    // Reset attempts on success
    completionAttempts.delete(attemptKey);
    return true;
  }

  function completeAllTasks(planID) {
    if (!planID) return false;

    const tasks = planTodos.get(planID);
    if (!tasks) return false;

    tasks.forEach((t) => (t.completed = true));
    planCompletedCounts.set(planID, tasks.length);

    if (reviewExpected.has(planID)) {
      pendingReview.add(planID);
      console.log(`[PlanEnforcer] Review triggered for plan ${planID} (completeAllTasks)`);
      return true;
    }

    return false;
  }

  function isReviewExpected(planID) {
    return planID && reviewExpected.has(planID);
  }

  function isPendingReview(planID) {
    return planID && pendingReview.has(planID);
  }

  function hasPendingReview() {
    return pendingReview.size > 0;
  }

  function getPendingReview() {
    return [...pendingReview];
  }

  function clearReview(planID) {
    if (!planID) return false;

    if (!pendingReview.has(planID)) {
      console.warn(
        `[PlanEnforcer] Attempted to clear review for plan ${planID} but it wasn't pending`,
      );
      return false;
    }

    // Verify all tasks are complete before clearing review
    const tasks = planTodos.get(planID);
    if (tasks) {
      const completed = tasks.filter((t) => t.completed).length;
      const total = tasks.length;
      if (completed < total) {
        console.warn(
          `[PlanEnforcer] Attempted to clear review for plan ${planID} but tasks are incomplete (${completed}/${total})`,
        );
        return false;
      }
    }

    pendingReview.delete(planID);
    console.log(`[PlanEnforcer] Review cleared for plan ${planID}`);
    return true;
  }

  function getTaskStatus(planID) {
    if (!planID) return null;
    const tasks = planTodos.get(planID);
    if (!tasks) return null;
    const total = tasks.length;
    const completed = tasks.filter((t) => t.completed).length;
    return { total, completed, pending: total - completed };
  }

  function resolvePlanID(sessionID, args, context) {
    // 1. Explicit planID takes priority
    if (args?.planID && typeof args.planID === 'string') {
      if (planSessions.has(args.planID)) return args.planID;
      // If planID doesn't exist, check if it was auto-generated
      if (args.planID.startsWith('plan_')) {
        // This plan exists but was cleared - recreate it
        console.log(`[plan-enforcer] Recreating auto-plan: ${args.planID}`);
        planSessions.add(args.planID);
        return args.planID;
      }
      // Explicit planID that doesn't exist — do NOT fall back to session plan.
      // Return null so callers can throw MISSING_PLAN.
      return null;
    }

    // 2. Session-specific plan (from sessionPlanMap)
    if (sessionID) {
      const sessionPlan = sessionPlanMap.get(sessionID);
      if (sessionPlan && planSessions.has(sessionPlan)) {
        return sessionPlan;
      }
    }

    // 3. Single plan in session - use it
    if (planSessions.size === 1) {
      return [...planSessions][0];
    }

    // 4. Multiple plans - use the most recent
    if (planSessions.size > 1) {
      // Prefer last custom plan
      if (sessionID) {
        const lastCustom = lastCustomPlanBySession.get(sessionID);
        if (lastCustom && planSessions.has(lastCustom)) {
          return lastCustom;
        }
      }
      // Otherwise most recently created
      const allPlans = [...planSessions];
      return allPlans[allPlans.length - 1];
    }

    // 5. No plan exists - return null (will trigger MISSING_PLAN)
    return null;
  }

  function hasPendingReviewForPlan(planID) {
    if (!planID) return false;
    if (!pendingReview.has(planID)) return false;

    // Double-check: are all tasks actually complete?
    const tasks = planTodos.get(planID);
    if (!tasks) return false;
    const completed = tasks.filter((t) => t.completed).length;
    const total = tasks.length;

    if (completed === total) {
      // All tasks complete — review is legitimately pending. Do NOT auto-clear.
      // Mutations on this plan must be blocked (MISSING_REVIEW) until the
      // reviewer subagent is actually called. Auto-clearing here caused
      // missing-review to never fire and broke the review gate.
      return true;
    }

    // Tasks incomplete - review legitimately pending
    return true;
  }

  function handleDelegationTool(type) {
    if (!validSubagentTypes.includes(type)) {
      throw new Error(
        'INVALID_SUBAGENT_TYPE: "' + type + '". Valid: ' + validSubagentTypes.join(', '),
      );
    }
    return { delegatedType: type };
  }

  function onToolExecuteBefore(input = {}, output = {}) {
    const baseTool = (input.tool || '').replace(/^default[\._]/, '');
    const sessionID = input.sessionID;

    // --- READ-ONLY tools — always allowed, never trigger MISSING_PLAN / MISSING_REVIEW ---
    if (READ_ONLY_TOOLS.has(baseTool) || READ_ONLY_TOOLS.has(input.tool)) {
      return undefined;
    }

    // --- QUESTION tool ---
    if (baseTool === 'question' || input.tool === 'question') {
      const planID = output.args?.planID ?? sessionID;
      if (planID) {
        markPlan(planID);
        if (sessionID) setSessionPlan(sessionID, planID);
      }
      return undefined;
    }

    // --- PLAN tool ---
    if (baseTool === PLAN_TOOL) {
      let planID = derivePlanKey(output.args, sessionID);
      if (!planID) {
        // Auto-generate a meaningful planID
        const timestamp = Date.now();
        const random = Math.random().toString(36).slice(2, 6);
        planID = `plan_${timestamp}_${random}`;
        console.log(`[plan-enforcer] Auto-generated planID: ${planID}`);

        // Update the args so the tool sees it
        if (output.args) {
          output.args.planID = planID;
        }
      }
      markPlan(planID);
      if (sessionID) setSessionPlan(sessionID, planID);

      let todos = output.args?.todos;
      if (Array.isArray(todos)) todos = todos.join('\n');
      if (typeof todos === 'string') {
        parsePlan(planID, todos);
      }

      // Reset diagnostic probe counter on successful plan — progress made
      if (sessionID) resetDiagnosticProbeCount(sessionID);
      resetDiagnosticProbeCount(planID);

      return { planned: true, taskKey: planID };
    }

    // --- TASK_COMPLETE tool ---
    if (baseTool === TASK_COMPLETE_TOOL) {
      // Strict: explicit planID only, single-plan convenience
      let planID = derivePlanKey(output.args, sessionID);
      if (!planID && planSessions.size === 1) planID = [...planSessions][0];
      const taskText = output.args?.task;

      if (planID && taskText) {
        const result = completeTask(planID, taskText);
        const status = getTaskStatus(planID);
        return {
          completed: result,
          taskKey: planID,
          status: status,
          reviewRequired:
            result && status?.completed === status?.total && reviewExpected.has(planID),
        };
      }
      return { completed: false };
    }

    // --- DELEGATION tools ---
    if (DELEGATION_TOOLS.has(input.tool) || DELEGATION_TOOLS.has(baseTool)) {
      const args = output.args ?? input.args ?? {};
      const type = args.subagent_type ?? args.agent;
      if (!type) return undefined;

      const result = handleDelegationTool(type);

      // Handle reviewer clearing
      if (type === 'reviewer') {
        // Strict: explicit planID only, single-plan convenience
        let reviewID = derivePlanKey(args, sessionID) ?? derivePlanKey(output.args, sessionID);
        if (!reviewID && planSessions.size === 1) reviewID = [...planSessions][0];

        if (reviewID) {
          // Verify this plan is actually pending review
          if (pendingReview.has(reviewID)) {
            const tasks = planTodos.get(reviewID);
            if (tasks) {
              const completed = tasks.filter((t) => t.completed).length;
              const total = tasks.length;
              if (completed === total) {
                // Clear the review
                pendingReview.delete(reviewID);
                console.log(`[PlanEnforcer] Review completed for plan ${reviewID}`);
              } else {
                console.warn(
                  `[PlanEnforcer] Reviewer called for ${reviewID} but tasks are incomplete (${completed}/${total})`,
                );
              }
            }
          } else {
            console.warn(`[PlanEnforcer] Reviewer called for ${reviewID} but review not pending`);
          }
        }
      }

      return result;
    }

    // --- MUTATING tools ---
    if (MUTATING_TOOLS.has(input.tool) || MUTATING_TOOLS.has(baseTool)) {
      const cmd = (output.args?.command ?? output.args?.cmd ?? '') + '';

      // UNIFIED SHELL CHECK - blocks EVERYTHING without plan
      if (baseTool === 'shell' || baseTool === 'bash') {
        // Diagnostic commands (ls/dir/pwd) are allowed without a plan
        // (rate-limited). They bypass both MISSING_PLAN and MISSING_REVIEW
        // so the agent can probe during blocked states.
        if (isShellCommandAllowedWithoutPlan(cmd, sessionID)) {
          return undefined;
        }

        // Non-diagnostic shell — needs a valid plan
        let planID = resolvePlanID(sessionID, output.args);

        // Check pending review first (scoped to planID if known, else global)
        if (planID && hasPendingReviewForPlan(planID)) {
          throw new Error(missingReviewMessage(planID, planTodos));
        }
        if (!planID && pendingReview.size > 0) {
          const pending = [...pendingReview].join(', ');
          throw new Error(missingReviewMessage(pending, planTodos));
        }

        // No plan — MISSING_PLAN
        if (!planID) {
          throw new Error(missingPlanErrorNoKey(input.tool, planSessions));
        }

        // Recreate auto-plan if it was cleared (back-compat)
        if (!planSessions.has(planID) && planID.startsWith('plan_')) {
          console.log(`[plan-enforcer] Auto-recreating plan ${planID} for shell command`);
          planSessions.add(planID);
          const rawTodos = planRawTodos.get(planID);
          if (rawTodos) {
            parsePlan(planID, rawTodos);
          }
        }

        return undefined;
      }

      if (baseTool === 'execute') {
        // Reuse shell plan checks for execute: a valid plan is required
        // unless the call is internally whitelisted (test runners, plan
        // tools, reviewer calls, etc.) — those short-circuit below.
        const code = (output.args?.code ?? '') + '';

        // Check for test/git exemptions
        if (
          /^\s*(?:npm\s+(?:run\s+)?)?test:agents\b/.test(cmd) ||
          /^\s*node\b[^&;|]*\btest:agents\b/.test(cmd) ||
          /^\s*node\s+--test\b/.test(cmd) ||
          /\btests\/agents\b/.test(cmd)
        )
          return undefined;

        if (/^\s*git\s+(diff|show|rev-parse|log|status)\b/.test(cmd)) return undefined;
        if (/\btest:agents\b/.test(code) && !/[;&|]/.test(code)) return undefined;

        // Allow plan calls inside execute
        if (baseTool === 'execute' && /\btools\.(?:default[\._])?plan\s*\(/.test(code))
          return undefined;

        // Allow reviewer calls inside execute
        if (
          baseTool === 'execute' &&
          /\btools\.subagent\b/.test(code) &&
          /["']reviewer["']/.test(code)
        ) {
          const m = code.match(/planID\s*:\s*["']([^"']+)["']/);
          let reviewID = m ? m[1] : derivePlanKey(output.args, sessionID);
          if (!reviewID && planSessions.size === 1) reviewID = [...planSessions][0];
          if (reviewID) {
            if (pendingReview.has(reviewID)) {
              const tasks = planTodos.get(reviewID);
              if (tasks && tasks.filter((t) => t.completed).length === tasks.length) {
                pendingReview.delete(reviewID);
                console.log(`[PlanEnforcer] Review cleared for ${reviewID} via execute`);
              }
            }
          }
          return undefined;
        }

        if (baseTool === 'execute' && /\btools\.plan_status\b/.test(code)) return undefined;
        if (baseTool === 'execute' && /\btools\.task_complete\b/.test(code)) return undefined;

        // Execute sandbox limits
        if (baseTool === 'execute' && /\brequire\s*\(/.test(code)) {
          throw new Error(
            'EXECUTE_NO_REQUIRE: execute is a JS sandbox with no require/import/fs. Use write/edit for files, shell for node commands, read/glob/grep for inspection. Found require() in: ' +
              code.slice(0, 120),
          );
        }
        if (baseTool === 'execute' && /^\s*import\s+/.test(code)) {
          throw new Error(
            'EXECUTE_NO_IMPORT: execute sandbox has no import. Use write/edit/shell instead.',
          );
        }

        // Plan check (for non-whitelisted execute)
        let planID = resolvePlanID(sessionID, output.args);
        if (planID && hasPendingReviewForPlan(planID)) {
          throw new Error(missingReviewMessage(planID, planTodos));
        }
        if (!planID && pendingReview.size > 0) {
          const pending = [...pendingReview].join(', ');
          throw new Error(missingReviewMessage(pending, planTodos));
        }
        if (!planID) {
          throw new Error(missingPlanErrorNoKey(input.tool, planSessions));
        }
        return undefined;
      }

      // Allow editing plan-enforcer itself
      const args = output.args ?? input.args ?? {};
      const filePath = args.path ?? args.filePath ?? '';
      if (typeof filePath === 'string' && filePath.includes('plan-enforcer')) {
        return undefined;
      }

      // Get the plan ID using the improved resolver
      let planID = resolvePlanID(sessionID, output.args);

      // CRITICAL: Check for pending review using improved function
      if (planID && hasPendingReviewForPlan(planID)) {
        throw new Error(missingReviewMessage(planID, planTodos));
      }
      if (!planID && pendingReview.size > 0) {
        const pending = [...pendingReview].join(', ');
        throw new Error(missingReviewMessage(pending, planTodos));
      }

      // Check if plan exists — explicit planID required
      if (!planID) {
        throw new Error(missingPlanErrorNoKey(input.tool, planSessions));
      }
      if (!planSessions.has(planID)) {
        throw new Error(missingPlanError(planID, input.tool, planTodos, planSessions));
      }

      return undefined;
    }

    return undefined;
  }

  return {
    onToolExecuteBefore,
    markPlan,
    clearPlan,
    hasPlan,
    parsePlan,
    validatePlan,
    completeTask,
    completeAllTasks,
    isReviewExpected,
    isPendingReview,
    hasPendingReview,
    getPendingReview,
    clearReview,
    getTaskStatus,
    setSessionPlan,
    getSessionPlan,
    resolvePlanID,
    // Exposed for debugging/testing
    _planSessions: planSessions,
    _reviewExpected: reviewExpected,
    _pendingReview: pendingReview,
    _planTodos: planTodos,
    _planTaskCounts: planTaskCounts,
    _planCompletedCounts: planCompletedCounts,
    _sessionPlanMap: sessionPlanMap,
    _lastCustomPlanBySession: lastCustomPlanBySession,
    _planRawTodos: planRawTodos,
    _planCreationCounts: planCreationCounts,
    _diagnosticProbeCounts: diagnosticProbeCounts,
    _getAdaptiveThrottle: getAdaptiveThrottle,
  };
}

module.exports = {
  PlanEnforcer,
  deriveValidSubagentTypes,
  loadValidSubagentTypes,
  FRONTMATTER_RE,
  DEFAULT_SUBAGENT_TYPES,
  READ_ONLY_TOOLS,
  MUTATING_TOOLS,
  SHELL_BLOCKLIST,
  DIAGNOSTIC_SHELL_ALLOWLIST,
  DIAGNOSTIC_PROBE_LIMIT,
  isShellCommandAllowedWithoutPlan,
  checkDiagnosticRateLimit,
  resetDiagnosticProbeCount,
  getAdaptiveThrottle,
  getFrontmatterField,
  missingReviewMessage,
  missingPlanError,
  missingPlanErrorNoKey,
  derivePlanKey,
  parsePlanTodos,
  validatePlan,
};
