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
const sidebarCompact = document.getElementById('sidebar-compact');
const sidebarCompactProjects = document.getElementById('sidebar-compact-projects');
const { normalizeProjectStatus, exitCodeToStatus, reconcileStatus } = window.StatusUtils;
const { stripAnsi, escapeHtml } = window.FormatUtils;

// Details panel
const detailsPanel = document.getElementById('details-panel');
const detailsTitle = document.getElementById('details-title');
const detailsClose = document.getElementById('details-close');
const detailsDescription = document.getElementById('details-description');
const detailsScriptsList = document.getElementById('details-scripts-list');
const detailsDepsList = document.getElementById('details-deps-list');
const detailsDevdepsList = document.getElementById('details-devdeps-list');

// Log panel
const logPanel = document.getElementById('log-panel');
const logOutput = document.getElementById('log-output');
const logFilter = document.getElementById('log-filter');
const logAutoScroll = document.getElementById('log-auto-scroll');
const logClear = document.getElementById('log-clear');
const logToggle = document.getElementById('log-toggle');
const resizeHandle = document.querySelector('.resize-handle');
const LOG_HEIGHT_KEY = 'workshop-log-height';
const LOG_VISIBLE_KEY = 'workshop-log-visible';
const LOG_TAB_KEY = 'workshop-log-tab';
const TERMINAL_ID_KEY = 'workshop-terminal-id'; // live session reused across refreshes
const LOG_MIN_HEIGHT = 180;
// Must match the panel animation durations in style.css (`transition: height 0.2s ease`,
// `slideIn/slideOut 0.2s`). Used to apply the collapsed/hidden class after the CSS
// animation finishes.
const PANEL_ANIMATION_MS = 200;

// Panel tabs
const panelTabs = document.getElementById('panel-tabs');

// Terminal tab
const terminalTab = document.getElementById('terminal-tab');
const terminalContainer = document.getElementById('terminal-container');
const terminalOpenCodeBtn = document.getElementById('terminal-opencode');
const logPanelHeader = document.getElementById('log-panel-header');

let projects = [];
let projectStatuses = {}; // { projectName: 'stopped' | 'starting' | 'running' | 'error' }
var activeProject = null;
window.activeProject = activeProject; // { name, url, runType }
let autoStop = true;
let logBuffers = {}; // { projectName: [{ ts, stream, line }] }
let logVisible = false;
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

/** Open the details panel, or close it when re-clicking the same project. */
function toggleProjectDetails(name) {
  const panelHidden = detailsPanel.classList.contains('hidden');
  const sameProject = detailsTitle.dataset.project === name;
  if (!panelHidden && sameProject) {
    window.DetailsPanel.closeDetails();
  } else {
    window.DetailsPanel.showDetails(name);
  }
}

