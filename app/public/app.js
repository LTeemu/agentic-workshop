const projectList = document.getElementById('project-list');
const placeholder = document.getElementById('placeholder');
const preview = document.getElementById('preview');
const runTestsBtn = document.getElementById('run-tests');
const previewFrame = document.getElementById('preview-frame');
const projectTypeEl = document.getElementById('project-type');
const projectUrlEl = document.getElementById('project-url');
const openTabBtn = document.getElementById('open-tab');
const autoStopCheckbox = document.getElementById('auto-stop');
const stopAllBtn = document.getElementById('stop-all');
const previewNotice = document.getElementById('preview-notice');
const previewNoticeText = document.getElementById('preview-notice-text');
const sidebar = document.getElementById('sidebar');
const sidebarToggle = document.getElementById('sidebar-toggle');
const sidebarCompactProjects = document.getElementById('sidebar-compact-projects');
const _WS = window.Workshop || {};
const _WSUtils = _WS.Utils || {};
const { normalizeProjectStatus, exitCodeToStatus, reconcileStatus } =
  _WSUtils.StatusUtils || window.StatusUtils;
const { stripAnsi, escapeHtml } = _WSUtils.FormatUtils || window.FormatUtils;

// Details panel
const detailsPanel = document.getElementById('details-panel');
const detailsTitle = document.getElementById('details-title');
const detailsClose = document.getElementById('details-close');
const detailsDescription = document.getElementById('details-description');
const detailsScriptsList = document.getElementById('details-scripts-list');
const detailsDepsList = document.getElementById('details-deps-list');
const detailsDevdepsList = document.getElementById('details-devdeps-list');

// Log/Terminal/Device panels are owned by panels/* — see Workshop.* namespace

let projects = [];
let projectStatuses = {}; // { projectName: 'stopped' | 'starting' | 'running' | 'error' }
var activeProject = null;
window.activeProject = activeProject; // { name, url, runType }
let autoStop = true;
let currentStatus = ''; // 'loading' | 'running' | 'stopped'
const testAllSummary = document.getElementById('test-all-summary');
const testAllResults = document.getElementById('test-all-results');
const testAllBtn = document.getElementById('test-all');

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  return res.json();
}

async function loadProjects() {
  let data;
  try {
    data = await api('/api/projects');
  } catch {
    return; // network failure — keep the last known list
  }
  if (!Array.isArray(data)) return; // failed response — keep the last known list
  projects = data;
  // Reconcile the dot-status map with the authoritative payload. Transient
  // alert states ('error', stale 'starting') resolve to gray once the server
  // confirms the project is stopped — so a crash or a failed start can't leave
  // a red dot forever (e.g. after a dashboard restart or a project with no
  // start method).
  const names = new Set(data.map((p) => p.name));
  for (const p of data) {
    const payload = p.status || (p.running ? 'running' : 'stopped');
    projectStatuses[p.name] = reconcileStatus(projectStatuses[p.name], payload);
  }
  // Drop entries for projects that no longer exist.
  for (const key of Object.keys(projectStatuses)) {
    if (!names.has(key)) delete projectStatuses[key];
  }
  renderProjectList();
}

// Red dots are a transient alert: a short while after an error, re-check the
// authoritative payload so the dot falls back to gray once the project is
// confirmed stopped (unless it is still running, e.g. a liveness timeout).
const ERROR_RESYNC_MS = 4000;
let errorResyncTimer = null;
let pageUnloading = false;
window.addEventListener('beforeunload', () => {
  pageUnloading = true;
});
window.addEventListener('pagehide', () => {
  pageUnloading = true;
});
window.addEventListener('pageshow', () => {
  pageUnloading = false;
});

function scheduleErrorResync() {
  clearTimeout(errorResyncTimer);
  if (pageUnloading) return; // don't fire a fetch against a tearing-down page
  errorResyncTimer = setTimeout(loadProjects, ERROR_RESYNC_MS);
}

/** CSS class for a project's status dot ('' = gray/stopped). */
function projectDotClass(name) {
  const s = projectStatuses[name];
  return s === 'running' || s === 'starting' || s === 'error' ? s : '';
}

/** Update a project's dot status and keep its `running` flag in sync. */
function setDotStatus(name, status) {
  const p = projects.find((x) => x.name === name);
  if (!p) return; // late SSE for a deleted project — don't resurrect its entry
  projectStatuses[name] = status;
  p.running = status === 'running';
  if (status === 'error') {
    scheduleErrorResync(); // auto-clear once stopped
  } else {
    clearTimeout(errorResyncTimer); // a newer state supersedes a pending resync
  }
}

/** Clear the preview iframe and its accent background (fresh chrome). */
function clearPreviewFrame() {
  previewFrame.src = '';
  previewFrame.style.background = '';
}

/** Clear the preview pane for a stopped/failed active project. */
function clearActivePreview(label, noticeText) {
  activeProject.url = null;
  window.activeProject = activeProject;
  openTabBtn.disabled = true;
  setStatus('stopped', label);
  projectUrlEl.textContent = '';
  clearPreviewFrame();
  if (noticeText) showNotice(noticeText);
}

