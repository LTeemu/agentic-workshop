/**
 * Log panel — buffered logs, filter, resize, tab coordination.
 * Depends on window.Workshop.Utils.FormatUtils (legacy: window.FormatUtils), window.Workshop.Utils.ResizeUtils.
 */
(function () {
  'use strict';
  const logPanel = document.getElementById('log-panel');
  const logOutput = document.getElementById('log-output');
  const logFilter = document.getElementById('log-filter');
  const logAutoScroll = document.getElementById('log-auto-scroll');
  const logClear = document.getElementById('log-clear');
  const logToggle = document.getElementById('log-toggle');
  const resizeHandle = document.querySelector('.resize-handle');
  const logPanelHeader = document.getElementById('log-panel-header');
  const panelTabs = document.getElementById('panel-tabs');
  const terminalTab = document.getElementById('terminal-tab');
  const LOG_HEIGHT_KEY = 'workshop-log-height';
  const LOG_VISIBLE_KEY = 'workshop-log-visible';
  const LOG_TAB_KEY = 'workshop-log-tab';
  const LOG_MIN_HEIGHT = 180;
  const PANEL_ANIMATION_MS = 200;
  const { stripAnsi, escapeHtml } =
    (window.Workshop && window.Workshop.Utils && window.Workshop.Utils.FormatUtils) ||
    window.FormatUtils;
  let logBuffers = {}; // {project: [{ts,stream,line}]}
  let logVisible = false;
  let logCollapseTimer = null;
  let isResizing = false,
    resizeStartY = 0,
    resizeStartHeight = 0;
  function savedLogHeight() {
    try {
      const h = parseInt(localStorage.getItem(LOG_HEIGHT_KEY), 10);
      return Number.isFinite(h) ? Math.max(LOG_MIN_HEIGHT, h) : 200;
    } catch {
      return 200;
    }
  }
  function restoreLogHeight() {
    if (!logPanel) return;
    logPanel.style.height = savedLogHeight() + 'px';
  }
  function collapsedLogHeight() {
    return (logPanelHeader ? logPanelHeader.offsetHeight : 32) + 1;
  }
  function commitLogPanelHeight() {
    if (!logPanel) return;
    logPanel.style.height = logPanel.getBoundingClientRect().height + 'px';
  }
  function animateLogPanelHeightTo(px) {
    if (!logPanel) return;
    void logPanel.offsetHeight;
    logPanel.style.height = px + 'px';
  }
  function setLogPanelOpen(open) {
    logVisible = open;
    if (logToggle) logToggle.textContent = open ? '\u25BC' : '\u25B2';
  }
  function cancelLogCollapse() {
    if (logCollapseTimer) {
      clearTimeout(logCollapseTimer);
      logCollapseTimer = null;
    }
  }
  function showLogPanel() {
    if (!logPanel) return;
    cancelLogCollapse();
    commitLogPanelHeight();
    logPanel.classList.remove('collapsed');
    animateLogPanelHeightTo(savedLogHeight());
    setLogPanelOpen(true);
    const proj = window.activeProject && window.activeProject.name;
    if (proj) renderLogs(proj);
  }
  function hideLogPanel() {
    if (!logPanel) return;
    if (logPanel.classList.contains('collapsed') || logCollapseTimer) {
      setLogPanelOpen(false);
      return;
    }
    commitLogPanelHeight();
    animateLogPanelHeightTo(collapsedLogHeight());
    setLogPanelOpen(false);
    logCollapseTimer = setTimeout(() => {
      logPanel.classList.add('collapsed');
      logCollapseTimer = null;
    }, PANEL_ANIMATION_MS);
  }
  function renderLogs(projectName) {
    if (!logOutput) return;
    const name = projectName || (window.activeProject && window.activeProject.name);
    if (!name) return;
    const buffer = logBuffers[name] || [];
    const filter = (logFilter?.value || '').toLowerCase();
    let html = '';
    for (const entry of buffer) {
      const line = entry && typeof entry.line === 'string' ? entry.line : String(entry.line ?? '');
      if (filter && !line.toLowerCase().includes(filter)) continue;
      const cls =
        entry.stream === 'stderr' ? 'log-stderr' : entry.stream === 'system' ? 'log-system' : '';
      html += '<span class="log-line ' + cls + '">' + escapeHtml(stripAnsi(line)) + '\n</span>';
    }
    logOutput.innerHTML = html;
    if (logAutoScroll?.checked) logOutput.scrollTop = logOutput.scrollHeight;
  }
  function appendLogLines(project, stream, lines) {
    if (!project || !Array.isArray(lines)) return;
    if (!logBuffers[project]) logBuffers[project] = [];
    for (const line of lines) {
      if (typeof line !== 'string') continue;
      logBuffers[project].push({ ts: Date.now(), stream, line });
    }
    if (logBuffers[project].length > 1000) logBuffers[project] = logBuffers[project].slice(-1000);
    if (window.activeProject && window.activeProject.name === project) renderLogs(project);
  }
  logToggle?.addEventListener('click', () => {
    if (logVisible) {
      hideLogPanel();
      try {
        localStorage.setItem(LOG_VISIBLE_KEY, '0');
      } catch {}
    } else {
      showLogPanel();
      try {
        localStorage.setItem(LOG_VISIBLE_KEY, '1');
      } catch {}
    }
  });
  logFilter?.addEventListener('input', () => {
    const p = window.activeProject && window.activeProject.name;
    if (p) renderLogs(p);
  });
  logClear?.addEventListener('click', () => {
    const p = window.activeProject && window.activeProject.name;
    if (p && logBuffers[p]) {
      logBuffers[p] = [];
      if (logOutput) logOutput.innerHTML = '';
    }
  });
  try {
    restoreLogHeight();
  } catch {}
  resizeHandle?.addEventListener('pointerdown', (e) => {
    if (!logPanel) return;
    e.preventDefault();
    try {
      resizeHandle.setPointerCapture(e.pointerId);
    } catch {}
    isResizing = true;
    logPanel.classList.add('no-transition');
    if (logCollapseTimer) {
      cancelLogCollapse();
      setLogPanelOpen(true);
      restoreLogHeight();
    }
    resizeStartY = e.clientY;
    resizeStartHeight = logPanel.getBoundingClientRect().height;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('pointermove', (e) => {
    if (!isResizing || !logPanel) return;
    const dy = resizeStartY - e.clientY;
    const nh = Math.max(LOG_MIN_HEIGHT, resizeStartHeight + dy);
    logPanel.style.height = nh + 'px';
  });
  function endResize() {
    if (!isResizing) return;
    isResizing = false;
    if (logPanel) logPanel.classList.remove('no-transition');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    const h = logPanel ? logPanel.style.height : '';
    if (h)
      try {
        localStorage.setItem(LOG_HEIGHT_KEY, parseInt(h, 10));
      } catch {}
  }
  document.addEventListener('pointerup', endResize);
  document.addEventListener('pointercancel', endResize);
  function bumpPanelHeight() {
    if (!logPanel) return;
    const h = parseInt(logPanel.style.height, 10) || 0;
    if (h < LOG_MIN_HEIGHT) {
      logPanel.style.height = LOG_MIN_HEIGHT + 'px';
      try {
        localStorage.setItem(LOG_HEIGHT_KEY, LOG_MIN_HEIGHT);
      } catch {}
    }
  }
  function activatePanelTab(tab) {
    if (panelTabs) {
      for (const btn of panelTabs.querySelectorAll('.panel-tab')) {
        const active = btn.dataset.tab === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
    }
    if (logPanel) logPanel.classList.toggle('terminal-active', tab === 'terminal');
    if (terminalTab) terminalTab.classList.toggle('hidden', tab !== 'terminal');
  }
  function setPanelTab(tab) {
    activatePanelTab(tab);
    try {
      localStorage.setItem(LOG_TAB_KEY, tab);
    } catch {}
    if (!logVisible) showLogPanel();
    try {
      localStorage.setItem(LOG_VISIBLE_KEY, '1');
    } catch {}
    bumpPanelHeight();
    if (tab === 'terminal')
      window.dispatchEvent(new CustomEvent('workshop:panel-tab', { detail: 'terminal' }));
  }
  panelTabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('.panel-tab');
    if (btn) setPanelTab(btn.dataset.tab);
  });
  // Restore saved panel state — defer until all panels (terminal.js) have registered
  // their workshop:panel-tab listeners (log-panel.js loads before terminal.js).
  function restoreSavedPanel() {
    try {
      if (localStorage.getItem(LOG_VISIBLE_KEY) === '1') {
        const t = localStorage.getItem(LOG_TAB_KEY);
        setPanelTab(t === 'terminal' ? 'terminal' : 'logs');
      }
    } catch {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(restoreSavedPanel, 0));
  } else {
    setTimeout(restoreSavedPanel, 0);
  }
  const logPanelApi = {
    appendLogLines,
    renderLogs,
    showLogPanel,
    hideLogPanel,
    setPanelTab,
    activatePanelTab,
    bumpPanelHeight,
    get buffers() {
      return logBuffers;
    },
    set buffers(v) {
      logBuffers = v;
    },
  };
  window.Workshop = window.Workshop || {};
  window.Workshop.LogPanel = logPanelApi;
  // Legacy globals — deprecated, use Workshop.LogPanel
  window.LogPanel = logPanelApi;
  window._logPanel = { appendLogLines, renderLogs };
})();