async function loadActive() {
  const data = await api('/api/active');
  if (data.active) {
    activeProject = window.activeProject = data.active;
    selectProject(activeProject.name, false);
  } else if (data.file) {
    const projectName = data.file.replace('projects/', '');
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
      window.DetailsPanel.toggleProjectDetails(p.name);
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

function updateCompactEdges() {
  const el = document.getElementById('sidebar-compact-projects');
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
document.getElementById('sidebar-compact-projects')?.addEventListener('scroll', updateCompactEdges);
window.addEventListener('resize', updateCompactEdges);

function updateProjectListEdges() {
  const el = document.getElementById('project-list');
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
  compactSideMenuProject = project.name;
  compactSideMenuBtn.dataset.name = project.name;
  positionCompactSideMenu(anchorEl);
  compactSideMenu.classList.remove('hidden');
  if (shouldFocus) compactSideMenuBtn.focus();
}

function hideCompactSideMenu() {
  if (!compactSideMenu) return;
  compactSideMenu.classList.add('hidden');
  compactSideMenuProject = null;
}

if (compactSideMenuBtn) {
  compactSideMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (compactSideMenuProject) window.DetailsPanel.toggleProjectDetails(compactSideMenuProject);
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

// Keep wrapper hover from hiding when moving between row and side-menu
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
    hideCompactSideMenu();
  });
  compactSideMenu.addEventListener('mouseenter', () => {
    if (compactSideMenuProject) compactSideMenu.classList.remove('hidden');
  });
}

// Hide when hovering wrapper but not a row or the side-menu itself
if (sidebarWrapper) {
  sidebarWrapper.addEventListener('mousemove', (e) => {
    const overRow = !!e.target.closest('.compact-project');
    const overMenu = !!e.target.closest('#compact-side-menu');
    if (!overRow && !overMenu) hideCompactSideMenu();
  });
}

// ── Panel Tabs ──
// Delegated to panels/log-panel.js and panels/terminal.js.
// Keep a thin shim for code that still calls setPanelTab directly
// (e.g. restore of saved state). The canonical implementation lives
// in window.LogPanel — this wrapper avoids a ReferenceError when
// app.js is loaded after the panel modules.
function setPanelTab(tab) {
  if (window.LogPanel && typeof window.LogPanel.showLogPanel === 'function') {
    // LogPanel.setPanelTab handles tab activation, panel expansion,
    // persistence and terminal init via workshop:panel-tab event.
    // Reuse it if available; fallback to manual activation below.
    const hasPanelTab = typeof window.LogPanel.setPanelTab === 'function';
    if (hasPanelTab) return window.LogPanel.setPanelTab(tab);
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
    localStorage.setItem(LOG_TAB_KEY, tab);
    localStorage.setItem(LOG_VISIBLE_KEY, '1');
  } catch {}
  if (window.LogPanel && typeof window.LogPanel.showLogPanel === 'function') {
    try {
      window.LogPanel.showLogPanel();
    } catch {}
  }
  if (tab === 'terminal')
    window.dispatchEvent(new CustomEvent('workshop:panel-tab', { detail: 'terminal' }));
}

// ── Terminal Tab (real shell, opencode2 shortcut) ──

let termInstance = null; // xterm Terminal
let termFit = null; // FitAddon
let terminalId = null;
let openCodeCommand = null; // shell command string that launches opencode2
let terminalStream = null; // EventSource
let terminalStarting = false;
let terminalSessionPending = false; // in-flight startTerminalSession guard
// Set while the page is being torn down (refresh/close/navigation). The browser
// aborts the SSE EventSource during teardown and fires `error` with readyState
// CLOSED; without this flag that abort would be mistaken for a lost session and
// wipe the persisted session id, spawning a fresh shell on the next page load.
// Both events are needed: `beforeunload` fires first in Chrome's teardown, with
// `pagehide` (and visibilitychange) arriving only after the stream error.
let pageUnloading = false;
window.addEventListener('beforeunload', () => {
  pageUnloading = true;
});
window.addEventListener('pagehide', () => {
  pageUnloading = true;
});
// Back/forward cache restore re-runs this page without a fresh document: the
// old document's stream may have been torn down while the flag was set, so
// re-enable recovery and re-open the stream if it ended up CLOSED.
window.addEventListener('pageshow', (e) => {
  pageUnloading = false;
  if (
    e.persisted &&
    terminalId &&
    terminalStream &&
    terminalStream.readyState === EventSource.CLOSED
  ) {
    openTerminalStream();
  }
});

function initTerminal() {
  if (termInstance || terminalStarting) return;
  terminalStarting = true;
  try {
    termInstance = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'Fira Code', 'Consolas', monospace",
      scrollback: 5000,
      theme: {
        background: '#0d1117',
        foreground: '#c9d1d9',
        cursor: '#58a6ff',
        selectionBackground: '#1f6feb',
        black: '#0d1117',
        red: '#f85149',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#c9d1d9',
        brightBlack: '#484f58',
        brightRed: '#ff7b72',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#f0f6fc',
      },
    });
    termFit = new FitAddon.FitAddon();
    termInstance.loadAddon(termFit);
    termInstance.open(terminalContainer);
    termInstance.onData(sendTerminalInput);
    fitTerminal();
    startTerminalSession();
  } finally {
    terminalStarting = false;
  }
}