/** Stop the active project if clicked; otherwise select (start) it. */
function handleProjectClick(p) {
  if (p.running && activeProject && activeProject.name === p.name) {
    stopProject(p.name);
  } else {
    selectProject(p.name);
  }
}

/** Delegates to Workshop.DetailsPanel — single source for open/close logic. */
function toggleProjectDetails(name) {
  const _DP = (window.Workshop && window.Workshop.DetailsPanel) || window.DetailsPanel;
  if (_DP && typeof _DP.toggleProjectDetails === 'function') return _DP.toggleProjectDetails(name);
}

async function loadActive() {
  let data;
  try {
    data = await api('/api/active');
  } catch {
    showPlaceholder();
    return;
  }
  if (!data || typeof data !== 'object') {
    showPlaceholder();
    return;
  }
  if (data.active) {
    activeProject = window.activeProject = data.active;
    selectProject(activeProject.name, false);
  } else if (data.file) {
    const projectName = String(data.file).replace('projects/', '');
    if (projectName) {
      selectProject(projectName, true);
    } else {
      showPlaceholder();
    }
  } else {
    showPlaceholder();
  }
}

function renderProjectList() {
  projectList.innerHTML = '';
  projects.sort((a, b) => a.name.localeCompare(b.name));
  let anyRunning = false;
  projects.forEach((p) => {
    if (p.running) anyRunning = true;
    const item = document.createElement('div');
    item.className =
      'project-item' + (activeProject && activeProject.name === p.name ? ' active' : '');
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    const dotClass = projectDotClass(p.name);
    const typeLabel = `<span class="run-type">${p.runType || p.type || '—'}</span>`;
    item.innerHTML = `<span class="dot ${dotClass}"></span><span class="project-name">${p.name}</span>${typeLabel}<div class="project-item-actions"><button class="details-btn" data-name="${p.name}" title="Project details">&#8505;</button></div>`;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.project-item-actions')) return;
      handleProjectClick(p);
    });
    item.querySelector('.details-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      const _DP2 = (window.Workshop && window.Workshop.DetailsPanel) || window.DetailsPanel;
      _DP2.toggleProjectDetails(p.name);
    });
    projectList.appendChild(item);
  });
  // ── Compact sidebar dots ──
  sidebarCompactProjects.innerHTML = '';
  projects.forEach((p) => {
    const el = document.createElement('div');
    const dotClass = projectDotClass(p.name);
    el.className = 'compact-project' + (dotClass ? ` ${dotClass}` : '');
    el.title = `${p.name}  (${p.runType || p.type || '—'})`;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `${p.name} — open project`);
    const abbr = (() => {
      const parts = p.name.split(/[-_]/).filter(Boolean);
      return parts
        .map((s) => s[0].toUpperCase())
        .join('')
        .slice(0, 3);
    })();
    const abbrHtml = abbr
      .split('')
      .map((c) => `<span>${c}</span>`)
      .join('');
    el.innerHTML = `<span class="dot ${dotClass}"></span><span class="compact-id" aria-hidden="true">${abbrHtml}</span>`;
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      handleProjectClick(p);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleProjectClick(p);
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        showCompactSideMenu(p, el, true);
      } else if (e.key === 'Tab' && e.shiftKey) {
        // Shift+Tab from row → previous row's i button
        const compactProjects = [...document.querySelectorAll('.compact-project')];
        const idx = compactProjects.indexOf(el);
        if (idx > 0) {
          e.preventDefault();
          const prevEl = compactProjects[idx - 1];
          const prevProject = projects[idx - 1];
          if (prevEl && prevProject) {
            showCompactSideMenu(prevProject, prevEl, true);
          }
        } else {
          hideCompactSideMenu();
        }
      }
    });
    // Wrapper side-menu (outside overflow) — show "i" on hover or focus
    el.addEventListener('mouseenter', () => showCompactSideMenu(p, el));
    el.addEventListener('focus', () => showCompactSideMenu(p, el));
    el.addEventListener('mousemove', () => {
      if (compactSideMenu && !compactSideMenu.classList.contains('hidden'))
        positionCompactSideMenu(el);
    });
    el.addEventListener('blur', (e) => {
      const to = e.relatedTarget;
      if (to && (el.contains(to) || (compactSideMenu && compactSideMenu.contains(to)))) return;
      setTimeout(() => {
        const active = document.activeElement;
        if (
          !active ||
          (!el.contains(active) && !(compactSideMenu && compactSideMenu.contains(active)))
        )
          hideCompactSideMenu();
      }, 10);
    });
    sidebarCompactProjects.appendChild(el);
  });

  stopAllBtn.disabled = !anyRunning;
  compactStopAll.disabled = stopAllBtn.disabled;
  compactTestAll.disabled = testAllBtn.disabled;
  scheduleEdgesRefresh();
}

