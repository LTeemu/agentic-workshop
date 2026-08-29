const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  '.opencode',
  'plugins',
  'plan-enforcer-core.cjs',
);
const { PlanEnforcer, deriveValidSubagentTypes, loadValidSubagentTypes } = require(PLUGIN_PATH);
const { taskCall, toolCall, getAgentsDir } = require('./helpers');

// ── shared test helpers ──────────────────────────────────────────────
const VALID_SUBAGENTS = ['explore', 'researcher', 'reviewer'];
const REVIEW_TODOS = '- Coder: [scope:src/a.js] feat (review)';

function agentMd(name, extra = '') {
  return `---\ndescription: ${name}\nmode: subagent\n${extra}---\n\nbody`;
}

async function expectRejects(enforcer, call, pattern) {
  await assert.rejects(async () => enforcer.onToolExecuteBefore(call.input, call.output), pattern);
}

function expectAllows(enforcer, call) {
  assert.strictEqual(enforcer.onToolExecuteBefore(call.input, call.output), undefined);
}

async function expectDoesNotReject(enforcer, call) {
  await assert.doesNotReject(async () => enforcer.onToolExecuteBefore(call.input, call.output));
}

function doPlan(enforcer, todos, planID) {
  const call = toolCall('plan', planID ? { todos, planID } : { todos });
  enforcer.onToolExecuteBefore(call.input, call.output);
  return call;
}

function doEdit(enforcer, filePath, planID) {
  return toolCall('edit', planID ? { filePath, planID } : { filePath });
}

function doTaskComplete(enforcer, task, planID) {
  return toolCall('task_complete', planID ? { task, planID } : { task });
}

function completeTask(enforcer, task, planID) {
  const call = doTaskComplete(enforcer, task, planID);
  enforcer.onToolExecuteBefore(call.input, call.output);
  return call;
}

function setupPendingReview(enforcer, planID = 't1', todos = REVIEW_TODOS) {
  doPlan(enforcer, todos, planID);
  // Simulate completing all tasks in the plan via task_complete
  const tasks = todos
    .split('\n')
    .filter((l) => l.trim().startsWith('-'))
    .map((l) => l.trim().substring(1).trim());
  for (const t of tasks) completeTask(enforcer, t, planID);
}

function withEmptyDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-enforcer-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withEmptyDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-enforcer-'));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('PlanEnforcer — Invalid subagent_type rejection', () => {
  it('rejects task() with invalid subagent_type', async () => {
    await expectRejects(
      PlanEnforcer(),
      toolCall('task', { subagent_type: 'invalid-agent' }),
      /INVALID_SUBAGENT_TYPE/,
    );
  });

  it('rejects "general" (not in the default subagent list)', async () => {
    await expectRejects(PlanEnforcer(), taskCall('general'), /INVALID_SUBAGENT_TYPE/);
  });

  it('accepts valid subagent types: explore, researcher, reviewer', async () => {
    for (const type of VALID_SUBAGENTS) {
      await expectDoesNotReject(PlanEnforcer(), taskCall(type));
    }
  });

  it('rejects subagent() with invalid agent param', async () => {
    await expectRejects(
      PlanEnforcer(),
      toolCall('subagent', { agent: 'invalid-agent' }),
      /INVALID_SUBAGENT_TYPE/,
    );
  });

  it('accepts subagent() with valid agent param', async () => {
    for (const agent of VALID_SUBAGENTS) {
      await expectDoesNotReject(PlanEnforcer(), toolCall('subagent', { agent }));
    }
  });

  it('enforces INVALID_SUBAGENT_TYPE even without a callID', async () => {
    const enforcer = PlanEnforcer();
    const call = {
      input: { tool: 'subagent', sessionID: 's1' },
      output: { args: { agent: 'bogus' } },
    };
    await expectRejects(enforcer, call, /INVALID_SUBAGENT_TYPE/);
  });

  it('ignores delegation calls with no subagent type', async () => {
    expectAllows(PlanEnforcer(), toolCall('subagent', {}));
  });

  it('throws MISSING_PLAN for mutating tools without plan (blocking)', async () => {
    await expectRejects(
      PlanEnforcer(),
      toolCall('edit', { filePath: 'src/foo.js' }),
      /MISSING_PLAN/,
    );
  });

  it('allows mutating tools after plan is marked', async () => {
    const enforcer = PlanEnforcer();
    const editCall = toolCall('edit', { filePath: 'src/foo.js' });
    enforcer.markPlan(editCall.input.sessionID);
    expectAllows(enforcer, editCall);
  });

  it('ignores non-mutating tools even without plan', async () => {
    expectAllows(PlanEnforcer(), toolCall('read', { filePath: 'src/foo.js' }));
  });

  it('plan tool is not blocked and marks task', async () => {
    const enforcer = PlanEnforcer();
    await expectDoesNotReject(enforcer, toolCall('plan', { todos: '## Plan\n- Coder: do thing' }));
    expectAllows(enforcer, toolCall('edit', { filePath: 'src/foo.js' }));
  });

  it('plan tool with planID scopes to that task (blocking for other tasks)', async () => {
    const enforcer = PlanEnforcer();
    await expectDoesNotReject(
      enforcer,
      toolCall('plan', { planID: 'task-123', todos: '- Coder: [scope:src/foo.js] task' }),
    );
    expectAllows(enforcer, toolCall('edit', { filePath: 'src/foo.js', planID: 'task-123' }));
    await expectRejects(
      enforcer,
      toolCall('edit', { filePath: 'src/other.js', planID: 'task-999' }),
      /MISSING_PLAN/,
    );
  });
});

