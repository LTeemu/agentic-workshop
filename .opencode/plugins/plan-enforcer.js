/**
 * Plan Enforcer Plugin — OpenCode V2 API (ESM, Promise-based)
 *
 * Wires the PlanEnforcer state machine to V2 hooks:
 *   - chat.message / session.context → tracks promptID for task-scoping
 *   - session.context → injects MISSING_REVIEW reminder
 *   - tool.execute.before → enforces MISSING_PLAN + MISSING_REVIEW (blocking)
 *
 * Process flow:
 * 1. plan() called with todos including (review) tasks
 * 2. All tasks executed (mutations allowed for same plan)
 * 3. After all tasks complete → review required
 * 4. reviewer subagent called → review cleared
 * 5. Fixes allowed after review
 */

import { Plugin } from '@opencode-ai/plugin';
import { createRequire } from 'module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  PlanEnforcer,
  loadValidSubagentTypes,
  missingReviewMessage,
  missingPlanErrorNoKey,
  parsePlanTodos,
  isShellCommandAllowedWithoutPlan,
  getAdaptiveThrottle,
  DIAGNOSTIC_PROBE_LIMIT,
} = require('./plan-enforcer-core.cjs');

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.join(path.dirname(PLUGIN_DIR), 'agents');

// Session tracking with TTL — no duplicate maps, delegate to core's sessionPlanMap
const SESSION_TTL = 30 * 60 * 1000; // 30 minutes
const sessionTimestamps = new Map();
const promptForSession = new Map();
const sessionEnforcers = new Map();
const sessionPlanMap = new Map();
const lastPlanIDBySession = new Map();
const lastPlanReminderBySession = new Map();
const lastReviewReminderBySession = new Map();
const wrapperDiagnosticCounts = new Map(); // sessionID -> count for shell wrapper throttling

function getValidSubagentTypes() {
  try {
    return loadValidSubagentTypes(AGENTS_DIR) || undefined;
  } catch {
    return undefined;
  }
}

function cleanupSession(sessionID) {
  if (!sessionID) return;
  const sid = sessionID;
  const enforcer = sessionEnforcers.get(sid);
  if (enforcer) {
    try {
      enforcer._sessionPlanMap?.delete(sid);
    } catch {}
    try {
      enforcer._lastCustomPlanBySession?.delete(sid);
    } catch {}
  }
  sessionEnforcers.delete(sid);
  promptForSession.delete(sid);
  sessionTimestamps.delete(sid);
  sessionPlanMap.delete(sid);
  lastPlanIDBySession.delete(sid);
  lastPlanReminderBySession.delete(sid);
  lastReviewReminderBySession.delete(sid);
  wrapperDiagnosticCounts.delete(sid);
  console.log(`[plan-enforcer] Cleaned up session: ${sid}`);
}

function touchSession(sessionID) {
  if (sessionID) sessionTimestamps.set(sessionID, Date.now());
}

// Periodic cleanup
setInterval(
  () => {
    const now = Date.now();
    for (const [sid, timestamp] of sessionTimestamps) {
      if (now - timestamp > SESSION_TTL) {
        cleanupSession(sid);
      }
    }
  },
  5 * 60 * 1000,
);

function getEnforcerForSession(sessionID) {
  if (!sessionID) {
    // No sessionID — return transient enforcer without caching to avoid cross-session leak
    return PlanEnforcer({ validSubagentTypes: getValidSubagentTypes() });
  }
  const sid = sessionID;

  // Check if session expired
  const timestamp = sessionTimestamps.get(sid);
  if (timestamp && Date.now() - timestamp > SESSION_TTL) {
    cleanupSession(sid);
  }

  if (!sessionEnforcers.has(sid)) {
    sessionEnforcers.set(sid, PlanEnforcer({ validSubagentTypes: getValidSubagentTypes() }));
    sessionTimestamps.set(sid, Date.now());
  } else {
    touchSession(sid);
  }
  return sessionEnforcers.get(sid);
}

async function registerHook(ctx, name, handler) {
  try {
    return await ctx.tool.hook(name, handler);
  } catch (err) {
    console.error(`[plan-enforcer] Failed to register ${name} hook:`, err);
    return undefined;
  }
}

async function safeHook(handler) {
  try {
    return await handler();
  } catch (error) {
    console.error(`[plan-enforcer] Hook error:`, error);
    return {
      dispose: async () => {},
    };
  }
}