function updateScrollEdges(el) {
  if (!el) return;
  if (el.clientHeight < 1) {
    el.classList.remove('edge-top', 'edge-bottom');
    return;
  }
  const canScroll = el.scrollHeight > el.clientHeight + 2;
  el.classList.toggle('edge-top', canScroll && el.scrollTop > 2);
  el.classList.toggle(
    'edge-bottom',
    canScroll && el.scrollTop < el.scrollHeight - el.clientHeight - 2,
  );
}
function updateCompactEdges() {
  updateScrollEdges(document.getElementById('sidebar-compact-projects'));
}
document.getElementById('sidebar-compact-projects')?.addEventListener('scroll', updateCompactEdges);
window.addEventListener('resize', updateCompactEdges);

function updateProjectListEdges() {
  updateScrollEdges(document.getElementById('project-list'));
}
document.getElementById('project-list')?.addEventListener('scroll', updateProjectListEdges);
window.addEventListener('resize', updateProjectListEdges);

function refreshAllEdges() {
  updateProjectListEdges();
  updateCompactEdges();
}
// Re-evaluate after layout (rAF) so clientHeight is accurate after flex/visibility changes
let _edgesRaf = 0;
function scheduleEdgesRefresh() {
  cancelAnimationFrame(_edgesRaf);
  _edgesRaf = requestAnimationFrame(() => {
    refreshAllEdges();
    // second frame catches transitioned height when sidebar collapses/expands
    requestAnimationFrame(refreshAllEdges);
  });
}
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(scheduleEdgesRefresh);
  const pl = document.getElementById('project-list');
  const cp = document.getElementById('sidebar-compact-projects');
  if (pl) ro.observe(pl);
  if (cp) ro.observe(cp);
  const sc = document.getElementById('sidebar-compact');
  const sb = document.getElementById('sidebar');
  if (sc) ro.observe(sc);
  if (sb) ro.observe(sb);
}

// ── Compact side-menu: wrapper outside overflow-hidden sidebar ──
const compactSideMenu = document.getElementById('compact-side-menu');
const compactSideMenuBtn = document.getElementById('compact-side-menu-btn');
let compactSideMenuProject = null;

function positionCompactSideMenu(anchorEl) {
  if (!compactSideMenu) return;
  const wrapper = document.getElementById('sidebar-wrapper');
  if (!wrapper) return;
  const wrapperRect = wrapper.getBoundingClientRect();
  const rect = anchorEl.getBoundingClientRect();
  // Flush, same height as row so no vertical gap
  const top = rect.top - wrapperRect.top;
  compactSideMenu.style.top = `${top}px`;
  compactSideMenu.style.height = `${rect.height}px`;
}

function showCompactSideMenu(project, anchorEl, shouldFocus) {
  const sidebar = document.getElementById('sidebar');
  const isCollapsed =
    document.documentElement.classList.contains('sidebar-collapsed') ||
    (sidebar && sidebar.classList.contains('collapsed'));
  if (!isCollapsed || !compactSideMenu || !compactSideMenuBtn) return;
  cancelCompactSideMenuHide();
  compactSideMenuProject = project.name;
  compactSideMenuBtn.dataset.name = project.name;
  compactSideMenuBtn.title = 'Project details';
  positionCompactSideMenu(anchorEl);
  compactSideMenu.classList.remove('hidden');
  if (shouldFocus) compactSideMenuBtn.focus();
}

let compactSideMenuHideTimer = null;
function cancelCompactSideMenuHide() {
  clearTimeout(compactSideMenuHideTimer);
}
function scheduleCompactSideMenuHide(delay = 130) {
  clearTimeout(compactSideMenuHideTimer);
  compactSideMenuHideTimer = setTimeout(hideCompactSideMenu, delay);
}
function hideCompactSideMenu() {
  if (!compactSideMenu) return;
  clearTimeout(compactSideMenuHideTimer);
  compactSideMenu.classList.add('hidden');
  compactSideMenuProject = null;
}

if (compactSideMenuBtn) {
  compactSideMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (compactSideMenuProject) {
      const _DP3 = (window.Workshop && window.Workshop.DetailsPanel) || window.DetailsPanel;
      _DP3.toggleProjectDetails(compactSideMenuProject);
    }
  });
  compactSideMenuBtn.addEventListener('focus', () => {
    if (compactSideMenuProject) compactSideMenu.classList.remove('hidden');
  });
  compactSideMenuBtn.addEventListener('blur', (e) => {
    const to = e.relatedTarget;
    if (to && compactSideMenu && compactSideMenu.contains(to)) return;
    setTimeout(() => {
      const active = document.activeElement;
      if (
        !active ||
        (!active.closest('.compact-project') &&
          !(compactSideMenu && compactSideMenu.contains(active)))
      )
        hideCompactSideMenu();
    }, 10);
  });
  compactSideMenuBtn.addEventListener('keydown', (e) => {
    if (!compactSideMenuProject) return;
    const projects = [...document.querySelectorAll('.compact-project')];
    const currentIdx = projects.findIndex((el) =>
      el.title.startsWith(compactSideMenuProject + ' '),
    );
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      if (currentIdx >= 0) projects[currentIdx].focus();
    } else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const next = projects[currentIdx + 1];
      if (next) {
        hideCompactSideMenu();
        next.focus(); // focus handler will show this row's side-menu
      } else {
        hideCompactSideMenu();
        const firstCtrl =
          document.getElementById('compact-auto-stop-input') ||
          document.querySelector(
            '#sidebar-compact-controls button, #sidebar-compact-controls input',
          );
        if (firstCtrl) firstCtrl.focus();
      }
    }
  });
}