describe('PlanEnforcer — review gate (all tasks → review)', () => {
  it('allows edit without (review) even after all tasks complete — no reviewer needed', async () => {
    const enforcer = PlanEnforcer();
    doPlan(enforcer, '- Coder: fix typo', 't1');
    expectAllows(enforcer, doEdit(enforcer, 'src/foo.js', 't1'));
    completeTask(enforcer, 'fix typo', 't1');
    assert.strictEqual(enforcer.hasPendingReview(), false);
    doPlan(enforcer, '- Coder: other', 't2');
    expectAllows(enforcer, doEdit(enforcer, 'src/bar.js', 't2'));
  });

  it('allows all mutations on a (review) plan BEFORE all tasks are complete', async () => {
    const enforcer = PlanEnforcer();
    const todos =
      '- Coder: [scope:src/a.js] feat A (review)\n- Coder: [scope:src/b.js] feat B (review)\n- Coder: [scope:src/c.js] feat C';
    doPlan(enforcer, todos, 't-multi');
    // Task 1: execute
    expectAllows(enforcer, doEdit(enforcer, 'src/a.js', 't-multi'));
    completeTask(enforcer, 'feat A', 't-multi');
    assert.strictEqual(enforcer.hasPendingReview(), false);
    // Task 2: execute
    expectAllows(enforcer, doEdit(enforcer, 'src/b.js', 't-multi'));
    completeTask(enforcer, 'feat B', 't-multi');
    assert.strictEqual(enforcer.hasPendingReview(), false);
    // Task 3: execute — still allowed before completing
    expectAllows(enforcer, doEdit(enforcer, 'src/c.js', 't-multi'));
    assert.strictEqual(enforcer.hasPendingReview(), false);
  });

  it('marks pendingReview ONLY after the last task_complete when plan has (review)', async () => {
    const enforcer = PlanEnforcer();
    const todos =
      '- Coder: [scope:src/a.js] add feature (review)\n- Coder: [scope:src/b.js] add tests (review)';
    doPlan(enforcer, todos, 't-review');
    expectAllows(enforcer, doEdit(enforcer, 'src/a.js', 't-review'));
    // first task complete → no review yet
    completeTask(enforcer, 'add feature', 't-review');
    assert.strictEqual(enforcer.hasPendingReview(), false);
    assert.deepStrictEqual(enforcer.getPendingReview(), []);
    // second (last) task complete → now pending
    completeTask(enforcer, 'add tests', 't-review');
    assert.ok(enforcer.hasPendingReview(), 'should have pending review after all tasks complete');
    assert.deepStrictEqual(enforcer.getPendingReview(), ['t-review']);
  });

  it('allows next mutation on different plan while pending review is scoped to original plan (deadlock fix)', async () => {
    const enforcer = PlanEnforcer();
    setupPendingReview(enforcer, 't1');
    doPlan(enforcer, '- Coder: other', 't2');
    // Scoped block: pending review for t1 does not block mutations for t2
    expectAllows(enforcer, doEdit(enforcer, 'src/b.js', 't2'));
  });

  it('blocks further edits on SAME plan after pendingReview (all tasks complete → review required)', async () => {
    const enforcer = PlanEnforcer();
    setupPendingReview(enforcer, 't1');
    await expectRejects(enforcer, doEdit(enforcer, 'src/a.js', 't1'), /MISSING_REVIEW/);
  });

  it('allows next mutation after reviewer clears pending', async () => {
    const enforcer = PlanEnforcer();
    setupPendingReview(enforcer, 't1');
    const reviewerCall = toolCall('subagent', { agent: 'reviewer', planID: 't1' });
    await expectDoesNotReject(enforcer, reviewerCall);
    assert.strictEqual(enforcer.hasPendingReview(), false);
    doPlan(enforcer, '- Coder: other', 't2');
    expectAllows(enforcer, doEdit(enforcer, 'src/b.js', 't2'));
  });

  it('does not block when plan has no (review) even after all tasks complete', async () => {
    const enforcer = PlanEnforcer();
    doPlan(enforcer, '- Coder: docs only', 't-docs');
    completeTask(enforcer, 'docs only', 't-docs');
    assert.strictEqual(enforcer.hasPendingReview(), false);
    doPlan(enforcer, '- Coder: next', 't-next');
    expectAllows(enforcer, doEdit(enforcer, 'src/next.js', 't-next'));
  });
});