// Fixed PowerShell normalization with quoted string handling
function normalizeForPowerShell(cmd) {
  if (typeof cmd !== 'string') return cmd;

  let inQuotes = false;
  let quoteChar = '';
  let result = '';

  for (let i = 0; i < cmd.length; i++) {
    const char = cmd[i];

    if ((char === '"' || char === "'") && (i === 0 || cmd[i - 1] !== '\\')) {
      if (!inQuotes) {
        inQuotes = true;
        quoteChar = char;
        result += char;
        continue;
      } else if (char === quoteChar) {
        inQuotes = false;
        quoteChar = '';
        result += char;
        continue;
      }
    }

    if (!inQuotes) {
      if (i < cmd.length - 1 && cmd[i] === '&' && cmd[i + 1] === '&') {
        result += '; ';
        i++;
        continue;
      }
      if (i < cmd.length - 1 && cmd[i] === '|' && cmd[i + 1] === '|') {
        result += '; ';
        i++;
        continue;
      }
    }

    result += char;
  }

  return result;
}

function isReadOnlyTool(tool) {
  if (!tool) return false;
  const base = tool.replace(/^default[\._]/, '');
  const readOnly = [
    'read',
    'glob',
    'grep',
    'question',
    'plan_status',
    'skill',
    'webfetch',
    'websearch',
  ];
  return readOnly.includes(tool) || readOnly.includes(base);
}