// Keep menu from flickering when moving from a row over the scrollbar gap
// to the side menu. Instead of an invisible bridge overlay (which blocks
// scrollbar hover/thumbs), use a short delayed hide so the brief gap
// over the scrollbar doesn't hide the menu. Scrollbar remains fully
// interactive — hover highlights, click/drag still hit the native scrollbar.
const sidebarWrapper = document.getElementById('sidebar-wrapper');
if (sidebarWrapper && compactSideMenu) {
  sidebarWrapper.addEventListener('mouseleave', (e) => {
    const to = e.relatedTarget;
    if (to && (sidebarWrapper.contains(to) || compactSideMenu.contains(to))) return;
    hideCompactSideMenu();
  });
  compactSideMenu.addEventListener('mouseleave', (e) => {
    const to = e.relatedTarget;
    if (to && (sidebarWrapper.contains(to) || compactSideMenu.contains(to))) return;
    scheduleCompactSideMenuHide(80);
  });
  compactSideMenu.addEventListener('mouseenter', () => {
    cancelCompactSideMenuHide();
    if (compactSideMenuProject) compactSideMenu.classList.remove('hidden');
  });
}

if (sidebarWrapper) {
  sidebarWrapper.addEventListener('mousemove', (e) => {
    const overRow = !!e.target.closest('.compact-project');
    const overMenu = !!e.target.closest('#compact-side-menu');
    if (overRow || overMenu) {
      cancelCompactSideMenuHide();
      return;
    }
    // Over scrollbar gutter or other dead zone inside the scroll container:
    // don't hide immediately — give the pointer time to reach the side menu.
    const overScrollArea = !!e.target.closest('#sidebar-compact-projects');
    if (overScrollArea) {
      scheduleCompactSideMenuHide(180);
      return;
    }
    hideCompactSideMenu();
  });
}

// ── Panel Tabs ──
// Delegated to panels/log-panel.js and panels/terminal.js.
// Keep a thin shim for code that still calls setPanelTab directly
// (e.g. restore of saved state). The canonical implementation lives
// in Workshop.LogPanel — this wrapper avoids a ReferenceError when
// app.js is loaded after the panel modules.
function setPanelTab(tab) {
  const _LP = (window.Workshop && window.Workshop.LogPanel) || window.LogPanel;
  if (_LP && typeof _LP.showLogPanel === 'function') {
    // LogPanel.setPanelTab handles tab activation, panel expansion,
    // persistence and terminal init via workshop:panel-tab event.
    // Reuse it if available; fallback to manual activation below.
    const hasPanelTab = typeof _LP.setPanelTab === 'function';
    if (hasPanelTab) return _LP.setPanelTab(tab);
  }
  // Fallback: minimal activation if LogPanel not yet ready.
  for (const btn of document.querySelectorAll('.panel-tab')) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  const lp = document.getElementById('log-panel');
  const tt = document.getElementById('terminal-tab');
  if (lp) lp.classList.toggle('terminal-active', tab === 'terminal');
  if (tt) tt.classList.toggle('hidden', tab !== 'terminal');
  try {
    localStorage.setItem('workshop-log-tab', tab);
    localStorage.setItem('workshop-log-visible', '1');
  } catch {}
  const _LP2 = (window.Workshop && window.Workshop.LogPanel) || window.LogPanel;
  if (_LP2 && typeof _LP2.showLogPanel === 'function') {
    try {
      _LP2.showLogPanel();
    } catch {}
  }
  if (tab === 'terminal')
    window.dispatchEvent(new CustomEvent('workshop:panel-tab', { detail: 'terminal' }));
}

// Terminal is owned by panels/terminal.js — delegated via Workshop.Terminal
// (pageUnloading guards, SSE stream, PTY lifecycle all live there). No duplicate
// client state in app.js.

// Projects report their accent via postMessage (the preview iframe is
// cross-origin, so we can't read it). The iframe element paints it while
// the frame is cleared mid-navigation — otherwise the dark default would
// blink black between a project's cover transition and the next page.
window.addEventListener('message', (e) => {
  if (e.source !== previewFrame.contentWindow) return;
  const data = e.data || {};
  if (data.type === 'workshop-preview-accent' && typeof data.accent === 'string' && data.accent) {
    previewFrame.style.background = data.accent;
  }
});