describe('PlanEnforcer — deriveValidSubagentTypes', () => {
  it('includes enabled subagents', () => {
    const types = deriveValidSubagentTypes([
      { name: 'explore', content: agentMd('explore') },
      { name: 'researcher', content: agentMd('researcher') },
    ]);
    assert.deepStrictEqual([...types].sort(), ['explore', 'researcher']);
  });

  it('excludes disabled agents', () => {
    const types = deriveValidSubagentTypes([
      { name: 'general', content: agentMd('general', 'disabled: true\n') },
      { name: 'reviewer', content: agentMd('reviewer') },
    ]);
    assert.deepStrictEqual(types, ['reviewer']);
  });

  it('excludes primary agents', () => {
    const types = deriveValidSubagentTypes([
      { name: 'coder', content: '---\ndescription: coder\nmode: primary\n---\n\nbody' },
    ]);
    assert.deepStrictEqual(types, []);
  });

  it('handles files without frontmatter', () => {
    assert.deepStrictEqual(
      deriveValidSubagentTypes([{ name: 'notes', content: 'no frontmatter' }]),
      [],
    );
  });

  it('treats case-insensitive booleans and inline comments correctly', () => {
    const types = deriveValidSubagentTypes([
      { name: 'legacy', content: agentMd('legacy', 'disabled: TRUE # retired\n') },
      { name: 'active', content: agentMd('active', 'disabled: false # keep\n') },
    ]);
    assert.deepStrictEqual(types, ['active']);
  });
});

describe('PlanEnforcer — loadValidSubagentTypes', () => {
  it('derives enabled subagents from the real agents directory', () => {
    const types = loadValidSubagentTypes(getAgentsDir());
    for (const expected of ['explore', 'refactor', 'researcher', 'reviewer']) {
      assert.ok(types.includes(expected), `expected "${expected}" to be a valid subagent`);
    }
    assert.ok(!types.includes('general'), 'disabled general must not be a valid subagent');
    assert.ok(!types.includes('coder'), 'primary coder must not be a valid subagent');
  });

  it('returns undefined when the agents directory is unreadable', () => {
    assert.strictEqual(
      loadValidSubagentTypes(path.join(__dirname, 'no-such-agents-dir')),
      undefined,
    );
  });

  it('returns undefined when the directory yields no subagent types', () => {
    withEmptyDir((dir) => {
      assert.strictEqual(loadValidSubagentTypes(dir), undefined);
    });
  });

  it('falls back to the default subagent list when derivation yields nothing', async () => {
    await withEmptyDirAsync(async (dir) => {
      const enforcer = PlanEnforcer({ validSubagentTypes: loadValidSubagentTypes(dir) });
      await expectDoesNotReject(enforcer, taskCall('explore'));
    });
  });
});

describe('PlanEnforcer — custom valid subagent list', () => {
  it('uses validSubagentTypes passed via options', async () => {
    await expectRejects(
      PlanEnforcer({ validSubagentTypes: ['explore'] }),
      taskCall('researcher'),
      /INVALID_SUBAGENT_TYPE/,
    );
  });
});