async function startTerminalSession() {
  if (terminalSessionPending) return; // guard against re-entrant calls while awaiting
  terminalSessionPending = true;
  try {
    // Reuse the session from before a refresh: the shell lives server-side and
    // survives page reloads. A definitive "gone" (404/410) clears the key and
    // falls through to a fresh shell; a network failure is surfaced instead so
    // a transient blip can't orphan the still-running session.
    const savedId = localStorage.getItem(TERMINAL_ID_KEY);
    if (savedId) {
      const probe = await probeSession(savedId);
      if (probe.state) {
        setOpenCodeButton(probe.state.running);
        attachToSession(savedId, probe.state.openCodeCommand);
        return;
      }
      if (probe.gone) {
        localStorage.removeItem(TERMINAL_ID_KEY); // stale session — fall through
      } else {
        throw new Error('cannot reach the dashboard server');
      }
    }

    await createFreshSession();
  } catch (err) {
    terminalOpenCodeBtn.disabled = true;
    termInstance.write(`\r\n\x1b[31mFailed to start shell: ${err.message}\x1b[0m\r\n`);
  } finally {
    terminalSessionPending = false;
  }
}

/** POST a new shell and attach to it (also persists the id for refreshes). */
async function createFreshSession() {
  const data = await api('/api/terminal', {
    method: 'POST',
    body: JSON.stringify({ cols: termInstance.cols, rows: termInstance.rows }),
  });
  if (data.error) throw new Error(data.error);
  if (!data.id) throw new Error('server returned no session id');
  localStorage.setItem(TERMINAL_ID_KEY, data.id);
  termInstance.write('\x1b[2J\x1b[H');
  attachToSession(data.id, data.openCodeCommand);
}

/** A response status that definitively means the session no longer exists. */
function isSessionGone(status) {
  return status === 404 || status === 410;
}

/**
 * Probe a saved session. Result is `{ state }` when live, `{ gone: true }` on
 * a definitive 404/410, or `{ error: true }` when the request itself failed —
 * so a transient blip (network or a 5xx) never discards a running session.
 */