async function selectProject(name, start = true) {
  // Clicking the already-running project — just reload the iframe
  if (start && activeProject && activeProject.name === name && activeProject.url) {
    previewFrame.src = activeProject.url;
    renderProjectList();
    return;
  }

  const prevActiveName = activeProject ? activeProject.name : null;
  activeProject = window.activeProject = { name, url: null, runType: null };
  renderProjectList();
  openTabBtn.disabled = true;

  projectTypeEl.textContent = '';
  setStatus('loading', 'starting...');
  setDotStatus(name, 'starting'); // yellow dot — start attempt in flight
  renderProjectList(); // paint yellow before the API round-trip completes
  placeholder.classList.add('hidden');
  preview.classList.remove('hidden');
  projectUrlEl.textContent = '';
  clearPreviewFrame(); // Clear old project content immediately

  // The server's autoStop stops only the previously-active project; background
  // projects keep running, so don't gray out the whole list.
  const clearPrevActive = () => {
    if (autoStop && prevActiveName && prevActiveName !== name) {
      setDotStatus(prevActiveName, 'stopped');
    }
  };

  if (start) {
    let result;
    try {
      result = await api(`/api/projects/${name}/select?autoStop=${autoStop}`, {
        method: 'POST',
      });
    } catch {
      setDotStatus(name, 'stopped');
      showNotice('Could not reach the dashboard server');
      return;
    }
    clearPrevActive();
    applySelectResult(name, result);
  } else {
    let status;
    try {
      status = await api(`/api/projects/${name}/status`);
    } catch {
      setDotStatus(name, 'stopped');
      showNotice('Could not reach the dashboard server');
      return;
    }
    clearPrevActive();
    if (status.running) {
      setDotStatus(name, 'running'); // green dot
      activeProject.url = status.url;
      window.activeProject = activeProject;
      activeProject.runType = status.runType;
      projectUrlEl.textContent = status.url;
      projectTypeEl.textContent = status.runType || '';
      setStatus('running', 'running');
      previewFrame.src = status.url;
      openTabBtn.disabled = false;
    } else {
      selectProject(name, true);
      return;
    }
  }
  renderProjectList();
}

/** Apply the /select response: update dot state and preview wiring. */
function applySelectResult(name, result) {
  if (result.url) {
    // Green only once the process is confirmed; still spawning → keep yellow
    // until the SSE project-status 'running' broadcast flips it.
    setDotStatus(name, result.starting ? 'starting' : 'running');
    const p = projects.find((x) => x.name === name);
    if (p) p.runType = result.runType;
    activeProject.url = result.url;
    activeProject.runType = result.runType;
    projectUrlEl.textContent = result.url;
    projectTypeEl.textContent = result.runType || '';
    openTabBtn.disabled = false;

    if (result.starting) {
      // Server assigned a URL but liveness hasn't passed yet — don't navigate
      // the iframe now or the user sees "localhost refused to connect" for
      // ~5s before the process is listening. Keep the friendly starting
      // overlay and let the SSE `project-status:running` trigger the real
      // navigation (which also handles the retry if a previous nav errored).
      setStatus('loading', 'starting...');
      previewNoticeText.textContent = 'starting...';
      previewNotice.classList.remove('hidden');
      previewFrame.classList.add('hidden');
      clearPreviewFrame();
    } else {
      setStatus('running', 'running');
      hideNotice();
      previewFrame.src = result.url;
    }
  } else if (result.starting) {
    // Already being started (e.g. by the auto-start path on boot).
    // Keep 'loading' / 'starting...' and wait for SSE events.
    setStatus('loading', 'starting...');
    previewNoticeText.textContent = 'starting...';
    previewNotice.classList.remove('hidden');
    previewFrame.classList.add('hidden');
  } else {
    setStatus('stopped', result.error || 'stopped');
    // A failure before anything spawned (no start method, install/build
    // error) never produced a process — keep the dot gray; the notice
    // explains why. Only real start attempts show a transient red, driven by
    // project-exit / project-status SSE events that always follow a yellow.
    setDotStatus(name, result.neverStarted ? 'stopped' : 'error');
    activeProject.url = null;
    window.activeProject = activeProject;
    openTabBtn.disabled = true;
    clearPreviewFrame();
    showNotice(result.error || 'This project cannot be started');
  }
}

async function stopProject(name) {
  let result;
  try {
    result = await api(`/api/projects/${name}/stop`, { method: 'POST' });
  } catch {
    showNotice('Could not reach the dashboard server');
    return;
  }
  if (result && result.stopped) {
    if (activeProject && activeProject.name === name) {
      clearActivePreview('stopped', 'stopped');
    }
    setDotStatus(name, 'stopped'); // gray dot
    renderProjectList();
  }
}