describe('PlanEnforcer — error-proof aliases and edge cases', () => {
  it('handles default_plan alias via baseTool stripping', async () => {
    const enforcer = PlanEnforcer();
    await expectDoesNotReject(
      enforcer,
      toolCall('default_plan', {
        planID: 'alias-test',
        todos: '- Coder: [scope:src/foo.js] alias task',
      }),
    );
    expectAllows(enforcer, toolCall('edit', { filePath: 'src/foo.js', planID: 'alias-test' }));
  });

  it('handles default.plan alias via baseTool stripping', async () => {
    const enforcer = PlanEnforcer();
    await expectDoesNotReject(
      enforcer,
      toolCall('default.plan', {
        planID: 'alias-dot',
        todos: '- Coder: [scope:src/foo.js] alias dot task',
      }),
    );
    expectAllows(enforcer, toolCall('edit', { filePath: 'src/foo.js', planID: 'alias-dot' }));
  });

  it('rejects short substring task_complete (<8 chars) to prevent false positives', async () => {
    const enforcer = PlanEnforcer();
    doPlan(
      enforcer,
      '- Coder: [scope:src/a.js] fix session tracking error proof (review)',
      't-edge',
    );
    // Short substring should not match (error-proof: requires >=8 and unique)
    const before = enforcer.getTaskStatus('t-edge').completed;
    const result = enforcer.completeTask('t-edge', 'fix');
    assert.strictEqual(result, false);
    assert.strictEqual(enforcer.getTaskStatus('t-edge').completed, before);
    // Exact match should succeed
    assert.ok(
      enforcer.completeTask(
        't-edge',
        'Coder: [scope:src/a.js] fix session tracking error proof (review)',
      ),
    );
  });

  it('allows shell/execute after plan even with cross-session planID', async () => {
    const enforcer = PlanEnforcer();
    doPlan(enforcer, '- Coder: [scope:src/a.js] shell task (review)', 'cross-sess');
    expectAllows(enforcer, toolCall('shell', { command: 'echo hi', planID: 'cross-sess' }));
    expectAllows(enforcer, toolCall('execute', { code: 'console.log(1)', planID: 'cross-sess' }));
  });

  it('allows diagnostic shell probes (ls/dir/pwd) without plan — rate-limited, echo blocked', async () => {
    const enforcer = PlanEnforcer();
    // echo now requires plan (blocked to prevent echo-spam loop)
    await expectRejects(enforcer, toolCall('shell', { command: 'echo test' }), /MISSING_PLAN/);
    await expectRejects(enforcer, toolCall('shell', { command: 'echo hi' }), /MISSING_PLAN/);
    expectAllows(enforcer, toolCall('shell', { command: 'ls' }));
    expectAllows(enforcer, toolCall('shell', { command: 'dir' }));
    expectAllows(enforcer, toolCall('shell', { command: 'pwd' }));
    await expectRejects(enforcer, toolCall('shell', { command: 'cat README.md' }), /MISSING_PLAN/);
    // Redirects are NOT diagnostic — must be blocked without plan
    await expectRejects(
      enforcer,
      toolCall('shell', { command: 'echo hi > file.txt' }),
      /MISSING_PLAN/,
    );
    await expectRejects(enforcer, toolCall('shell', { command: 'ls | grep foo' }), /MISSING_PLAN/);
    await expectRejects(
      enforcer,
      toolCall('shell', { command: 'echo hi; mkdir foo' }),
      /MISSING_PLAN/,
    );
    // Mutating shell still requires plan
    await expectRejects(enforcer, toolCall('shell', { command: 'mkdir foo' }), /MISSING_PLAN/);
    await expectRejects(
      enforcer,
      toolCall('shell', { command: 'node --check app.js' }),
      /MISSING_PLAN/,
    );
    // Rate-limit: 4th diagnostic probe without plan should be blocked
    await expectRejects(enforcer, toolCall('shell', { command: 'ls' }), /MISSING_PLAN/);
  });

  it('allows diagnostic shell probes even during pending review (rate-limited)', async () => {
    const enforcer = PlanEnforcer();
    setupPendingReview(enforcer, 't-probe');
    // echo is no longer diagnostic — blocked even during pending review
    await expectRejects(
      enforcer,
      toolCall('shell', { command: 'echo probe' }),
      /MISSING_PLAN|MISSING_REVIEW/,
    );
    expectAllows(enforcer, toolCall('shell', { command: 'ls' }));
    // Mutating shell still blocked by MISSING_REVIEW
    await expectRejects(
      enforcer,
      toolCall('shell', { command: 'mkdir foo', planID: 't-probe' }),
      /MISSING_REVIEW/,
    );
  });
});