async function probeSession(id) {
  try {
    const res = await fetch(`/api/terminal/${id}/opencode`, {
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) return isSessionGone(res.status) ? { gone: true } : { error: true };
    return { state: await res.json() };
  } catch {
    return { error: true };
  }
}

/** Wire the UI to a live session and open its SSE stream. */
function attachToSession(id, command) {
  terminalId = id;
  openCodeCommand = command || 'opencode2';
  terminalOpenCodeBtn.disabled = false;
  fitTerminal(); // re-fit so the pty gets the current panel size after a refresh
  openTerminalStream();
}

/** Tear down the SSE stream and forget the in-memory session binding. The
 * persisted session id is deliberately kept: only startTerminalSession's probe
 * (404/410) removes it, so a teardown caused by a transient stream error can
 * never orphan a still-running server session. */
function resetTerminalState() {
  if (terminalStream) {
    terminalStream.close();
    terminalStream = null;
  }
  terminalId = null;
  openCodeCommand = null;
  setOpenCodeButton(false); // unhide + clear debounce (session ended)
  terminalOpenCodeBtn.disabled = true; // then lock: no shell to type into
}

function openTerminalStream() {
  if (terminalStream) terminalStream.close();
  const es = new EventSource(`/api/terminal/${terminalId}/stream`);
  terminalStream = es;
  // Re-sync on (re)connect: the server only broadcasts opencode state on
  // change, so after an SSE blip the button could be stale until then.
  es.onopen = () => syncOpenCodeState();
  es.addEventListener('message', (e) => {
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    if (ev.type === 'data') {
      termInstance.write(ev.data);
    } else if (ev.type === 'replay') {
      // Late attach (page refresh): replace the screen with the buffered state.
      termInstance.write('\x1b[2J\x1b[H');
      termInstance.write(ev.data);
    } else if (ev.type === 'restart') {
      const code = ev.data ? ` (code ${ev.data})` : '';
      // The old shell's screen is dead — the new one starts blank.
      termInstance.write('\x1b[2J\x1b[H');
      termInstance.write(`\r\n\x1b[2m[shell restarted${code}]\x1b[0m\r\n`);
    } else if (ev.type === 'opencode') {
      setOpenCodeButton(ev.data === true);
    } else if (ev.type === 'exit') {
      const code = ev.data ? ` (code ${ev.data})` : '';
      termInstance.write(`\r\n\x1b[90m[shell exited${code}]\x1b[0m\r\n`);
      resetTerminalState();
    }
  });
  // EventSource reconnects automatically on network blips (readyState
  // CONNECTING). CLOSED means the session is gone for good (410/404, or the
  // server restarted) — drop it and start a fresh shell. Exception: when the
  // page itself is being unloaded, the browser aborts the connection and fires
  // a spurious CLOSED error — recoverLostSession guards that case.
  es.onerror = () => {
    if (es.readyState !== EventSource.CLOSED) return;
    if (terminalStream !== es) return; // superseded by a newer stream — ignore
    recoverLostSession();
  };
}

/**
 * POST to the session; on 404 the session no longer exists server-side, so
 * recover instead of spamming dead requests on every keystroke/mouse event.
 * The id-capture guard prevents an in-flight response from an old session from
 * tearing down a freshly recovered one.
 */
async function postTerminal(id, path, body) {
  if (!id) return;
  try {
    const res = await fetch(`/api/terminal/${id}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (isSessionGone(res.status) && terminalId === id) recoverLostSession();
  } catch {
    // network blip — the SSE stream or the next event will retry
  }
}

function sendTerminalInput(data) {
  postTerminal(terminalId, 'input', { data });
}

function sendResize(cols, rows) {
  postTerminal(terminalId, 'resize', { cols, rows });
}

/**
 * The attached session is gone — drop it and start a fresh shell. Self-guarded
 * so concurrent triggers (a 404 from an in-flight POST plus a stream error)
 * can't double-recover; the flag stays set until the new session is attached
 * or the attempt failed. Also the single choke point for the page-teardown
 * guard: any trigger (stream error, POST 404) that fires while the page is
 * unloading must not discard the persisted session id — the next page load
 * probes and re-attaches to the still-running session instead.
 */
let terminalRecovering = false;
async function recoverLostSession() {
  if (pageUnloading || terminalRecovering) return;
  terminalRecovering = true;
  try {
    resetTerminalState();
    termInstance.write('\r\n\x1b[90m[terminal session lost — starting a new shell]\x1b[0m\r\n');
    await startTerminalSession();
  } finally {
    terminalRecovering = false;
  }
}

// Shortcut: type the resolved opencode2 launch command into the live shell.
// While the TUI is running the button is hidden — raw-mode input would land
// in opencode's chat instead of the shell.

function setOpenCodeButton(running) {
  const isRunning = running === true;
  const wasHidden = terminalOpenCodeBtn.classList.contains('hidden');
  terminalOpenCodeBtn.classList.toggle('hidden', isRunning);
  // Only a hidden → visible transition (opencode exited) clears the click-debounce
  // set by the click handler while the TUI boots. A plain "not running" probe
  // (e.g. SSE resync mid-boot) must not reopen the double-click window.
  if (wasHidden && !isRunning) terminalOpenCodeBtn.disabled = false;
}

/** Query the server for TUI state and mirror it on the button. Returns state or null. */
async function syncOpenCodeState() {
  if (!terminalId) return null;
  const probe = await probeSession(terminalId);
  if (!probe.state) return null; // session gone/unreachable — leave the button as-is
  setOpenCodeButton(probe.state.running);
  return probe.state;
}

terminalOpenCodeBtn.addEventListener('click', async () => {
  if (!terminalId) return;
  const state = await syncOpenCodeState();
  if (state && state.running) return; // opencode already running — don't type into its chat
  terminalOpenCodeBtn.disabled = true; // block rapid re-clicks while the TUI boots
  // Ctrl+C cancels any partial line at the shell prompt, so a half-typed
  // command can't get mangled into the launch command.
  sendTerminalInput('\x03' + openCodeCommand + '\r');
  setTimeout(() => {
    // Re-enable unless a probe has since confirmed the TUI is running (button hidden).
    if (!terminalOpenCodeBtn.classList.contains('hidden')) terminalOpenCodeBtn.disabled = false;
  }, 1500);
});

function fitTerminal() {
  if (!termInstance || !termFit) return;
  const cols = termInstance.cols;
  const rows = termInstance.rows;
  try {
    termFit.fit();
  } catch {
    return; // hidden or zero-size container — a later resize event re-fits
  }
  if (terminalId && (termInstance.cols !== cols || termInstance.rows !== rows)) {
    sendResize(termInstance.cols, termInstance.rows);
  }
}

// Keep the terminal sized to the panel (drag handle, collapse, window resize).
window.ResizeUtils.watchResize(terminalContainer, fitTerminal, 150);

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

    hideNotice();
    if (result.starting) {
      previewFrame.src = result.url;
    } else {
      setStatus('running', 'running');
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
  const result = await api(`/api/projects/${name}/stop`, { method: 'POST' });
  if (result.stopped) {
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
  runTestsBtn.disabled = true;
  runTestsBtn.textContent = 'Running...';

  const result = await api(`/api/projects/${name}/test`, { method: 'POST' });

  const results = [
    {
      project: name,
      passed: result.passed,
      error: result.error,
      output: result.output || [],
    },
  ];
  renderTestResults(results, `Tests: ${name}`);

  if (result.passed) {
    runTestsBtn.textContent = 'Tests Passed';
  } else {
    runTestsBtn.textContent = 'Tests Failed';
  }

  setTimeout(() => {
    runTestsBtn.disabled = false;
    runTestsBtn.textContent = 'Run Tests';
  }, 3000);
}

async function testAll() {
  testAllBtn.disabled = true;
  compactTestAll.disabled = true;
  testAllBtn.textContent = 'Running...';
  testAllSummary.classList.remove('hidden');
  document.querySelector('#test-all-header h3').textContent = 'Test All';
  testAllResults.innerHTML = 'Running tests for all projects...';

  const result = await api('/api/projects/test-all', { method: 'POST' });

  renderTestResults(result.results || [], 'Test All');

  testAllBtn.disabled = false;
  compactTestAll.disabled = false;
  testAllBtn.textContent = 'Test All';
}

async function stopAll() {
  const result = await api('/api/projects/stop-all', { method: 'POST' });
  if (result.stopped) {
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

openTabBtn.addEventListener('click', () => {
  if (activeProject && activeProject.url) {
    window.open(activeProject.url, '_blank');
  }
});

runTestsBtn.addEventListener('click', () => {
  if (activeProject && activeProject.name) {
    runTests(activeProject.name);
  }
});

testAllBtn.addEventListener('click', testAll);

stopAllBtn.addEventListener('click', async () => {
  const runningCount = projects.filter((p) => p.running).length;
  if (runningCount === 0) return;
  await stopAll();
  // Also stop the focused project
  if (activeProject && activeProject.url) {
    await stopProject(activeProject.name);
  }
});

autoStopCheckbox.addEventListener('change', () => {
  autoStop = autoStopCheckbox.checked;
  if (autoStop) {
    // Stop all background projects — keep only the active one
    stopAll();
  }
});

// ── SSE Event Handling ──

const evtSource = new EventSource('/api/events');
evtSource.onmessage = (e) => {
  const data = JSON.parse(e.data);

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
          // Only navigate the iframe if it isn't already at that URL — reassigning
          // the same src still forces a full reload and restarts the LoadingScreen.
          const cur = previewFrame.src || '';
          const next = data.url || '';
          let samePage = false;
          try {
            const curU = new URL(cur, window.location.origin);
            const nextU = new URL(next, window.location.origin);
            // Same origin+pathname = same page (ignore search/hash/_t)
            samePage = curU.origin === nextU.origin && curU.pathname === nextU.pathname;
          } catch {
            samePage = cur.replace(/([?&])_t=\d+/, '') === next.replace(/([?&])_t=\d+/, '');
          }
          if (!samePage && cur !== next) {
            console.log('[project-status] navigating iframe to', next);
            previewFrame.src = next;
          } else {
            console.log('[project-status] skip reload — already at', next);
          }
          hideNotice();
        } else if (data.status === 'timeout') {
          clearActivePreview('not responding', 'not responding');
        }
      }
      renderProjectList();
      break;
    }

    case 'log':
      // Buffer all log types for the log panel
      window.LogPanel.appendLogLines(data.project, data.stream, data.lines);

      // Show system log lines as real-time progress during startup.
      // Display them prominently in the notice area (large centered overlay)
      // and also in the compact status badge.
      if (activeProject && activeProject.name === data.project && data.stream === 'system') {
        const lastLine = data.lines[data.lines.length - 1];
        if (lastLine) {
          if (currentStatus !== 'running' && currentStatus !== 'stopped') {
            // Show progress in the large central notice area during startup
            previewNoticeText.textContent = lastLine;
            previewNotice.classList.remove('hidden');
            previewFrame.classList.add('hidden');
          }
        }
      }
      break;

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
testAllSummary.addEventListener('click', (e) => {
  if (e.target === testAllSummary) testAllSummary.classList.add('hidden');
});
document.getElementById('test-all-close').addEventListener('click', () => {
  testAllSummary.classList.add('hidden');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') testAllSummary.classList.add('hidden');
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
compactAutoStopInput.addEventListener('change', () => {
  autoStopCheckbox.checked = compactAutoStopInput.checked;
  autoStopCheckbox.dispatchEvent(new Event('change'));
});
autoStopCheckbox.addEventListener('change', () => {
  compactAutoStopInput.checked = autoStopCheckbox.checked;
});

// Wire compact buttons to main handlers
compactStopAll.addEventListener('click', () => stopAllBtn.click());
compactTestAll.addEventListener('click', () => testAllBtn.click());

// Compact buttons start disabled until first render
compactStopAll.disabled = true;
compactTestAll.disabled = true;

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

// Restore saved panel state: open/closed + active tab.
// Runs last so all declarations (termInstance etc.) exist before a
// terminal-tab restore may initialize the TUI.
if (localStorage.getItem(LOG_VISIBLE_KEY) === '1') {
  const savedTab = localStorage.getItem(LOG_TAB_KEY);
  setPanelTab(savedTab === 'terminal' ? 'terminal' : 'logs');
}

// ── Device Emulation ──

const frameContainer = document.getElementById('preview-frame-container');
const deviceFrame = document.getElementById('device-frame');
const deviceHandles = document.getElementById('device-handles');
const devicePresets = document.getElementById('device-presets');
const deviceWidthInput = document.getElementById('device-width');
const deviceHeightInput = document.getElementById('device-height');
const deviceRotate = document.getElementById('device-rotate');
const deviceSize = document.getElementById('device-size');
const deviceScale = document.getElementById('device-scale');
const DEVICE_STATE_KEY = 'workshop-device-state';
const CUSTOM_PAD = 24;
const {
  DEVICE_PRESETS,
  clampDimension,
  clampFill,
  defaultState,
  normalizeState,
  emulatedSize,
  presetBase,
  rotateState,
  paddedSize,
  ratioLabel,
} = window.DeviceUtils;

let deviceState = readDeviceState();

function readDeviceState() {
  try {
    return normalizeState(JSON.parse(localStorage.getItem(DEVICE_STATE_KEY)));
  } catch {
    return defaultState();
  }
}

function persistDeviceState() {
  localStorage.setItem(DEVICE_STATE_KEY, JSON.stringify(deviceState));
}

// Fit renders the iframe at 100% of the frame; preset and custom set a
// design-pixel size plus a zoom transform.
function clearPreviewInlineStyles() {
  previewFrame.style.width = '';
  previewFrame.style.height = '';
  previewFrame.style.transform = '';
}

function applyDeviceView() {
  const { mode } = deviceState;
  const emulated = mode !== 'fit';
  const presetMode = Boolean(DEVICE_PRESETS[mode]);
  frameContainer.classList.toggle('emulated', emulated);
  deviceHandles.classList.toggle('hidden', !emulated);
  deviceRotate.disabled = !emulated;
  for (const btn of devicePresets.querySelectorAll('.device-preset')) {
    btn.classList.toggle('active', btn.dataset.preset === mode);
    const preset = DEVICE_PRESETS[btn.dataset.preset];
    if (!preset) continue;
    // Non-active presets show their portrait ratio; the active one follows
    // the current orientation so the tooltip always matches what is shown.
    const orient = btn.dataset.preset === mode ? deviceState.orientation : 'portrait';
    const dims = orient === 'landscape' ? { width: preset.height, height: preset.width } : preset;
    const label = btn.dataset.preset[0].toUpperCase() + btn.dataset.preset.slice(1);
    btn.title = `${label} — content at real device pixels (${dims.width}×${dims.height}); the % badge shows the current fit zoom.`;
  }
  if (!emulated) {
    deviceFrame.style.width = '';
    deviceFrame.style.height = '';
    clearPreviewInlineStyles();
    deviceWidthInput.disabled = true;
    deviceHeightInput.disabled = true;
    deviceWidthInput.value = '';
    deviceHeightInput.value = '';
    // Hovering the disabled inputs falls through to the span; explain that
    // Fit is the no-size mode and Custom is where sizing happens.
    deviceSize.title = 'Fit fills the preview pane — use Custom to change size.';
    deviceScale.classList.add('hidden');
    return;
  }
  if (presetMode) {
    // Locked-ratio modes: inputs show the fixed device size; the iframe
    // renders at real device CSS pixels and is zoomed to fit the pane, so
    // media queries and rem/px units resolve like they would on the device.
    const base = presetBase(deviceState);
    deviceWidthInput.value = base.width;
    deviceHeightInput.value = base.height;
    deviceWidthInput.disabled = true;
    deviceHeightInput.disabled = true;
    // Hovering the disabled inputs (which pass pointer events through to the
    // span) explains the lock and points at Custom.
    const label = mode[0].toUpperCase() + mode.slice(1);
    deviceSize.title = `${label} is locked to ${ratioLabel(base.width, base.height)} aspect ratio — use Custom to change`;
    const rect = frameContainer.getBoundingClientRect();
    const size = emulatedSize(deviceState, rect.width, rect.height);
    deviceFrame.style.width = size.width + 'px';
    deviceFrame.style.height = size.height + 'px';
    previewFrame.style.width = base.width + 'px';
    previewFrame.style.height = base.height + 'px';
    previewFrame.style.transform = 'scale(' + size.scale + ')';
    // Show the effective zoom: content renders at real device pixels, but is
    // displayed at this scale to fit the pane (devtools shows the same).
    deviceScale.textContent = Math.round(size.scale * 100) + '%';
    deviceScale.classList.remove('hidden');
  } else {
    // Custom: inputs are the design size; the iframe renders at that size and
    // is zoomed down (fit-if-needed) so it never overflows the pane.
    deviceWidthInput.value = deviceState.width;
    deviceHeightInput.value = deviceState.height;
    deviceWidthInput.disabled = false;
    deviceHeightInput.disabled = false;
    deviceSize.title = '';
    const rect = frameContainer.getBoundingClientRect();
    const size = emulatedSize(deviceState, rect.width, rect.height);
    deviceFrame.style.width = size.width + 'px';
    deviceFrame.style.height = size.height + 'px';
    previewFrame.style.width = deviceState.width + 'px';
    previewFrame.style.height = deviceState.height + 'px';
    previewFrame.style.transform = 'scale(' + size.scale + ')';
    deviceScale.textContent = Math.round(size.scale * 100) + '%';
    deviceScale.classList.remove('hidden');
  }
}

function setDeviceMode(mode) {
  if (mode === 'fit') {
    deviceState.mode = 'fit';
  } else if (mode === 'custom') {
    // Start near-full so the frame almost fills the pane; the slack keeps
    // the resize handles easy to grab, and stays free-resizable from there.
    const rect = frameContainer.getBoundingClientRect();
    const padded = paddedSize(rect.width, rect.height, CUSTOM_PAD);
    if (padded) {
      deviceState.width = padded.width;
      deviceState.height = padded.height;
    }
    deviceState.mode = 'custom';
  } else {
    const base = DEVICE_PRESETS[mode];
    deviceState = {
      mode,
      orientation: 'portrait',
      fill: 1,
      width: base.width,
      height: base.height,
    };
  }
  applyDeviceView();
  persistDeviceState();
}

devicePresets.addEventListener('click', (e) => {
  const btn = e.target.closest('.device-preset');
  if (btn && btn.dataset.preset) setDeviceMode(btn.dataset.preset);
});

deviceRotate.addEventListener('click', () => {
  if (deviceState.mode === 'fit') return;
  deviceState = rotateState(deviceState);
  applyDeviceView();
  persistDeviceState();
});

function commitDeviceInput() {
  if (deviceState.mode !== 'custom') return; // presets lock their ratio
  const width = Number(deviceWidthInput.value);
  const height = Number(deviceHeightInput.value);
  deviceState.width = clampDimension(width);
  deviceState.height = clampDimension(height);
  applyDeviceView();
  persistDeviceState();
}

deviceWidthInput.addEventListener('change', commitDeviceInput);
deviceHeightInput.addEventListener('change', commitDeviceInput);

// Drag handles: custom drags resize one axis (edge) or both (corner); preset
// drags scale the locked ratio between 100% and MIN_FILL of the fill axis.
// Mirrors the log-panel drag pattern (pointer capture, document moves).
let deviceDrag = null;

function startDeviceDrag(e) {
  const edge = e.target.dataset.edge;
  const cursor = edge === 'e' ? 'ew-resize' : edge === 's' ? 'ns-resize' : 'nwse-resize';
  deviceDrag = { edge, startX: e.clientX, startY: e.clientY, ...deviceState };
  e.target.setPointerCapture(e.pointerId);
  e.preventDefault();
  document.body.style.cursor = cursor;
  document.body.style.userSelect = 'none';
}

function moveDeviceDrag(e) {
  const drag = deviceDrag;
  if (!drag) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (drag.mode === 'custom') {
    // The visual edge tracks the pointer while the zoom is constant; once the
    // frame exceeds the pane the edge pins at the pane edge while the design
    // size and % badge keep updating (devtools-style cap at the viewport).
    const rect = frameContainer.getBoundingClientRect();
    const fitted = emulatedSize(drag, rect.width, rect.height);
    const inv = fitted.scale || 1;
    if (drag.edge !== 's') deviceState.width = clampDimension(drag.width + dx / inv);
    if (drag.edge !== 'e') deviceState.height = clampDimension(drag.height + dy / inv);
  } else {
    // The on-screen frame axis at fill=1 (contain-fit), so the handle tracks
    // the pointer 1:1 even when the pane limits on the other axis.
    const rect = frameContainer.getBoundingClientRect();
    const fitted = emulatedSize({ ...drag, fill: 1 }, rect.width, rect.height);
    const axis = drag.orientation === 'landscape' ? fitted.width : fitted.height;
    const delta = drag.orientation === 'landscape' ? dx : dy;
    deviceState.fill = clampFill(drag.fill + delta / (axis || 1));
  }
  applyDeviceView();
}

function endDeviceDrag() {
  deviceDrag = null;
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  persistDeviceState();
}

document.addEventListener('pointermove', moveDeviceDrag);
document.addEventListener('pointerup', endDeviceDrag);
// A cancelled gesture (e.g. touch scroll takeover) must not keep the saved
// size stale or leave a resize cursor stuck on the page.
document.addEventListener('pointercancel', endDeviceDrag);

deviceHandles.addEventListener('pointerdown', startDeviceDrag);

// Presets fill the pane, so re-fit on any pane change (window resize, sidebar
// collapse, log panel drag) with the same debounced observer as the terminal.
window.ResizeUtils.watchResize(frameContainer, applyDeviceView, 100);

applyDeviceView();

// All saved-state restores have run; allow transitions again for user actions.
document.documentElement.classList.remove('startup');