function renderTestResults(results, title) {
  document.querySelector('#test-all-header h3').textContent = title;
  let html = '';
  let passedCount = 0;
  let failedCount = 0;

  if (results && results.length > 0) {
    for (const r of results) {
      const isPass = r.passed;
      if (isPass) passedCount++;
      else failedCount++;

      const out = (r.output || [])
        .filter(
          (l) =>
            !l.includes('Tests passed') &&
            !l.includes('Tests failed') &&
            !l.includes('Running tests') &&
            !l.includes('Running:'),
        )
        .join('\n');

      const hasOutput = !!out;
      const rowClasses = ['test-all-row', isPass ? 'pass' : 'fail'];
      if (hasOutput) rowClasses.push('expandable');
      html += `<div class="${rowClasses.join(' ')}"${hasOutput ? ` onclick="var o=this.querySelector('.test-all-output'),a=this.querySelector('.test-all-arrow');a.textContent=o.classList.toggle('hidden')?'▼':'▲'"` : ''}>`;
      html += `<span class="test-all-icon">${isPass ? '✓' : '✗'}</span>`;
      html += `<span class="test-all-name">${r.project}</span>`;
      html += `<span class="test-all-status ${isPass ? 'pass' : 'fail'}">${isPass ? 'passed' : r.error || 'failed'}</span>`;
      if (hasOutput) {
        html += `<span class="test-all-arrow">${isPass ? '▼' : '▲'}</span>`;
        html += `<pre class="test-all-output${isPass ? ' hidden' : ''}">${escapeHtml(stripAnsi(out))}</pre>`;
      }
      html += `</div>`;
    }
    html += `<p style="margin-top:12px;">${passedCount} passed, ${failedCount} failed, ${results.length} total</p>`;
  } else {
    html = '<p>No test results.</p>';
  }

  testAllResults.innerHTML = html;
  testAllSummary.classList.remove('hidden');
}

async function runTests(name) {
  if (runTestsBtn) {
    runTestsBtn.disabled = true;
    runTestsBtn.textContent = 'Running...';
  }
  let result;
  try {
    result = await api(`/api/projects/${name}/test`, { method: 'POST' });
  } catch {
    if (runTestsBtn) {
      runTestsBtn.textContent = 'Tests Failed';
    }
    renderTestResults(
      [{ project: name, passed: false, error: 'Could not reach the dashboard server', output: [] }],
      `Tests: ${name}`,
    );
    setTimeout(() => {
      if (runTestsBtn) {
        runTestsBtn.disabled = false;
        runTestsBtn.textContent = 'Run Tests';
      }
    }, 3000);
    return;
  }

  const results = [
    {
      project: name,
      passed: result.passed,
      error: result.error,
      output: result.output || [],
    },
  ];
  renderTestResults(results, `Tests: ${name}`);

  if (runTestsBtn) {
    if (result.passed) {
      runTestsBtn.textContent = 'Tests Passed';
    } else {
      runTestsBtn.textContent = 'Tests Failed';
    }
  }

  setTimeout(() => {
    if (runTestsBtn) {
      runTestsBtn.disabled = false;
      runTestsBtn.textContent = 'Run Tests';
    }
  }, 3000);
}

async function testAll() {
  if (testAllBtn) {
    testAllBtn.disabled = true;
    testAllBtn.textContent = 'Running...';
  }
  if (compactTestAll) compactTestAll.disabled = true;
  if (testAllSummary) testAllSummary.classList.remove('hidden');
  const hdr = document.querySelector('#test-all-header h3');
  if (hdr) hdr.textContent = 'Test All';
  if (testAllResults) testAllResults.innerHTML = 'Running tests for all projects...';

  let result;
  try {
    result = await api('/api/projects/test-all', { method: 'POST' });
  } catch {
    if (testAllResults) testAllResults.innerHTML = '<p>Could not reach the dashboard server</p>';
    if (testAllBtn) {
      testAllBtn.disabled = false;
      testAllBtn.textContent = 'Test All';
    }
    if (compactTestAll) compactTestAll.disabled = false;
    return;
  }

  renderTestResults(result.results || [], 'Test All');

  if (testAllBtn) {
    testAllBtn.disabled = false;
    testAllBtn.textContent = 'Test All';
  }
  if (compactTestAll) compactTestAll.disabled = false;
}

async function stopAll() {
  let result;
  try {
    result = await api('/api/projects/stop-all', { method: 'POST' });
  } catch {
    showNotice('Could not reach the dashboard server');
    return;
  }
  if (result && result.stopped) {
    // Clear active if it was among stopped projects
    if (activeProject) {
      const wasStopped = result.stopped.includes(activeProject.name);
      if (wasStopped) {
        clearActivePreview('stopped'); // no notice — matches the pre-existing UX
      }
    }
    projects.forEach((p) => {
      if (result.stopped.includes(p.name)) setDotStatus(p.name, 'stopped');
    });
    renderProjectList();
  }
}

function setStatus(className, label) {
  currentStatus = className;
}

function showNotice(text) {
  previewNoticeText.textContent = text;
  previewNotice.classList.remove('hidden');
  previewFrame.classList.add('hidden');
}

