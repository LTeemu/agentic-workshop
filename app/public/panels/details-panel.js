/**
 * Details panel — project metadata, scripts, deps.
 * Depends on window.Workshop.Utils.FormatUtils (legacy: window.FormatUtils).
 */
(function () {
  'use strict';
  const detailsPanel = document.getElementById('details-panel');
  const detailsTitle = document.getElementById('details-title');
  const detailsClose = document.getElementById('details-close');
  const detailsDescription = document.getElementById('details-description');
  const detailsScriptsList = document.getElementById('details-scripts-list');
  const detailsDepsList = document.getElementById('details-deps-list');
  const detailsDevdepsList = document.getElementById('details-devdeps-list');
  const PANEL_ANIMATION_MS = 200;
  const { escapeHtml } =
    (window.Workshop && window.Workshop.Utils && window.Workshop.Utils.FormatUtils) ||
    window.FormatUtils;
  async function api(url, opts = {}) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    return r.json();
  }
  let closeTimer = null;
  async function showDetails(name) {
    if (!detailsPanel) return;
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    detailsPanel.classList.remove('slide-out');
    let data;
    try {
      data = await api('/api/projects/' + name + '/details');
    } catch {
      return;
    }
    if (!data) return;
    if (detailsTitle) {
      detailsTitle.textContent = data.name || name;
      detailsTitle.dataset.project = name;
    }
    if (detailsDescription) {
      if (data.description) {
        detailsDescription.textContent = data.description;
        detailsDescription.classList.remove('hidden');
      } else detailsDescription.classList.add('hidden');
    }
    if (detailsScriptsList) {
      const entries = Object.entries(data.scripts || {});
      if (entries.length > 0) {
        detailsScriptsList.innerHTML = '';
        for (const [k, v] of entries) {
          const row = document.createElement('div');
          row.className = 'detail-script-row';
          row.innerHTML =
            '<span class="detail-script-name">' +
            escapeHtml(k) +
            '</span><code class="detail-script-cmd">' +
            escapeHtml(v) +
            '</code><button class="copy-btn" data-cmd="' +
            escapeHtml(v) +
            '" title="Copy command"></button>';
          const btn = row.querySelector('.copy-btn');
          if (btn)
            btn.addEventListener('click', () => {
              if (navigator.clipboard) navigator.clipboard.writeText(v).catch(() => {});
            });
          detailsScriptsList.appendChild(row);
        }
      } else detailsScriptsList.innerHTML = '<p class="detail-empty">No scripts</p>';
    }
    if (detailsDepsList) renderDepList(detailsDepsList, data.dependencies || {});
    if (detailsDevdepsList) renderDepList(detailsDevdepsList, data.devDependencies || {});
    detailsPanel.classList.remove('hidden');
  }
  function renderDepList(container, deps) {
    if (!container) return;
    const entries = Object.entries(deps || {});
    const section = container.closest('section');
    if (entries.length > 0) {
      container.innerHTML = '';
      for (const [k, v] of entries) {
        const row = document.createElement('div');
        row.className = 'detail-dep-row';
        row.innerHTML =
          '<span class="detail-dep-name">' +
          escapeHtml(k) +
          '</span><span class="detail-dep-ver">' +
          escapeHtml(String(v)) +
          '</span>';
        container.appendChild(row);
      }
      if (section) section.classList.remove('hidden');
    } else if (section) section.classList.add('hidden');
  }
  function closeDetails() {
    if (!detailsPanel || detailsPanel.classList.contains('hidden') || closeTimer) return;
    detailsPanel.classList.add('slide-out');
    closeTimer = setTimeout(() => {
      detailsPanel.classList.remove('slide-out');
      detailsPanel.classList.add('hidden');
      closeTimer = null;
    }, PANEL_ANIMATION_MS);
  }
  detailsClose?.addEventListener('click', closeDetails);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDetails();
  });
  detailsPanel?.addEventListener('click', (e) => {
    if (e.target === detailsPanel) closeDetails();
  });
  function toggleProjectDetails(name) {
    if (!detailsPanel || !detailsTitle) return;
    const hidden = detailsPanel.classList.contains('hidden');
    const same = detailsTitle.dataset.project === name;
    if (!hidden && same) closeDetails();
    else showDetails(name);
  }
  const detailsPanelApi = { showDetails, closeDetails, toggleProjectDetails };
  window.Workshop = window.Workshop || {};
  window.Workshop.DetailsPanel = detailsPanelApi;
  // Legacy — deprecated, use Workshop.DetailsPanel
  window.DetailsPanel = detailsPanelApi;
})();