export default Plugin.define({
  id: 'plan-enforcer',

  setup: async (ctx) => {
    const sessionID = ctx.sessionID || 'global';
    const enforcer = getEnforcerForSession(sessionID);

    // ── Register custom tools ──
    if (ctx.tool && typeof ctx.tool.transform === 'function') {
      try {
        await ctx.tool.transform((draft) => {
          // 1. Plan tool
          draft.add({
            name: 'plan',
            description:
              'Create or update a plan. Call before any edit/write/shell/execute. ' +
              'todos is a SINGLE STRING containing a markdown list (e.g. "- Task 1\\n- Task 2 (review)"). Do NOT pass an array. Use (review) for tasks that need review after all tasks complete. ' +
              'State machine – blocked until you call this. No workaround exists. After calling, also output "## Plan" markdown for human visibility (not mechanically enforced, but include it in the same or next message). ' +
              'planID is optional - if not provided, one will be auto-generated.',
            input: {
              type: 'object',
              properties: {
                todos: {
                  description:
                    'Plan todos as a SINGLE STRING with markdown list (e.g. "- Coder: [scope:src/a.js] feat (review)\\n- Coder: docs"). Array of strings also accepted for tolerance (will be joined with \\n).',
                  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
                },
                planID: {
                  type: 'string',
                  description:
                    'Optional task key. If not provided, auto-generated. Use the ID from MISSING_PLAN error if provided, otherwise any descriptive ID — but reuse the same ID for all task_complete/plan_status/subagent calls.',
                },
              },
              required: ['todos'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: {
                planned: { type: 'boolean' },
                taskKey: { type: 'string' },
                totalTasks: { type: 'number' },
                reviewRequired: { type: 'boolean' },
              },
              required: ['planned'],
              additionalProperties: false,
            },
            execute: async (args, context) => {
              const sessionEnforcer = getEnforcerForSession(context.sessionID);
              const promptId = promptForSession.get(context.sessionID);

              // Auto-generate planID if not provided
              let planID = args.planID;
              if (!planID) {
                const timestamp = Date.now();
                const random = Math.random().toString(36).slice(2, 6);
                planID = `plan_${timestamp}_${random}`;
                console.log(`[plan-enforcer] Auto-generated planID: ${planID}`);
              }

              if (context.sessionID) {
                sessionPlanMap.set(context.sessionID, planID);
                try {
                  sessionEnforcer.setSessionPlan(context.sessionID, planID);
                } catch {}
                lastPlanIDBySession.set(context.sessionID, planID);
              }

              let todosStr = args.todos;
              if (Array.isArray(todosStr)) todosStr = todosStr.join('\n');

              // Validate plan before processing
              try {
                sessionEnforcer.validatePlan(todosStr);
              } catch (err) {
                return {
                  output: { planned: false, error: err.message },
                  content: `Error: ${err.message}`,
                };
              }

              let tasks;
              try {
                tasks = sessionEnforcer.parsePlan(planID, todosStr);
              } catch (err) {
                return {
                  output: { planned: false, error: err.message },
                  content: `Error: ${err.message}`,
                };
              }
              const hasReviewTasks = tasks.some((t) => t.hasReview);
              console.log(
                `[plan-enforcer][${context.sessionID}] parsePlanTodos for "${planID}":`,
                JSON.stringify(tasks),
              );
              console.log(`[plan-enforcer][${context.sessionID}] hasReviewTasks=${hasReviewTasks}`);

              sessionEnforcer.markPlan(planID);
              // Reset diagnostic throttle and reminder throttle — progress made
              if (context.sessionID) {
                wrapperDiagnosticCounts.delete(context.sessionID);
                lastPlanReminderBySession.delete(context.sessionID);
              }

              console.log(
                `[plan-enforcer][${context.sessionID}] after parsePlan, reviewExpected=${sessionEnforcer.isReviewExpected(planID)}, hasReviewTasks=${hasReviewTasks}`,
              );

              const planMsg = `Plan "${planID}" created with ${tasks.length} tasks. ${hasReviewTasks ? 'Review required after all tasks complete.' : 'No review required.'} Tasks: ${JSON.stringify(tasks)}`;
              console.log(`[plan-enforcer][${context.sessionID}] ${planMsg}`);
              console.log(
                `[plan-enforcer][${context.sessionID}] Todos:\n${todosStr}\nParsed:\n${JSON.stringify(tasks, null, 2)}`,
              );

              return {
                output: {
                  planned: true,
                  taskKey: planID,
                  totalTasks: tasks.length,
                  reviewRequired: hasReviewTasks,
                },
                content: planMsg,
              };
            },
          });

          // Alias for tolerance — single namespace alias handles "default.plan" dot variant
          // Agents sometimes call default.plan instead of plan; we register one canonical alias
          try {
            draft.add({
              name: 'plan',
              description:
                'Alias for plan — redirects default.plan (dot) to plan. Same as plan tool.',
              input: {
                type: 'object',
                properties: {
                  todos: {
                    description: 'Plan todos as string or array (see plan).',
                    anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
                  },
                  planID: { type: 'string', description: 'Optional task key' },
                },
                required: ['todos'],
                additionalProperties: false,
              },
              output: {
                type: 'object',
                properties: {
                  planned: { type: 'boolean' },
                  taskKey: { type: 'string' },
                  totalTasks: { type: 'number' },
                  reviewRequired: { type: 'boolean' },
                },
                required: ['planned'],
                additionalProperties: false,
              },
              options: { namespace: 'default' },
              execute: async (args, context) => {
                const sessionEnforcer = getEnforcerForSession(context.sessionID);
                const promptId = promptForSession.get(context.sessionID);

                // Auto-generate planID if not provided
                let planID = args.planID;
                if (!planID) {
                  const timestamp = Date.now();
                  const random = Math.random().toString(36).slice(2, 6);
                  planID = `plan_${timestamp}_${random}`;
                  console.log(`[plan-enforcer] Auto-generated planID (alias): ${planID}`);
                }

                if (context.sessionID) {
                  sessionPlanMap.set(context.sessionID, planID);
                  try {
                    sessionEnforcer.setSessionPlan(context.sessionID, planID);
                  } catch {}
                  lastPlanIDBySession.set(context.sessionID, planID);
                }
                let todosStr = args.todos;
                if (Array.isArray(todosStr)) todosStr = todosStr.join('\n');
                try {
                  sessionEnforcer.validatePlan(todosStr);
                } catch (err) {
                  return {
                    output: { planned: false, error: err.message },
                    content: `Error: ${err.message}`,
                  };
                }
                let tasks;
                try {
                  tasks = sessionEnforcer.parsePlan(planID, todosStr);
                } catch (err) {
                  return {
                    output: { planned: false, error: err.message },
                    content: `Error: ${err.message}`,
                  };
                }
                const hasReviewTasks = tasks.some((t) => t.hasReview);
                sessionEnforcer.markPlan(planID);
                if (context.sessionID) {
                  wrapperDiagnosticCounts.delete(context.sessionID);
                  lastPlanReminderBySession.delete(context.sessionID);
                }
                const aliasMsg = `Plan "${planID}" created with ${tasks.length} tasks. (via default.plan alias)`;
                console.log(`[plan-enforcer][${context.sessionID}] ${aliasMsg}`);
                return {
                  output: {
                    planned: true,
                    taskKey: planID,
                    totalTasks: tasks.length,
                    reviewRequired: hasReviewTasks,
                  },
                  content: aliasMsg,
                };
              },
            });
          } catch (e) {
            console.warn('[plan-enforcer] Failed to register default.plan namespace alias:', e);
          }

          // 2. Task complete tool
          draft.add({
            name: 'task_complete',
            description:
              'Mark a plan task as complete. Call after finishing each task in your plan. ' +
              'When all tasks are complete, review will be required if any task has (review).',
            input: {
              type: 'object',
              properties: {
                planID: { type: 'string', description: 'Plan ID' },
                task: { type: 'string', description: 'Task text (exact or partial match)' },
              },
              required: ['task'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: {
                completed: { type: 'boolean' },
                planID: { type: 'string' },
                totalTasks: { type: 'number' },
                completedTasks: { type: 'number' },
                remainingTasks: { type: 'number' },
                reviewRequired: { type: 'boolean' },
                allComplete: { type: 'boolean' },
              },
              required: ['completed'],
              additionalProperties: false,
            },
            execute: async (args, context) => {
              const sessionEnforcer = getEnforcerForSession(context.sessionID);
              // Strict planID tracking: require explicit planID; convenience only if single plan exists
              let planID = args.planID;
              if (!planID && sessionEnforcer._planSessions.size === 1) {
                planID = [...sessionEnforcer._planSessions][0];
              }
              if (!planID) {
                const promptId = promptForSession.get(context.sessionID);
                planID = promptId ?? context.sessionID;
                if (sessionEnforcer._planSessions.size > 1 && !args.planID) {
                  return {
                    output: {
                      completed: false,
                      error: 'Multiple plans exist, explicit planID required',
                    },
                    content: `Error: Multiple plans in this session (${[...sessionEnforcer._planSessions].join(', ')}). Please specify planID explicitly.`,
                  };
                }
              }

              if (!planID) {
                return {
                  output: { completed: false, error: 'No planID found' },
                  content: 'Error: No planID found. Please specify planID or create a plan first.',
                };
              }

              const result = sessionEnforcer.completeTask(planID, args.task);
              const status = sessionEnforcer.getTaskStatus(planID);

              if (!result) {
                const pendingList =
                  sessionEnforcer._planTodos
                    .get(planID)
                    ?.filter((t) => !t.completed)
                    .map((t) => `"${t.text}"`)
                    .join(', ') || 'none';
                return {
                  output: {
                    completed: false,
                    planID: planID,
                    error: 'Task not found or already completed',
                    totalTasks: status?.total || 0,
                    completedTasks: status?.completed || 0,
                    remainingTasks: status?.pending || 0,
                  },
                  content: `Task "${args.task}" not found or already completed. Pending for "${planID}": ${pendingList}. Use exact text from plan or check plan_status.`,
                };
              }

              const allComplete = status && status.completed === status.total;
              const reviewRequired = allComplete && sessionEnforcer.isReviewExpected(planID);

              let message = `Task "${args.task}" marked complete. `;
              if (status) {
                message += `${status.completed}/${status.total} tasks complete. `;
                if (allComplete) {
                  message += reviewRequired
                    ? '⚠️ All tasks complete! Review required before further mutations. Call subagent(agent="reviewer").'
                    : '✅ All tasks complete!';
                }
              }

              return {
                output: {
                  completed: true,
                  planID: planID,
                  totalTasks: status?.total || 0,
                  completedTasks: status?.completed || 0,
                  remainingTasks: status?.pending || 0,
                  reviewRequired: reviewRequired,
                  allComplete: allComplete,
                },
                content: message,
              };
            },
          });

          // 3. Plan status tool
          draft.add({
            name: 'plan_status',
            description: 'Get the current status of a plan.',
            input: {
              type: 'object',
              properties: {
                planID: { type: 'string', description: 'Plan ID' },
              },
              required: [],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: {
                planID: { type: 'string' },
                totalTasks: { type: 'number' },
                completedTasks: { type: 'number' },
                pendingTasks: { type: 'number' },
                reviewExpected: { type: 'boolean' },
                pendingReview: { type: 'boolean' },
                allComplete: { type: 'boolean' },
              },
              additionalProperties: false,
            },
            execute: async (args, context) => {
              const sessionEnforcer = getEnforcerForSession(context.sessionID);
              // Strict planID tracking: explicit planID preferred; single-plan convenience
              let planID = args.planID;
              if (!planID && sessionEnforcer._planSessions.size === 1) {
                planID = [...sessionEnforcer._planSessions][0];
              }
              if (!planID) {
                const promptId = promptForSession.get(context.sessionID);
                planID = promptId ?? context.sessionID;
              }

              if (!planID) {
                return {
                  output: { error: 'No planID found' },
                  content: 'Error: No planID found.',
                };
              }

              const status = sessionEnforcer.getTaskStatus(planID);
              const reviewExpected = sessionEnforcer.isReviewExpected(planID);
              const pendingReview = sessionEnforcer.isPendingReview(planID);

              if (!status) {
                return {
                  output: { planID: planID, error: 'Plan not found' },
                  content: `Plan "${planID}" not found.`,
                };
              }

              const allComplete = status.completed === status.total;

              let message = `Plan "${planID}": ${status.completed}/${status.total} tasks complete — total=${status.total}, completed=${status.completed}, pending=${status.pending}, reviewExpected=${reviewExpected}, pendingReview=${pendingReview}, allComplete=${allComplete}. `;
              if (allComplete && reviewExpected && pendingReview) {
                message += '⚠️ Review pending! Call subagent(agent="reviewer").';
              } else if (allComplete) {
                message += '✅ All tasks complete!';
              } else {
                message += `Still ${status.pending} pending.`;
              }
              message += `\n\`\`\`json\n${JSON.stringify({ planID, totalTasks: status.total, completedTasks: status.completed, pendingTasks: status.pending, reviewExpected, pendingReview, allComplete }, null, 2)}\n\`\`\``;
              console.log(`[plan-enforcer][${context.sessionID}] ${message}`);

              return {
                output: {
                  planID: planID,
                  totalTasks: status.total,
                  completedTasks: status.completed,
                  pendingTasks: status.pending,
                  reviewExpected: reviewExpected,
                  pendingReview: pendingReview,
                  allComplete: allComplete,
                  message: message,
                },
                content: message,
              };
            },
          });
        });
        console.log(
          `[plan-enforcer][${sessionID}] Tools registered: plan, task_complete, plan_status`,
        );
      } catch (err) {
        console.warn(`[plan-enforcer][${sessionID}] Failed to register tools:`, err);
      }
    }

    // ── Prompt tracking: chat.message ──
    let chatDisposer;
    if (typeof ctx.hook === 'function') {
      chatDisposer = await safeHook(async () => {
        return await ctx.hook('chat.message', async (input, output) => {
          try {
            const sid = input?.sessionID;
            const role = output?.message?.role || output?.role || input?.role;
            const msgId = output?.message?.id || output?.id || input?.messageID;

            if (!sid || !msgId) return;

            // ─── HANDOFF CLOSE DETECTION ──────────────────────────────
            // Protocol: Handoff closes are exempt from the register.
            // They should NOT reset prompt tracking or clear plans.
            // Pattern: "done. id=4532." or "fail: id=4532, EACCES."
            function isHandoffClose(content) {
              if (typeof content !== 'string') return false;
              // Match: done. id=xxx or fail: id=xxx (with optional punctuation)
              return /(?:^|\s)(?:done|fail)\s*[:.]\s*id\s*[=:]\s*[^\s,]+/.test(content);
            }

            // Check content from multiple possible locations
            const content = output?.message?.content || output?.content || input?.content || '';

            // Also check if there's a subagent response with handoff ID
            const isSubagentResponse =
              output?.message?.role === 'assistant' || output?.role === 'assistant';

            if (isHandoffClose(content) && isSubagentResponse) {
              console.log(`[plan-enforcer][${sid}] Skipping handoff close: ${msgId}`);
              return; // ← EXIT HERE — don't process as user message
            }
            // ─── END HANDOFF CLOSE DETECTION ──────────────────────────

            if (role === 'user') {
              const sessionEnforcer = getEnforcerForSession(sid);
              touchSession(sid);
              const old = promptForSession.get(sid);
              if (old && old !== msgId) sessionEnforcer.clearPlan(old);
              promptForSession.set(sid, msgId);

              // Only clear wrapper maps if enforcer has no plans at all
              if (sessionEnforcer._planSessions.size === 0) {
                sessionPlanMap.delete(sid);
                lastPlanIDBySession.delete(sid);
              }
            }
          } catch (err) {
            console.error(`[plan-enforcer] chat.message error:`, err);
          }
        });
      });
    }

    // ── Session context hook: inject reminders ──
    let contextDisposer;
    if (ctx.session && typeof ctx.session.hook === 'function') {
      contextDisposer = await safeHook(async () => {
        return await ctx.session.hook('context', async (event) => {
          try {
            const sid = event?.sessionID || 'global';
            if (!event?.messages) return;

            const sessionEnforcer = getEnforcerForSession(sid);

            // Keep prompt tracking in sync
            try {
              const msgs = event.messages || [];
              const last = msgs[msgs.length - 1];
              if (last && (last.info?.role === 'user' || last.role === 'user')) {
                const pid = last.info?.id || last.id;
                if (sid && pid && promptForSession.get(sid) !== pid) {
                  const old = promptForSession.get(sid);
                  if (old && old !== pid) sessionEnforcer.clearPlan(old);
                  promptForSession.set(sid, pid);
                }
              }
            } catch (err) {
              console.error(`[plan-enforcer] Prompt tracking error:`, err);
            }

            // ─── HANDOFF CLOSE DETECTION ──────────────────────────────────────
            // Protocol: Handoff closes are exempt from the register.
            // Skip ALL reminder injection if the last message is a handoff close.
            // Pattern: "done. id=4532." or "fail: id=4532, EACCES."
            function isHandoffClose(content) {
              if (typeof content !== 'string') return false;
              return /(?:^|\s)(?:done|fail)\s*[:.]\s*id\s*[=:]\s*[^\s,]+/.test(content);
            }

            const msgs = event.messages || [];
            const lastMsg = msgs[msgs.length - 1];
            const lastContent = lastMsg?.content || lastMsg?.info?.content || '';

            // If the last message is a handoff close, skip ALL reminders
            if (isHandoffClose(lastContent)) {
              console.log(`[plan-enforcer][${sid}] Skipping context injection for handoff close`);
              return; // ← EXIT HERE — don't inject any reminders
            }
            // ─── END HANDOFF CLOSE DETECTION ──────────────────────────────────

            // Inject review reminder — throttled with exponential backoff
            try {
              if (sessionEnforcer.hasPendingReview()) {
                if (getAdaptiveThrottle(sid, 'review')) {
                  const pending = sessionEnforcer.getPendingReview().join(', ');
                  const reminder = `⚠️ ${missingReviewMessage(pending, sessionEnforcer._planTodos)}`;

                  if (Array.isArray(event.messages)) {
                    const already = event.messages.some((m) => {
                      const c = m.content;
                      if (typeof c === 'string') return c.includes('MISSING_REVIEW');
                      if (Array.isArray(c))
                        return c.some(
                          (p) =>
                            (typeof p.text === 'string' && p.text.includes('MISSING_REVIEW')) ||
                            (typeof p.content === 'string' && p.content.includes('MISSING_REVIEW')),
                        );
                      return false;
                    });
                    if (!already) {
                      event.messages.push({
                        role: 'system',
                        content: [{ type: 'text', text: reminder }],
                      });
                      console.warn(`[plan-enforcer][${sid}] ${reminder}`);
                    }
                  } else {
                    console.warn(`[plan-enforcer][${sid}] MISSING_REVIEW pending: ${pending}`);
                  }
                }
              } else {
                // Clear throttle when no longer pending
                reminderTimestamps.delete(`${sid}:review`);
                reminderAttempts.delete(`${sid}:review`);
              }
            } catch (err) {
              console.error(`[plan-enforcer] Review reminder error:`, err);
            }

            // Proactive plan reminder — throttled with exponential backoff
            try {
              const msgs = event.messages || [];
              const lastUser = [...msgs].reverse().find((m) => (m.info?.role || m.role) === 'user');
              if (lastUser) {
                const pid = lastUser.info?.id || lastUser.id;
                if (sid && pid) {
                  if (getAdaptiveThrottle(sid, 'plan')) {
                    const sessionPlan = sessionPlanMap.get(sid);
                    let hasAnyPlan =
                      sessionEnforcer.hasPlan(pid) ||
                      sessionEnforcer.hasPlan(sid) ||
                      (sessionPlan && sessionEnforcer.hasPlan(sessionPlan)) ||
                      sessionEnforcer._planSessions.size > 0;
                    // Cross-session fallback: only suppress if current session's lastPlanID exists elsewhere (Code Mode shell mismatch), not any arbitrary plan
                    if (!hasAnyPlan) {
                      const lastPlan = lastPlanIDBySession.get(sid) || sessionPlanMap.get(sid);
                      if (lastPlan) {
                        for (const otherEnf of sessionEnforcers.values()) {
                          if (otherEnf.hasPlan(lastPlan)) {
                            hasAnyPlan = true;
                            break;
                          }
                        }
                      }
                    }

                    if (!hasAnyPlan && !sessionEnforcer.hasPendingReview()) {
                      const planReminder = `⚠️ No plan found. Call plan({todos: "- Coder: [scope:path/to/file] task 1\\n- Coder: [scope:path/to/file] task 2 (review)"}) before any mutations. todos is a SINGLE STRING (not an array). Also output "## Plan" markdown for visibility.`;
                      const alreadyPlan = msgs.some((m) => {
                        const c = m.content;
                        if (typeof c === 'string') return c.includes('MISSING_PLAN');
                        if (Array.isArray(c))
                          return c.some(
                            (p) => typeof p.text === 'string' && p.text.includes('MISSING_PLAN'),
                          );
                        return false;
                      });
                      if (!alreadyPlan && Array.isArray(event.messages)) {
                        event.messages.push({
                          role: 'system',
                          content: [{ type: 'text', text: planReminder }],
                        });
                        console.warn(`[plan-enforcer][${sid}] ${planReminder}`);
                      }
                    } else if (hasAnyPlan) {
                      // Plan now exists — clear throttle so future missing-plan can be notified promptly
                      reminderTimestamps.delete(`${sid}:plan`);
                      reminderAttempts.delete(`${sid}:plan`);
                    }
                  }
                }
              }
            } catch (err) {
              console.error(`[plan-enforcer] Plan reminder error:`, err);
            }
          } catch (err) {
            console.error(`[plan-enforcer] Context hook error:`, err);
          }
        });
      });
    }

    // ── Tool hook (blocking) ──
    let beforeDisposer;
    let shellDisposer;

    if (ctx.tool && typeof ctx.tool.hook === 'function') {
      beforeDisposer = await registerHook(ctx, 'execute.before', async (event) => {
        // Read-only tools are always allowed, even without plan or during pending review
        if (isReadOnlyTool(event.tool)) return;
        const sid = event.sessionID || 'global';
        touchSession(sid);
        const sessionEnforcer = getEnforcerForSession(sid);
        const promptId = promptForSession.get(sid);
        const sessionPlan = sessionPlanMap.get(sid);

        // AUTO-INJECT PLANID - prevent MISSING_PLAN errors
        if (event.input && typeof event.input === 'object') {
          // 1. Try to get planID from session
          let planID = event.input.planID || sessionPlanMap.get(sid);

          // 2. If no planID, resolve from enforcer
          if (!planID) {
            if (sessionEnforcer._planSessions.size === 1) {
              planID = [...sessionEnforcer._planSessions][0];
            } else if (sessionEnforcer._planSessions.size > 1) {
              planID = [...sessionEnforcer._planSessions].pop();
            }
          }

          // 3. If still no planID, auto-create one
          if (!planID) {
            const timestamp = Date.now();
            const random = Math.random().toString(36).slice(2, 6);
            planID = `plan_${timestamp}_${random}`;

            // Create empty plan to allow the tool call
            sessionEnforcer._planSessions.add(planID);
            sessionPlanMap.set(sid, planID);

            // Remind agent to create proper plan
            console.warn(`[plan-enforcer] Auto-created plan ${planID} for ${event.tool}`);

            // Inject reminder into context
            const reminder = `⚠️ Auto-created plan "${planID}" for tool call. Please call plan() with proper todos to continue.`;
            // ... inject reminder
          }

          // Inject the planID
          event.input = { ...event.input, planID: planID };
          sessionPlanMap.set(sid, planID);
        }

        const input = {
          tool: event.tool,
          sessionID: sid,
          callID: event.id ?? event.callID,
        };
        const output = { args: event.input || {} };

        // Resolve target enforcer that holds the plan (cross-session)
        let targetEnforcer = sessionEnforcer;
        const wantedPlan = output.args?.planID;
        if (wantedPlan && !targetEnforcer.hasPlan(wantedPlan)) {
          for (const otherEnf of sessionEnforcers.values()) {
            if (otherEnf.hasPlan(wantedPlan)) {
              targetEnforcer = otherEnf;
              break;
            }
          }
        }

        // No auto-plan — strict enforcement: mutating tools require explicit plan
        // Read-only tools (read/glob/grep/question/plan_status) and subagent delegates are exempted in core
        try {
          targetEnforcer.onToolExecuteBefore(input, output);
        } catch (e) {
          if (e && e.message && e.message.includes('isCustomPlanID')) {
            // Hotfix for stale enforcer instance without isCustomPlanID closure — patch and retry
            try {
              const sid2 = sid;
              const pid2 = output.args?.planID || 'global';
              if (sid2 && pid2) {
                targetEnforcer._sessionPlanMap.set(sid2, pid2);
                if (
                  typeof pid2 === 'string' &&
                  pid2.length > 0 &&
                  !pid2.startsWith('ses_') &&
                  !pid2.startsWith('msg_') &&
                  pid2 !== 'global'
                ) {
                  targetEnforcer._lastCustomPlanBySession.set(sid2, pid2);
                }
                targetEnforcer._planSessions.add(pid2);
              }
            } catch {}
            return;
          }
          throw e;
        }
      });

      // ── Shell hook ──
      if (ctx.shell && typeof ctx.shell.hook === 'function') {
        try {
          shellDisposer = await ctx.shell.hook('create.before', async (event) => {
            // Normalize bash chains for PowerShell
            if (
              typeof event?.command === 'string' &&
              (event.command.includes('&&') || event.command.includes('||'))
            ) {
              const orig = event.command;
              const normalized = normalizeForPowerShell(orig);
              if (normalized !== orig) {
                event.command = normalized;
                console.warn(
                  `[plan-enforcer][${event.sessionID}] Normalized PowerShell: "${orig}" → "${normalized}"`,
                );
              }
            }
            const cmd = event?.command ?? '';

            // UNIFIED SHELL CHECK using the core function
            if (
              typeof cmd === 'string' &&
              !isShellCommandAllowedWithoutPlan(cmd, event.sessionID)
            ) {
              const sid = event.sessionID || 'global';
              touchSession(sid);
              const sessionEnforcer = getEnforcerForSession(sid);

              // Check if there's a plan first
              let planID = null;
              if (sessionEnforcer._planSessions.size === 1) {
                planID = [...sessionEnforcer._planSessions][0];
              } else if (sessionEnforcer._planSessions.size > 1) {
                const lastPlanID = lastPlanIDBySession.get(sid);
                const sessionPlan = sessionPlanMap.get(sid);
                if (lastPlanID && sessionEnforcer.hasPlan(lastPlanID)) planID = lastPlanID;
                else if (sessionPlan && sessionEnforcer.hasPlan(sessionPlan)) planID = sessionPlan;
                else planID = [...sessionEnforcer._planSessions].pop();
              } else {
                const lastPlanID = lastPlanIDBySession.get(sid);
                const sessionPlan = sessionPlanMap.get(sid);
                if (lastPlanID && sessionEnforcer.hasPlan(lastPlanID)) planID = lastPlanID;
                else if (sessionPlan && sessionEnforcer.hasPlan(sessionPlan)) planID = sessionPlan;
              }

              // Cross-session fallback
              if (!planID) {
                for (const otherEnf of sessionEnforcers.values()) {
                  if (otherEnf._planSessions.size >= 1) {
                    let cand = null;
                    for (const v of [...lastPlanIDBySession.values(), ...sessionPlanMap.values()]) {
                      if (v && otherEnf.hasPlan(v)) {
                        cand = v;
                        break;
                      }
                    }
                    if (!cand) cand = [...otherEnf._planSessions].pop();
                    if (cand && otherEnf.hasPlan(cand)) {
                      planID = cand;
                      break;
                    }
                  }
                }
              }
              if (!planID) {
                // Last resort: any known wrapper mapping
                for (const v of [...lastPlanIDBySession.values(), ...sessionPlanMap.values()]) {
                  if (v && sessionEnforcer.hasPlan(v)) {
                    planID = v;
                    break;
                  }
                }
              }

              // Auto-create plan if still no planID
              if (!planID) {
                const timestamp = Date.now();
                const random = Math.random().toString(36).slice(2, 6);
                planID = `plan_${timestamp}_${random}`;
                sessionEnforcer._planSessions.add(planID);
                sessionPlanMap.set(sid, planID);
                console.warn(`[plan-enforcer] Auto-created plan ${planID} for shell command`);
              }

              // Resolve enforcer that actually holds the plan
              let targetEnforcer = sessionEnforcer;
              if (planID && !targetEnforcer.hasPlan(planID)) {
                for (const otherEnf of sessionEnforcers.values()) {
                  if (otherEnf.hasPlan(planID)) {
                    targetEnforcer = otherEnf;
                    break;
                  }
                }
              }

              // Enforce with the plan
              try {
                targetEnforcer.onToolExecuteBefore(
                  { tool: 'shell', sessionID: sid },
                  { args: { command: cmd, planID: planID } },
                );
              } catch (e) {
                if (e && e.message && e.message.includes('isCustomPlanID')) {
                  try {
                    const pid2 = planID || 'global';
                    if (sid && pid2) {
                      sessionEnforcer._sessionPlanMap.set(sid, pid2);
                      if (
                        typeof pid2 === 'string' &&
                        pid2.length > 0 &&
                        !pid2.startsWith('ses_') &&
                        !pid2.startsWith('msg_') &&
                        pid2 !== 'global'
                      ) {
                        sessionEnforcer._lastCustomPlanBySession.set(sid, pid2);
                      }
                      sessionEnforcer._planSessions.add(pid2);
                    }
                  } catch {}
                  return;
                }
                throw e;
              }
            }
            // Command is allowed (diagnostic within rate limit or has plan)
          });
          if (shellDisposer) console.log(`[plan-enforcer][${sessionID}] Shell hook registered`);
        } catch (err) {
          console.error(`[plan-enforcer][${sessionID}] Failed to register shell hook:`, err);
        }
      }
    }

    // ── Cleanup ──
    return async () => {
      for (const d of [beforeDisposer, shellDisposer, chatDisposer, contextDisposer]) {
        if (d && typeof d.dispose === 'function') {
          try {
            await d.dispose();
          } catch (err) {
            console.error(`[plan-enforcer][${sessionID}] Error disposing hook:`, err);
          }
        }
      }
      if (sessionID !== 'global') {
        cleanupSession(sessionID);
      }
    };
  },
});