function hideNotice() {
  previewNotice.classList.add('hidden');
  previewFrame.classList.remove('hidden');
}

function showPlaceholder() {
  placeholder.classList.remove('hidden');
  preview.classList.add('hidden');
  renderProjectList();
}

openTabBtn?.addEventListener('click', () => {
  if (activeProject && activeProject.url) {
    window.open(activeProject.url, '_blank');
  }
});

runTestsBtn?.addEventListener('click', () => {
  if (activeProject && activeProject.name) {
    runTests(activeProject.name);
  }
});

testAllBtn?.addEventListener('click', testAll);

stopAllBtn?.addEventListener('click', async () => {
  const runningCount = projects.filter((p) => p.running).length;
  if (runningCount === 0) return;
  await stopAll();
  // Also stop the focused project
  if (activeProject && activeProject.url) {
    await stopProject(activeProject.name);
  }
});

autoStopCheckbox?.addEventListener('change', () => {
  autoStop = autoStopCheckbox.checked;
  if (autoStop) {
    // Stop all background projects — keep only the active one
    stopAll();
  }
});

// ── SSE Event Handling ──

const evtSource = new EventSource('/api/events');
evtSource.onmessage = (e) => {
  let data;
  try {
    data = JSON.parse(e.data);
  } catch {
    return;
  }
  if (!data || typeof data.type !== 'string') return;

  switch (data.type) {
    case 'connected':
      // Resync dot states after an SSE reconnect (or dashboard restart).
      loadProjects();
      break;

    case 'project-list-change':
      loadProjects();
      break;

    case 'file-change': {
      if (!activeProject || !activeProject.url) break;
      if (data.project && data.project !== activeProject.name) {
        // Background project — trigger its build quietly, don't touch preview.
        fetch(`/api/projects/${encodeURIComponent(data.project)}/build`, { method: 'POST' }).catch(
          () => {},
        );
        break;
      }
      // Active project file changed — dev servers (vite/next) handle HMR themselves.
      // Only hard-reload for static projects. For npm/node dev servers, skip the
      // full iframe reload (it restarts LoadingScreen) and let HMR update in place.
      const isStatic = activeProject.runType === 'static';
      if (!isStatic) {
        console.log(
          '[file-change] HMR/dev project — skipping hard iframe reload for',
          data.project,
        );
        // No build needed for HMR — vite/next watch themselves. The dedicated
        // handleProjectBuild now returns {skipped:true} for these, but we can
        // avoid the request entirely to reduce churn.
        break;
      }
      (async () => {
        const name = activeProject.name;
        try {
          await fetch(`/api/projects/${encodeURIComponent(name)}/build`, { method: 'POST' });
        } catch {}
        const t = Date.now();
        const next = activeProject.url + (activeProject.url.includes('?') ? '&' : '?') + '_t=' + t;
        if (previewFrame.src === next) return;
        console.log('[file-change] hard reload', next);
        previewFrame.src = next;
      })();
      break;
    }

    case 'project-status': {
      // Update the status dot for every project, not just the active one.
      setDotStatus(
        data.project,
        normalizeProjectStatus(data.status, projectStatuses[data.project]),
      );
      if (activeProject && activeProject.name === data.project) {
        if (data.status === 'running') {
          setStatus('running', 'running');
          projectUrlEl.textContent = data.url;
          // Keep activeProject.url in sync for reload-on-retry paths (e.g. HMR)
          activeProject.url = data.url;
          window.activeProject = activeProject;
          // Navigate the iframe to the live URL. The previous `starting` overlay
          // left the frame hidden/cleared, and an earlier premature nav would have
          // left an ERR_CONNECTION_REFUSED error page behind — both need a real
          // navigation even if cur and next look like the "same page".
          const cur = previewFrame.src || '';
          const next = data.url || '';
          const wasHidden =
            previewFrame.classList.contains('hidden') ||
            previewNotice.classList.contains('hidden') === false;
          let samePage = false;
          try {
            const curU = new URL(cur, window.location.origin);
            const nextU = new URL(next, window.location.origin);
            // Same origin+pathname = same page (ignore search/hash/_t)
            samePage = curU.origin === nextU.origin && curU.pathname === nextU.pathname;
          } catch {
            samePage = cur.replace(/([?&])_t=\d+/, '') === next.replace(/([?&])_t=\d+/, '');
          }
          const shouldNavigate = wasHidden || !samePage || cur !== next;
          if (shouldNavigate) {
            console.log('[project-status] navigating iframe to', next);
            hideNotice();
            previewFrame.src = next;
          } else {
            console.log('[project-status] skip reload — already at', next);
            hideNotice();
          }
        } else if (data.status === 'timeout') {
          clearActivePreview('not responding', 'not responding');
        }
      }
      renderProjectList();
      break;
    }

    case 'log': {
      // Buffer all log types for the log panel — guard against malformed payloads
      // and against a not-yet-ready LogPanel (e.g. if its script failed to load).
      const lines = Array.isArray(data.lines) ? data.lines : null;
      if (lines && data.project && typeof data.stream === 'string') {
        const _WLP = (window.Workshop && window.Workshop.LogPanel) || window.LogPanel;
        if (_WLP && typeof _WLP.appendLogLines === 'function') {
          try {
            _WLP.appendLogLines(data.project, data.stream, lines);
          } catch {}
        } else if (window._logPanel && typeof window._logPanel.appendLogLines === 'function') {
          try {
            window._logPanel.appendLogLines(data.project, data.stream, lines);
          } catch {}
        }
      }

      // Show system log lines as real-time progress during startup.
      // Display them prominently in the notice area (large centered overlay)
      // and also in the compact status badge.
      if (
        activeProject &&
        activeProject.name === data.project &&
        data.stream === 'system' &&
        lines
      ) {
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          if (currentStatus !== 'running' && currentStatus !== 'stopped') {
            // Show progress in the large central notice area during startup
            if (previewNoticeText) previewNoticeText.textContent = lastLine;
            if (previewNotice) previewNotice.classList.remove('hidden');
            if (previewFrame) previewFrame.classList.add('hidden');
          }
        }
      }
      break;
    }

    case 'project-exit': {
      // Non-zero exit / failed-to-start → error (red); clean stop → gray.
      // Pre-spawn failures (no start method, install/build errors) never
      // broadcast here — the server sends a clean project-status 'stopped'
      // instead, so those dots stay gray.
      setDotStatus(data.project, exitCodeToStatus(data.code));
      if (activeProject && activeProject.name === data.project) {
        const label =
          data.code === -1
            ? 'failed to start'
            : data.code === 'stopped'
              ? 'stopped'
              : data.code === 0
                ? 'stopped (exit 0)'
                : `exited (${data.code})`;
        clearActivePreview(label, label);
      }
      renderProjectList();
      break;
    }
  }
};

// Dismiss test-all modal on background click, close button, or Escape
testAllSummary?.addEventListener('click', (e) => {
  if (e.target === testAllSummary) testAllSummary.classList.add('hidden');
});
document.getElementById('test-all-close')?.addEventListener('click', () => {
  testAllSummary?.classList.add('hidden');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') testAllSummary?.classList.add('hidden');
});

loadProjects();
loadActive();

// ── Compact controls ──

const compactAutoStopInput = document.getElementById('compact-auto-stop-input');
const compactStopAll = document.getElementById('compact-stop-all');
const compactTestAll = document.getElementById('compact-test-all');

if (compactAutoStopInput) {
  compactAutoStopInput.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey) {
      const compactProjects = [...document.querySelectorAll('.compact-project')];
      if (compactProjects.length > 0) {
        e.preventDefault();
        const lastIdx = compactProjects.length - 1;
        const lastEl = compactProjects[lastIdx];
        const lastProject = projects[lastIdx];
        if (lastEl && lastProject) {
          showCompactSideMenu(lastProject, lastEl, true);
        }
      }
    }
  });
}

// Sync compact auto-stop with main auto-stop
compactAutoStopInput?.addEventListener('change', () => {
  if (autoStopCheckbox) autoStopCheckbox.checked = compactAutoStopInput.checked;
  autoStopCheckbox?.dispatchEvent(new Event('change'));
});
autoStopCheckbox?.addEventListener('change', () => {
  if (compactAutoStopInput) compactAutoStopInput.checked = autoStopCheckbox.checked;
});

// Wire compact buttons to main handlers
compactStopAll?.addEventListener('click', () => stopAllBtn?.click());
compactTestAll?.addEventListener('click', () => testAllBtn?.click());

// Compact buttons start disabled until first render
if (compactStopAll) compactStopAll.disabled = true;
if (compactTestAll) compactTestAll.disabled = true;

// Sidebar collapse toggle with localStorage persistence
// html.sidebar-collapsed is set in <head> before first paint so collapsed width
// is already correct — here we just sync the #sidebar class for its inner rules.
if (sidebar && sidebarToggle) {
  const saved = localStorage.getItem('workshop-sidebar-collapsed');
  if (saved === 'true') {
    sidebar.classList.add('collapsed');
    document.documentElement.classList.add('sidebar-collapsed');
    sidebarToggle.setAttribute('aria-label', 'Expand sidebar');
  }
  sidebarToggle.addEventListener('click', () => {
    const isCollapsed = sidebar.classList.toggle('collapsed');
    document.documentElement.classList.toggle('sidebar-collapsed', isCollapsed);
    sidebarToggle.setAttribute('aria-label', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
    localStorage.setItem('workshop-sidebar-collapsed', isCollapsed);
    scheduleEdgesRefresh();
    setTimeout(scheduleEdgesRefresh, 220);
  });
}

// Panel state is restored by panels/log-panel.js — no duplicate restore here.
// Device emulation is owned by panels/device-view.js — delegated via Workshop.DeviceView

// All saved-state restores have run; allow transitions again for user actions.
document.documentElement.classList.remove('startup');
