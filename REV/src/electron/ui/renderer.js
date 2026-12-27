const tabBar = document.getElementById('tabBar');
const urlForm = document.getElementById('urlForm');
const urlInput = document.getElementById('urlInput');
const btnBack = document.getElementById('btnBack');
const btnForward = document.getElementById('btnForward');
const btnReload = document.getElementById('btnReload');
const btnProfile = document.getElementById('btnProfile');
const btnExtensions = document.getElementById('btnExtensions');
const btnDevTools = document.getElementById('btnDevTools');
const mcpBadge = document.getElementById('mcpBadge');
const mcpText = document.getElementById('mcpText');
const mcpStatusVal = document.getElementById('mcpStatusVal');
const mcpEndpointVal = document.getElementById('mcpEndpointVal');
const mcpStatsVal = document.getElementById('mcpStatsVal');
const mcpCopyUrlBtn = document.getElementById('mcpCopyUrlBtn');
const mcpCopyJsonBtn = document.getElementById('mcpCopyJsonBtn');
const mcpCopyFeedback = document.getElementById('mcpCopyFeedback');
const mcpToolsCountBadge = document.getElementById('mcpToolsCountBadge');
const mcpToolsListBox = document.getElementById('mcpToolsListBox');
const addonsPanel = document.getElementById('addonsPanel');
const extList = document.getElementById('extList');
const usList = document.getElementById('usList');
const extActions = document.getElementById('extActions');
const extMenu = document.getElementById('extMenu');
const extMenuList = document.getElementById('extMenuList');
const extMenuManage = document.getElementById('extMenuManage');
const addonsClose = document.getElementById('addonsClose');

// OmniRoute UI elements
const omniBadge = document.getElementById('omniBadge');
const omniDot = document.getElementById('omniDot');
const omniBadgeText = document.getElementById('omniBadgeText');
const omniSidebar = document.getElementById('omniSidebar');
const omniSidebarPill = document.getElementById('omniSidebarPill');
const omniOpenDashBtn = document.getElementById('omniOpenDashBtn');
const omniCloseBtn = document.getElementById('omniCloseBtn');

const omniTabBtns = Array.from(document.querySelectorAll('.omni-tab'));
const omniPanes = {
  copilot: document.getElementById('omniPaneCopilot'),
  youtube: document.getElementById('omniPaneYoutube'),
  apps: document.getElementById('omniPaneApps'),
  router: document.getElementById('omniPaneRouter'),
  models: document.getElementById('omniPaneModels'),
  mcp: document.getElementById('omniPaneMcp'),
  settings: document.getElementById('omniPaneSettings'),
};

// YouTube Auto-Uploader UI elements
const ytBadge = document.getElementById('ytBadge');
const ytDot = document.getElementById('ytDot');
const ytBadgeText = document.getElementById('ytBadgeText');
const ytStatusText = document.getElementById('ytStatusText');
const ytOpenDashBtn = document.getElementById('ytOpenDashBtn');
const ytOpenStudioBtn = document.getElementById('ytOpenStudioBtn');
const ytStartQueueBtn = document.getElementById('ytStartQueueBtn');
const ytStopQueueBtn = document.getElementById('ytStopQueueBtn');
const ytPickVideosBtn = document.getElementById('ytPickVideosBtn');
const ytVideoPathDisplay = document.getElementById('ytVideoPathDisplay');
const ytPickThumbBtn = document.getElementById('ytPickThumbBtn');
const ytThumbPathDisplay = document.getElementById('ytThumbPathDisplay');
const ytClearThumbBtn = document.getElementById('ytClearThumbBtn');
const ytTitleInput = document.getElementById('ytTitleInput');
const ytTitleCount = document.getElementById('ytTitleCount');
const ytDescInput = document.getElementById('ytDescInput');
const ytTagsInput = document.getElementById('ytTagsInput');
const ytVisibilitySelect = document.getElementById('ytVisibilitySelect');
const ytKidsSelect = document.getElementById('ytKidsSelect');
const ytAiContentSelect = document.getElementById('ytAiContentSelect');
const ytEndScreenSelect = document.getElementById('ytEndScreenSelect');
const ytCardsCheck = document.getElementById('ytCardsCheck');
const ytCardsCountSelect = document.getElementById('ytCardsCountSelect');
const ytCardsTypeSelect = document.getElementById('ytCardsTypeSelect');
const ytScheduleRow = document.getElementById('ytScheduleRow');

// 50/50 Split-Screen Launcher & Mode Switcher elements
const revSplitLauncher = document.getElementById('revSplitLauncher');
const chooseAutoYoutube = document.getElementById('chooseAutoYoutube');
const chooseMuseStudio = document.getElementById('chooseMuseStudio');
const chooseRevBrowser = document.getElementById('chooseRevBrowser');
const btnModeSwitch = document.getElementById('btnModeSwitch');
const ytModeDashBtn = document.getElementById('ytModeDashBtn');
const ytModeAccountsBtn = document.getElementById('ytModeAccountsBtn');
const ytModeStudioBtn = document.getElementById('ytModeStudioBtn');
const ytModeSplitBtn = document.getElementById('ytModeSplitBtn');
const ytModeMcpBtn = document.getElementById('ytModeMcpBtn');
const ytMcpDot = document.getElementById('ytMcpDot');
const ytMcpModal = document.getElementById('ytMcpModal');
const ytMcpCloseBtn = document.getElementById('ytMcpCloseBtn');
const ytNgrokBadge = document.getElementById('ytNgrokBadge');
const ytMcpUrlDisplay = document.getElementById('ytMcpUrlDisplay');
const ytLocalMcpUrlDisplay = document.getElementById('ytLocalMcpUrlDisplay');
const ytCopyLocalUrlBtn = document.getElementById('ytCopyLocalUrlBtn');
const ytCopyLocalJsonBtn = document.getElementById('ytCopyLocalJsonBtn');
const ytCopyMcpUrlBtn = document.getElementById('ytCopyMcpUrlBtn');
const ytCopyMcpJsonBtn = document.getElementById('ytCopyMcpJsonBtn');
const ytNgrokTokenMask = document.getElementById('ytNgrokTokenMask');
const ytNgrokTokenInput = document.getElementById('ytNgrokTokenInput');
const ytNgrokRestartBtn = document.getElementById('ytNgrokRestartBtn');
const ytMcpFeedback = document.getElementById('ytMcpFeedback');
const ytUpdateStatus = document.getElementById('ytUpdateStatus');
const ytCheckUpdateBtn = document.getElementById('ytCheckUpdateBtn');
const ytInstallUpdateBtn = document.getElementById('ytInstallUpdateBtn');
const ytScheduleDate = document.getElementById('ytScheduleDate');
const ytScheduleTime = document.getElementById('ytScheduleTime');
const ytAutoPublishCheck = document.getElementById('ytAutoPublishCheck');
const ytFormFeedback = document.getElementById('ytFormFeedback');
const ytAddQueueBtn = document.getElementById('ytAddQueueBtn');
const ytPostNowBtn = document.getElementById('ytPostNowBtn');
const ytQueueCount = document.getElementById('ytQueueCount');
const ytQueueList = document.getElementById('ytQueueList');
const ytClearFinishedBtn = document.getElementById('ytClearFinishedBtn');
const ytClearLogsBtn = document.getElementById('ytClearLogsBtn');
const ytLogBox = document.getElementById('ytLogBox');

// Sidebar Embedded App elements
const sidebarAppControls = document.getElementById('sidebarAppControls');
const sbAppBackBtn = document.getElementById('sbAppBackBtn');
const sbAppReloadBtn = document.getElementById('sbAppReloadBtn');
const sbAppSelect = document.getElementById('sbAppSelect');
const sbAppPopoutBtn = document.getElementById('sbAppPopoutBtn');
const sbAppCustomUrl = document.getElementById('sbAppCustomUrl');
const sbAppGoBtn = document.getElementById('sbAppGoBtn');

// Copilot elements
const copilotModelSelect = document.getElementById('copilotModelSelect');
const copilotRefreshModels = document.getElementById('copilotRefreshModels');
const copilotModelCustom = document.getElementById('copilotModelCustom');
const copilotAttachPage = document.getElementById('copilotAttachPage');
const copilotMessages = document.getElementById('copilotMessages');
const copilotInput = document.getElementById('copilotInput');
const copilotSendBtn = document.getElementById('copilotSendBtn');
const copilotClearChat = document.getElementById('copilotClearChat');
const quickChips = Array.from(document.querySelectorAll('.quick-chip'));

// Router elements
const routerStatusVal = document.getElementById('routerStatusVal');
const routerApiVal = document.getElementById('routerApiVal');
const routerPidVal = document.getElementById('routerPidVal');
const routerStartBtn = document.getElementById('routerStartBtn');
const routerStopBtn = document.getElementById('routerStopBtn');
const routerRestartBtn = document.getElementById('routerRestartBtn');
const routerDashBtn = document.getElementById('routerDashBtn');
const statModelsCount = document.getElementById('statModelsCount');
const statProvidersCount = document.getElementById('statProvidersCount');
const statCombosCount = document.getElementById('statCombosCount');
const routerRefreshLogsBtn = document.getElementById('routerRefreshLogsBtn');
const routerClearLogsBtn = document.getElementById('routerClearLogsBtn');
const routerLogBox = document.getElementById('routerLogBox');

// Models elements
const modelsSearchInput = document.getElementById('modelsSearchInput');
const modelsReloadBtn = document.getElementById('modelsReloadBtn');
const modelsListBox = document.getElementById('modelsListBox');

// Settings elements
const cfgPortInput = document.getElementById('cfgPortInput');
const cfgApiKeyInput = document.getElementById('cfgApiKeyInput');
const cfgDefaultModelInput = document.getElementById('cfgDefaultModelInput');
const cfgAutoStartInput = document.getElementById('cfgAutoStartInput');
const cfgSaveBtn = document.getElementById('cfgSaveBtn');
const cfgSaveStatus = document.getElementById('cfgSaveStatus');

let addonsOpen = false;
let extMenuOpen = false;
let omniOpen = false;
let currentProfile = 'account';
let cachedModels = [];
let chatHistory = [];
let currentOmniStatus = null;

const BASE_TOOLBAR_HEIGHT = 86;
const ADDONS_PANEL_HEIGHT = 180;
const EXT_MENU_HEIGHT = 240;
const OMNI_SIDEBAR_WIDTH = 420;

function renderProfileBtn(profile) {
  currentProfile = profile || 'account';
  if (currentProfile === 'guest') {
    btnProfile.textContent = 'Guest';
    btnProfile.style.background = '#2b1e3e';
    btnProfile.style.borderColor = '#805ad5';
    btnProfile.style.color = '#d6bcfa';
  } else {
    btnProfile.textContent = 'Account';
    btnProfile.style.background = '#162436';
    btnProfile.style.borderColor = '#3182ce';
    btnProfile.style.color = '#90cdf4';
  }
}

btnProfile.addEventListener('click', async () => {
  const next = currentProfile === 'account' ? 'guest' : 'account';
  const res = await window.revBrowser.setProfile({
    profile: next,
    openNewTab: true,
  });
  renderProfileBtn(res.activeProfile);
});

function extIconNode(ext, size) {
  if (ext.icon) {
    const img = document.createElement('img');
    img.className = 'ext-action-icon';
    img.src = ext.icon;
    img.style.width = size + 'px';
    img.style.height = size + 'px';
    return img;
  }
  const glyph = document.createElement('div');
  glyph.className = 'ext-action-glyph';
  glyph.style.width = size + 'px';
  glyph.style.height = size + 'px';
  glyph.style.fontSize = Math.round(size * 0.5) + 'px';
  glyph.textContent = (ext.name || '?').trim().charAt(0).toUpperCase();
  return glyph;
}

function renderExtensionToolbar(extensions) {
  extActions.innerHTML = '';
  for (const ext of extensions) {
    const btn = document.createElement('button');
    btn.className = 'ext-action-btn';
    btn.title = `${ext.name}${ext.version ? ' v' + ext.version : ''}`;
    btn.appendChild(extIconNode(ext, 18));
    btn.addEventListener('click', () => {
      if (ext.popup) {
        const r = btn.getBoundingClientRect();
        window.revBrowser.openExtensionPopup({
          id: ext.id,
          popup: ext.popup,
          anchor: { right: r.right, bottom: r.bottom },
        });
      } else {
        setExtMenuOpen(true);
      }
    });
    extActions.appendChild(btn);
  }

  extMenuList.innerHTML = extensions.length
    ? ''
    : '<div style="color:#6e7681;font-size:12px;">No extensions loaded</div>';
  for (const ext of extensions) {
    const row = document.createElement('div');
    row.className = 'ext-menu-item';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'ext-menu-icon';
    iconWrap.appendChild(extIconNode(ext, 28));

    const meta = document.createElement('div');
    meta.className = 'ext-menu-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'ext-menu-name';
    nameEl.textContent = `${ext.name}${ext.version ? ' v' + ext.version : ''}`;
    const descEl = document.createElement('div');
    descEl.className = 'ext-menu-desc';
    descEl.textContent = ext.description || ext.id;
    meta.appendChild(nameEl);
    meta.appendChild(descEl);

    const unloadBtn = document.createElement('button');
    unloadBtn.className = 'mini-btn';
    unloadBtn.textContent = 'Unload';
    unloadBtn.onclick = async () => {
      await window.revBrowser.unloadExtension(ext.id);
      refreshAddons();
    };

    row.appendChild(iconWrap);
    row.appendChild(meta);
    row.appendChild(unloadBtn);
    extMenuList.appendChild(row);
  }
}

async function refreshAddons() {
  const { extensions, userscripts } = await window.revBrowser.listAddons();
  renderExtensionToolbar(extensions);

  extList.innerHTML = extensions.length
    ? ''
    : '<div style="color:#6e7681;font-size:12px;">No extensions loaded</div>';
  for (const ext of extensions) {
    const row = document.createElement('div');
    row.className = 'addon-item';
    row.innerHTML = `<span>${ext.name} <small style="color:#8b949e">v${ext.version}</small></span>`;
    const btn = document.createElement('button');
    btn.className = 'mini-btn';
    btn.textContent = 'Unload';
    btn.onclick = async () => {
      await window.revBrowser.unloadExtension(ext.id);
      refreshAddons();
    };
    row.appendChild(btn);
    extList.appendChild(row);
  }

  usList.innerHTML = userscripts.length
    ? ''
    : '<div style="color:#6e7681;font-size:12px;">No userscripts saved</div>';
  for (const us of userscripts) {
    const row = document.createElement('div');
    row.className = 'addon-item';
    row.innerHTML = `<span>${us.name} <small style="color:${us.enabled ? '#68d391' : '#f56565'}">${us.enabled ? 'ON' : 'OFF'}</small></span>`;
    const actions = document.createElement('div');
    actions.className = 'addon-actions';
    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'mini-btn';
    toggleBtn.textContent = us.enabled ? 'Disable' : 'Enable';
    toggleBtn.onclick = async () => {
      await window.revBrowser.toggleUserscript(us.id);
      refreshAddons();
    };
    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn';
    delBtn.textContent = 'Delete';
    delBtn.onclick = async () => {
      await window.revBrowser.deleteUserscript(us.id);
      refreshAddons();
    };
    actions.appendChild(toggleBtn);
    actions.appendChild(delBtn);
    row.appendChild(actions);
    usList.appendChild(row);
  }
}

function updateToolbarHeight() {
  let height = BASE_TOOLBAR_HEIGHT;
  if (extMenuOpen) height += EXT_MENU_HEIGHT;
  if (addonsOpen) height += ADDONS_PANEL_HEIGHT;
  omniSidebar.style.top = height + 'px';
  window.revBrowser.setToolbarHeight(height);
}

function setExtMenuOpen(open) {
  extMenuOpen = open;
  extMenu.classList.toggle('open', extMenuOpen);
  btnExtensions.classList.toggle('active', extMenuOpen);
  if (extMenuOpen && addonsOpen) {
    addonsOpen = false;
    addonsPanel.classList.remove('open');
  }
  updateToolbarHeight();
  if (extMenuOpen) refreshAddons();
}

function openAddonsPanel() {
  addonsOpen = true;
  setExtMenuOpen(false);
  addonsPanel.classList.add('open');
  updateToolbarHeight();
  refreshAddons();
}

function closeAddonsPanel() {
  addonsOpen = false;
  addonsPanel.classList.remove('open');
  updateToolbarHeight();
}

btnExtensions.addEventListener('click', () => setExtMenuOpen(!extMenuOpen));
extMenuManage.addEventListener('click', openAddonsPanel);
addonsClose.addEventListener('click', closeAddonsPanel);

let lastTabsPayload = { tabs: [], activeTabId: null };

function isYouTubeModeTab(tab) {
  const u = (tab && tab.url) || '';
  return (u.includes('/youtube') && u.includes('127.0.0.1')) || u.includes('studio.youtube.com');
}

function isMuseModeTab(tab) {
  const u = (tab && tab.url) || '';
  return u.includes('/muse') && u.includes('127.0.0.1');
}

function isDedicatedAppTab(tab) {
  return isYouTubeModeTab(tab) || isMuseModeTab(tab);
}

function renderTabs({ tabs, activeTabId }) {
  lastTabsPayload = { tabs: tabs || [], activeTabId: activeTabId || null };
  tabBar.innerHTML = '';

  const visibleTabs =
    currentAppMode === 'browser'
      ? (tabs || []).filter((t) => !isDedicatedAppTab(t))
      : (tabs || []);

  for (const tab of visibleTabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === activeTabId ? ' active' : '');
    el.title = tab.title || tab.url;

    const isNewTab = (tab.url || '').endsWith('/ui/newtab.html');
    const titleSpan = document.createElement('span');
    titleSpan.className = 'tab-title';
    const prefix = tab.profile === 'guest' ? '[Guest] ' : '';
    titleSpan.textContent = (tab.loading ? '⟳ ' : '') + prefix + (isNewTab ? 'New Tab' : (tab.title || tab.url || 'New Tab'));

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.revBrowser.closeTab(tab.id);
    });

    el.appendChild(titleSpan);
    el.appendChild(closeBtn);
    el.addEventListener('click', () => window.revBrowser.switchTab(tab.id));
    tabBar.appendChild(el);

    if (tab.id === activeTabId) {
      if (document.activeElement !== urlInput) {
        urlInput.value = isNewTab ? '' : (tab.url || '');
      }
      btnBack.disabled = !tab.canGoBack;
      btnForward.disabled = !tab.canGoForward;
    }
  }

  const addBtn = document.createElement('button');
  addBtn.className = 'new-tab-btn';
  addBtn.textContent = '+';
  addBtn.title = 'New Tab';
  addBtn.addEventListener('click', () => window.revBrowser.newTab());
  tabBar.appendChild(addBtn);
}

urlForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const val = urlInput.value.trim();
  if (val) {
    window.revBrowser.navigate(val);
    urlInput.blur();
  }
});

btnBack.addEventListener('click', () => window.revBrowser.goBack());
btnForward.addEventListener('click', () => window.revBrowser.goForward());
btnReload.addEventListener('click', () => window.revBrowser.reload());
btnDevTools.addEventListener('click', () => window.revBrowser.toggleDevTools());

// ---------------- OmniRoute Studio & AI Copilot ----------------

let currentSidebarTab = 'copilot';

function getSidebarAppHeaderHeight() {
  const sbRect = omniSidebar.getBoundingClientRect();
  const ctrlRect = sidebarAppControls.getBoundingClientRect();
  if (sbRect.height > 0 && ctrlRect.bottom > sbRect.top) {
    return Math.round(ctrlRect.bottom - sbRect.top);
  }
  return 152;
}

function resolveSidebarAppUrl(val) {
  if (!val || val === 'omniroute') {
    return currentOmniStatus?.baseUrl || 'http://127.0.0.1:20128';
  }
  const s = String(val).trim();
  if (/^https?:\/\//i.test(s)) return s;
  return `http://${s}`;
}

async function openAppInSidebar(urlOrKey) {
  const url = resolveSidebarAppUrl(urlOrKey || sbAppSelect.value);
  if (sbAppCustomUrl.value !== url && !url.startsWith('data:')) {
    sbAppCustomUrl.value = url;
  }
  const appsBtn = omniTabBtns.find((b) => b.getAttribute('data-omni-tab') === 'apps');
  if (appsBtn && currentSidebarTab !== 'apps') {
    appsBtn.click();
    return;
  }
  await window.revBrowser.sidebarApp.open({
    url,
    headerHeight: getSidebarAppHeaderHeight(),
  });
}

function setOmniSidebarOpen(open) {
  omniOpen = Boolean(open);
  omniSidebar.classList.toggle('open', omniOpen);
  omniBadge.classList.toggle('active', omniOpen);
  window.revBrowser.setRightSidebarWidth(omniOpen ? OMNI_SIDEBAR_WIDTH : 0);
  if (omniOpen) {
    refreshOmniStatus();
    refreshOmniStatsAndModels();
    refreshOmniLogs();
    if (currentSidebarTab === 'apps') {
      openAppInSidebar(sbAppCustomUrl.value || sbAppSelect.value);
    }
  } else {
    window.revBrowser.sidebarApp.setVisible({ visible: false });
  }
}

omniBadge.addEventListener('click', () => setOmniSidebarOpen(!omniOpen));
ytBadge.addEventListener('click', () => {
  setAppMode('youtube');
});
mcpBadge.addEventListener('click', () => {
  if (!omniOpen) setOmniSidebarOpen(true);
  const mcpTabBtn = omniTabBtns.find((b) => b.getAttribute('data-omni-tab') === 'mcp');
  if (mcpTabBtn) mcpTabBtn.click();
});
omniCloseBtn.addEventListener('click', () => setOmniSidebarOpen(false));
omniOpenDashBtn.addEventListener('click', () => {
  if (!omniOpen) setOmniSidebarOpen(true);
  sbAppSelect.value = 'omniroute';
  sbAppCustomUrl.value = '';
  openAppInSidebar('omniroute');
});
routerDashBtn.addEventListener('click', () => window.revBrowser.omniroute.openDashboard());

sbAppBackBtn.addEventListener('click', () => window.revBrowser.sidebarApp.back());
sbAppReloadBtn.addEventListener('click', () => window.revBrowser.sidebarApp.reload());
sbAppPopoutBtn.addEventListener('click', () => {
  const url = resolveSidebarAppUrl(sbAppCustomUrl.value || sbAppSelect.value);
  window.revBrowser.sidebarApp.popout(url);
});
sbAppSelect.addEventListener('change', () => {
  sbAppCustomUrl.value = '';
  openAppInSidebar(sbAppSelect.value);
});
sbAppGoBtn.addEventListener('click', () => {
  if (sbAppCustomUrl.value.trim()) {
    openAppInSidebar(sbAppCustomUrl.value.trim());
  }
});
sbAppCustomUrl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && sbAppCustomUrl.value.trim()) {
    openAppInSidebar(sbAppCustomUrl.value.trim());
  }
});

for (const btn of omniTabBtns) {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-omni-tab');
    currentSidebarTab = target;
    for (const b of omniTabBtns) b.classList.toggle('active', b === btn);
    for (const [k, pane] of Object.entries(omniPanes)) {
      pane.classList.toggle('active', k === target);
    }
    if (target === 'apps') {
      openAppInSidebar(sbAppCustomUrl.value || sbAppSelect.value);
    } else {
      window.revBrowser.sidebarApp.setVisible({ visible: false });
    }
    if (target === 'router') refreshOmniLogs();
    if (target === 'models') renderModelsList();
    if (target === 'mcp') refreshEmbeddedMcp();
    if (target === 'youtube') refreshYoutubeState();
    ytBadge.classList.toggle('active', omniOpen && target === 'youtube');
  });
}

let currentEmbeddedMcp = null;

function renderEmbeddedMcp(st) {
  if (!st) return;
  currentEmbeddedMcp = st;
  mcpText.textContent = st.running
    ? `MCP :${st.port}${st.requestCount > 0 ? ` (${st.requestCount})` : ''}`
    : 'MCP OFF';
  const mcpDotEl = mcpBadge.querySelector('.mcp-dot');
  if (mcpDotEl) {
    mcpDotEl.style.background = st.running ? '#48bb78' : '#f56565';
  }
  mcpStatusVal.textContent = st.running
    ? 'running (embedded)'
    : st.lastError
      ? `stopped (${st.lastError})`
      : 'stopped';
  mcpStatusVal.style.color = st.running ? '#68d391' : '#f56565';
  mcpEndpointVal.textContent = st.endpoint || 'http://127.0.0.1:9334/mcp';
  mcpStatsVal.textContent = `${st.toolsCount || 0} tools / ${st.requestCount || 0} reqs`;
  mcpToolsCountBadge.textContent = String(st.toolsCount || 0);

  if (Array.isArray(st.tools) && mcpToolsListBox.childElementCount !== st.tools.length) {
    mcpToolsListBox.innerHTML = '';
    for (const t of st.tools) {
      const row = document.createElement('div');
      row.className = 'model-item';
      row.style.flexDirection = 'column';
      row.style.alignItems = 'flex-start';
      row.style.gap = '3px';
      const nameEl = document.createElement('div');
      nameEl.className = 'model-id';
      nameEl.textContent = t.name;
      const descEl = document.createElement('div');
      descEl.style.fontSize = '11px';
      descEl.style.color = '#8b949e';
      descEl.textContent = t.description || '';
      row.appendChild(nameEl);
      row.appendChild(descEl);
      mcpToolsListBox.appendChild(row);
    }
  }
}

async function refreshEmbeddedMcp() {
  try {
    const st = await window.revBrowser.getEmbeddedMcpStatus();
    renderEmbeddedMcp(st);
  } catch {
    /* ignore */
  }
}

mcpCopyUrlBtn.addEventListener('click', async () => {
  const url = currentEmbeddedMcp?.endpoint || 'http://127.0.0.1:9334/mcp';
  await navigator.clipboard.writeText(url);
  mcpCopyFeedback.textContent = 'Đã copy URL!';
  setTimeout(() => (mcpCopyFeedback.textContent = ''), 2000);
});

mcpCopyJsonBtn.addEventListener('click', async () => {
  const url = currentEmbeddedMcp?.endpoint || 'http://127.0.0.1:9334/mcp';
  const cfg = JSON.stringify(
    {
      mcpServers: {
        'rev-browser': {
          url,
        },
      },
    },
    null,
    2
  );
  await navigator.clipboard.writeText(cfg);
  mcpCopyFeedback.textContent = 'Đã copy JSON!';
  setTimeout(() => (mcpCopyFeedback.textContent = ''), 2000);
});

function renderOmniStatus(st) {
  if (!st) return;
  currentOmniStatus = st;
  const state = st.status || 'stopped';
  omniDot.className = `omni-dot ${state}`;
  omniSidebarPill.className = `omni-pill ${state}`;
  omniSidebarPill.textContent = state.toUpperCase();

  if (state === 'running' || state === 'external') {
    omniBadgeText.textContent = `OmniRoute :${st.port}`;
  } else if (state === 'starting') {
    omniBadgeText.textContent = `OmniRoute ...`;
  } else if (state === 'error') {
    omniBadgeText.textContent = `OmniRoute ERR`;
  } else {
    omniBadgeText.textContent = `OmniRoute OFF`;
  }

  routerStatusVal.textContent = st.lastError ? `${state} (${st.lastError})` : state;
  routerApiVal.textContent = st.apiBaseUrl || `http://127.0.0.1:${st.port || 20128}/v1`;
  routerPidVal.textContent = `${st.pid || '-'} / ${st.port || 20128}`;
}

async function refreshOmniStatus() {
  try {
    const st = await window.revBrowser.omniroute.status();
    renderOmniStatus(st);
  } catch {
    /* ignore */
  }
}

async function refreshOmniLogs() {
  try {
    const lines = await window.revBrowser.omniroute.logs();
    routerLogBox.textContent = lines.length ? lines.join('\n') : 'Chưa có log.';
    routerLogBox.scrollTop = routerLogBox.scrollHeight;
  } catch {
    /* ignore */
  }
}

function renderModelsList() {
  const q = (modelsSearchInput.value || '').trim().toLowerCase();
  const filtered = q
    ? cachedModels.filter((m) => String(m.id || '').toLowerCase().includes(q))
    : cachedModels;

  if (!filtered.length) {
    modelsListBox.innerHTML = `<div style="color:#6e7681;font-size:12px;">${
      cachedModels.length ? 'Không tìm thấy model phù hợp.' : 'Chưa tải được danh sách model (hãy kiểm tra OmniRoute đã chạy chưa).'
    }</div>`;
    return;
  }

  modelsListBox.innerHTML = '';
  for (const m of filtered.slice(0, 120)) {
    const row = document.createElement('div');
    row.className = 'model-item';
    const idSpan = document.createElement('span');
    idSpan.className = 'model-id';
    idSpan.textContent = m.id;
    idSpan.title = m.id;

    const useBtn = document.createElement('button');
    useBtn.className = 'mini-btn primary';
    useBtn.textContent = 'Dùng';
    useBtn.onclick = () => {
      copilotModelCustom.value = m.id;
      if ([...copilotModelSelect.options].some((o) => o.value === m.id)) {
        copilotModelSelect.value = m.id;
      }
      omniTabBtns[0].click();
    };

    row.appendChild(idSpan);
    row.appendChild(useBtn);
    modelsListBox.appendChild(row);
  }
}

async function refreshOmniStatsAndModels() {
  try {
    const models = await window.revBrowser.omniroute.listModels();
    cachedModels = Array.isArray(models) ? models : [];
    statModelsCount.textContent = String(cachedModels.length);

    const prev = copilotModelSelect.value;
    copilotModelSelect.innerHTML = '<option value="">-- Chọn Model OmniRoute --</option>';
    for (const m of cachedModels) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id;
      copilotModelSelect.appendChild(opt);
    }
    if (prev && [...copilotModelSelect.options].some((o) => o.value === prev)) {
      copilotModelSelect.value = prev;
    } else if (currentOmniStatus?.defaultModel && [...copilotModelSelect.options].some((o) => o.value === currentOmniStatus.defaultModel)) {
      copilotModelSelect.value = currentOmniStatus.defaultModel;
    }
    renderModelsList();
  } catch {
    statModelsCount.textContent = '-';
  }

  try {
    const pRes = await window.revBrowser.omniroute.listProviders();
    statProvidersCount.textContent = pRes?.ok ? String(pRes.providers.length) : '-';
  } catch {
    statProvidersCount.textContent = '-';
  }

  try {
    const cRes = await window.revBrowser.omniroute.listCombos();
    statCombosCount.textContent = cRes?.ok ? String(cRes.combos.length) : '-';
  } catch {
    statCombosCount.textContent = '-';
  }
}

routerStartBtn.addEventListener('click', async () => {
  await window.revBrowser.omniroute.start();
  await refreshOmniLogs();
  await refreshOmniStatsAndModels();
});
routerStopBtn.addEventListener('click', async () => {
  await window.revBrowser.omniroute.stop();
  await refreshOmniLogs();
});
routerRestartBtn.addEventListener('click', async () => {
  await window.revBrowser.omniroute.restart();
  await refreshOmniLogs();
  await refreshOmniStatsAndModels();
});
routerRefreshLogsBtn.addEventListener('click', refreshOmniLogs);
routerClearLogsBtn.addEventListener('click', async () => {
  await window.revBrowser.omniroute.clearLogs();
  await refreshOmniLogs();
});

copilotRefreshModels.addEventListener('click', refreshOmniStatsAndModels);
modelsReloadBtn.addEventListener('click', refreshOmniStatsAndModels);
modelsSearchInput.addEventListener('input', renderModelsList);

async function loadOmniConfigToForm() {
  try {
    const cfg = await window.revBrowser.omniroute.getConfig();
    cfgPortInput.value = cfg.port || 20128;
    cfgApiKeyInput.value = cfg.apiKey || '';
    cfgDefaultModelInput.value = cfg.defaultModel || '';
    cfgAutoStartInput.checked = cfg.autoStart !== false;
    if (cfg.defaultModel && !copilotModelCustom.value) {
      copilotModelCustom.value = cfg.defaultModel;
    }
  } catch {
    /* ignore */
  }
}

cfgSaveBtn.addEventListener('click', async () => {
  const updated = await window.revBrowser.omniroute.setConfig({
    port: Number(cfgPortInput.value) || 20128,
    apiKey: cfgApiKeyInput.value,
    defaultModel: cfgDefaultModelInput.value,
    autoStart: cfgAutoStartInput.checked,
  });
  cfgSaveStatus.textContent = 'Đã lưu!';
  setTimeout(() => {
    cfgSaveStatus.textContent = '';
  }, 2000);
  if (updated.defaultModel) {
    copilotModelCustom.value = updated.defaultModel;
  }
});

function appendChatBubble(role, text, metaText = '') {
  const div = document.createElement('div');
  div.className = `chat-msg ${role}`;
  if (metaText) {
    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    meta.textContent = metaText;
    div.appendChild(meta);
  }
  const body = document.createElement('div');
  body.textContent = text;
  div.appendChild(body);
  copilotMessages.appendChild(div);
  copilotMessages.scrollTop = copilotMessages.scrollHeight;
  return div;
}

async function sendCopilotMessage(customText = null) {
  const text = (customText !== null ? customText : copilotInput.value).trim();
  if (!text) return;

  const model = (copilotModelCustom.value || copilotModelSelect.value || '').trim();
  if (customText === null) copilotInput.value = '';

  appendChatBubble('user', text);
  chatHistory.push({ role: 'user', content: text });

  copilotSendBtn.disabled = true;
  const thinkingBubble = appendChatBubble('assistant', 'Đang suy nghĩ qua OmniRoute...', model || 'default');

  try {
    const res = await window.revBrowser.omniroute.chat({
      model,
      messages: chatHistory.slice(-12),
      includePageContext: copilotAttachPage.checked,
    });
    thinkingBubble.remove();
    const meta = `${res.model || model} • ${res.latencyMs || 0}ms`;
    appendChatBubble('assistant', res.content || '(empty)', meta);
    chatHistory.push({ role: 'assistant', content: res.content || '' });
  } catch (err) {
    thinkingBubble.remove();
    appendChatBubble('error', err?.message || String(err), 'Lỗi OmniRoute');
  } finally {
    copilotSendBtn.disabled = false;
  }
}

copilotSendBtn.addEventListener('click', () => sendCopilotMessage());
copilotInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendCopilotMessage();
  }
});
copilotClearChat.addEventListener('click', () => {
  chatHistory = [];
  copilotMessages.innerHTML = '';
  appendChatBubble('assistant', 'Đã xóa lịch sử trò chuyện.', 'REV 2 × OmniRoute');
});
for (const chip of quickChips) {
  chip.addEventListener('click', () => {
    const prompt = chip.getAttribute('data-prompt');
    if (prompt) sendCopilotMessage(prompt);
  });
}

// ---------------- YouTube Auto-Uploader ----------------

let ytSelectedVideos = [];
let ytSelectedThumb = '';
let ytFeedbackTimer = null;

function setYtFeedback(msg, isError = false) {
  ytFormFeedback.textContent = msg;
  ytFormFeedback.style.color = isError ? '#fca5a5' : '#68d391';
  if (ytFeedbackTimer) clearTimeout(ytFeedbackTimer);
  if (msg) {
    ytFeedbackTimer = setTimeout(() => {
      ytFormFeedback.textContent = '';
    }, 3500);
  }
}

function ytStatusLabel(status) {
  const map = {
    pending: 'Đang chờ',
    running: 'Đang đăng',
    done: 'Hoàn tất',
    ready_for_review: 'Chờ duyệt',
    error: 'Lỗi',
    cancelled: 'Đã dừng',
  };
  return map[status] || status;
}

function renderYoutubeState(state) {
  if (!state) return;
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const logs = Array.isArray(state.logs) ? state.logs : [];
  const pendingCount = jobs.filter((j) => j.status === 'pending').length;

  ytDot.style.display = state.running ? 'inline-block' : 'none';
  ytDot.classList.toggle('running', Boolean(state.running));
  if (state.running) {
    ytBadgeText.textContent = 'YT Đang đăng...';
    ytStatusText.textContent = state.stopRequested ? 'Đang dừng...' : 'Đang tự động đăng video...';
    ytStatusText.style.color = '#facc15';
  } else if (pendingCount > 0) {
    ytBadgeText.textContent = `Auto YouTube (${pendingCount}) →`;
    ytStatusText.textContent = `Sẵn sàng (${pendingCount} video đang chờ)`;
    ytStatusText.style.color = '#93c5fd';
  } else {
    ytBadgeText.textContent = 'Auto YouTube →';
    ytStatusText.textContent = 'Sẵn sàng';
    ytStatusText.style.color = '#68d391';
  }

  ytStartQueueBtn.disabled = Boolean(state.running) || pendingCount === 0;
  ytStopQueueBtn.disabled = !state.running;
  ytQueueCount.textContent = String(jobs.length);

  ytQueueList.innerHTML = '';
  if (!jobs.length) {
    ytQueueList.innerHTML = '<div style="color:#64748b;font-size:11.5px;padding:4px 2px;">Chưa có video nào trong hàng đợi.</div>';
  } else {
    for (const job of jobs) {
      const card = document.createElement('div');
      card.className = 'yt-job-card';

      const top = document.createElement('div');
      top.className = 'yt-job-top';

      const title = document.createElement('div');
      title.className = 'yt-job-title';
      title.title = job.title;
      title.textContent = job.title;

      const pill = document.createElement('span');
      pill.className = `yt-status-pill ${job.status || 'pending'}`;
      pill.textContent = ytStatusLabel(job.status);

      top.appendChild(title);
      top.appendChild(pill);
      card.appendChild(top);

      const meta = document.createElement('div');
      meta.className = 'yt-job-meta';
      const visText = job.visibility === 'schedule' && job.scheduleDate
        ? `Hẹn giờ ${job.scheduleDate} ${job.scheduleTime || ''}`.trim()
        : job.visibility;
      meta.textContent = `${job.fileName || ''} • ${visText}${job.step ? ` — ${job.step}` : ''}${job.progress ? ` (${job.progress})` : ''}`;
      card.appendChild(meta);

      if (job.videoUrl) {
        const link = document.createElement('a');
        link.className = 'yt-link';
        link.textContent = job.videoUrl;
        link.addEventListener('click', (e) => {
          e.preventDefault();
          window.revBrowser.newTab(job.videoUrl);
        });
        card.appendChild(link);
      }

      if (job.error) {
        const errEl = document.createElement('div');
        errEl.className = 'yt-job-err';
        errEl.textContent = job.error;
        card.appendChild(errEl);
      }

      const actions = document.createElement('div');
      actions.className = 'omni-btn-group';
      if (job.status === 'error' || job.status === 'cancelled') {
        const retryBtn = document.createElement('button');
        retryBtn.className = 'mini-btn primary';
        retryBtn.textContent = 'Thử lại';
        retryBtn.onclick = () => window.revBrowser.youtube.retry(job.id);
        actions.appendChild(retryBtn);
      }
      if (job.status !== 'running') {
        const rmBtn = document.createElement('button');
        rmBtn.className = 'mini-btn danger';
        rmBtn.textContent = 'Xóa';
        rmBtn.onclick = () => window.revBrowser.youtube.remove(job.id);
        actions.appendChild(rmBtn);
      }
      if (actions.childNodes.length) {
        card.appendChild(actions);
      }

      ytQueueList.appendChild(card);
    }
  }

  if (!logs.length) {
    ytLogBox.textContent = 'Chưa có nhật ký.';
  } else {
    ytLogBox.textContent = logs
      .map((l) => `[${(l.ts || '').slice(11, 19)}] [${(l.level || 'info').toUpperCase()}] ${l.message}`)
      .join('\n');
    ytLogBox.scrollTop = ytLogBox.scrollHeight;
  }
}

async function refreshYoutubeState() {
  if (!window.revBrowser?.youtube) return;
  try {
    const st = await window.revBrowser.youtube.getState();
    renderYoutubeState(st);
  } catch {
    /* ignore */
  }
}

ytTitleInput.addEventListener('input', () => {
  ytTitleCount.textContent = `${ytTitleInput.value.length}/100`;
});

ytVisibilitySelect.addEventListener('change', () => {
  ytScheduleRow.style.display = ytVisibilitySelect.value === 'schedule' ? 'grid' : 'none';
});

ytPickVideosBtn.addEventListener('click', async () => {
  const files = await window.revBrowser.youtube.pickVideos();
  if (!files || !files.length) return;
  ytSelectedVideos = files;
  if (files.length === 1) {
    const name = files[0].split(/[\\/]/).pop();
    ytVideoPathDisplay.textContent = name;
    ytVideoPathDisplay.title = files[0];
    if (!ytTitleInput.value.trim()) {
      const clean = name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim().slice(0, 100);
      ytTitleInput.value = clean;
      ytTitleCount.textContent = `${ytTitleInput.value.length}/100`;
    }
  } else {
    ytVideoPathDisplay.textContent = `Đã chọn ${files.length} video`;
    ytVideoPathDisplay.title = files.join('\n');
  }
});

ytPickThumbBtn.addEventListener('click', async () => {
  const file = await window.revBrowser.youtube.pickThumbnail();
  if (!file) return;
  ytSelectedThumb = file;
  ytThumbPathDisplay.textContent = file.split(/[\\/]/).pop();
  ytThumbPathDisplay.title = file;
});

ytClearThumbBtn.addEventListener('click', () => {
  ytSelectedThumb = '';
  ytThumbPathDisplay.textContent = 'Tùy chọn (.jpg, .png, .webp)';
  ytThumbPathDisplay.title = '';
});

async function submitYoutubeVideos({ startImmediately }) {
  if (!ytSelectedVideos.length) {
    setYtFeedback('Hãy chọn ít nhất 1 file video!', true);
    return;
  }
  const visibility = ytVisibilitySelect.value;
  if (visibility === 'schedule' && !ytScheduleDate.value) {
    setYtFeedback('Hãy chọn ngày hẹn giờ!', true);
    return;
  }

  try {
    for (let i = 0; i < ytSelectedVideos.length; i++) {
      const videoPath = ytSelectedVideos[i];
      const useCustomTitle = ytSelectedVideos.length === 1 && ytTitleInput.value.trim();
      await window.revBrowser.youtube.enqueue({
        job: {
          videoPath,
          thumbnailPath: ytSelectedThumb,
          title: useCustomTitle ? ytTitleInput.value.trim() : '',
          description: ytDescInput.value.trim(),
          tags: ytTagsInput.value.trim(),
          madeForKids: ytKidsSelect.value === 'true',
          aiContent: ytAiContentSelect ? ytAiContentSelect.value : 'no',
          endScreenMode: ytEndScreenSelect ? ytEndScreenSelect.value : 'auto_best',
          cardsEnabled: ytCardsCheck ? ytCardsCheck.checked : true,
          cardsCount: ytCardsCountSelect ? Number(ytCardsCountSelect.value) || 3 : 3,
          cardsType: ytCardsTypeSelect ? ytCardsTypeSelect.value : 'video',
          visibility,
          scheduleDate: ytScheduleDate.value,
          scheduleTime: ytScheduleTime.value,
          autoPublish: ytAutoPublishCheck.checked,
        },
        startImmediately: startImmediately && i === ytSelectedVideos.length - 1,
        prepend: startImmediately && ytSelectedVideos.length === 1,
      });
    }
    const count = ytSelectedVideos.length;
    ytSelectedVideos = [];
    ytVideoPathDisplay.textContent = 'Chưa chọn video (.mp4, .mov, .mkv...)';
    ytVideoPathDisplay.title = '';
    ytTitleInput.value = '';
    ytTitleCount.textContent = '0/100';
    setYtFeedback(startImmediately ? `Đang đăng ${count} video...` : `Đã thêm ${count} video vào hàng đợi!`);
  } catch (err) {
    setYtFeedback(err?.message || String(err), true);
  }
}

ytAddQueueBtn.addEventListener('click', () => submitYoutubeVideos({ startImmediately: false }));
ytPostNowBtn.addEventListener('click', () => submitYoutubeVideos({ startImmediately: true }));
ytOpenDashBtn.addEventListener('click', () => window.revBrowser.youtube.openDashboard());
ytOpenStudioBtn.addEventListener('click', () => window.revBrowser.youtube.openStudio());
ytStartQueueBtn.addEventListener('click', () => window.revBrowser.youtube.start());
ytStopQueueBtn.addEventListener('click', () => window.revBrowser.youtube.stop());
ytClearFinishedBtn.addEventListener('click', () => window.revBrowser.youtube.clearFinished());
ytClearLogsBtn.addEventListener('click', () => window.revBrowser.youtube.clearLogs());

// ---------------- 50/50 Split-Screen Launcher & App Mode ----------------

let currentAppMode = 'launcher'; // 'launcher' | 'youtube' | 'browser'

async function setAppMode(mode) {
  currentAppMode = mode;
  if (mode === 'launcher') {
    document.body.classList.remove('mode-youtube');
    document.body.classList.remove('mode-muse');
    revSplitLauncher.classList.remove('hidden');
    if (omniOpen) setOmniSidebarOpen(false);
    await window.revBrowser.setTabsHidden(true);
    return;
  }

  revSplitLauncher.classList.add('hidden');
  await window.revBrowser.setTabsHidden(false);

  if (mode === 'youtube') {
    document.body.classList.remove('mode-muse');
    document.body.classList.add('mode-youtube');
    if (omniOpen) setOmniSidebarOpen(false);
    await window.revBrowser.setRightSidebarWidth(0);
    await window.revBrowser.setToolbarHeight(52);
    ytModeDashBtn.classList.add('active');
    ytModeAccountsBtn.classList.remove('active');
    ytModeStudioBtn.classList.remove('active');
    await window.revBrowser.youtube.openDashboard();
    return;
  }

  if (mode === 'muse') {
    document.body.classList.remove('mode-youtube');
    document.body.classList.add('mode-muse');
    if (omniOpen) setOmniSidebarOpen(false);
    await window.revBrowser.setRightSidebarWidth(0);
    await window.revBrowser.setToolbarHeight(52);
    const port = currentEmbeddedMcp?.port || 9334;
    const museUrl = `http://127.0.0.1:${port}/muse`;
    const state = await window.revBrowser.getState();
    const existing = (state.tabs || []).find((t) => String(t.url || '').startsWith(museUrl));
    if (existing) {
      await window.revBrowser.switchTab(existing.id);
    } else {
      await window.revBrowser.newTab(museUrl);
    }
    return;
  }

  // mode === 'browser'
  document.body.classList.remove('mode-youtube');
  document.body.classList.remove('mode-muse');
  updateToolbarHeight();
  const state = await window.revBrowser.getState();
  const browserTabs = (state.tabs || []).filter((t) => !isDedicatedAppTab(t));
  const activeTab = (state.tabs || []).find((t) => t.id === state.activeTabId);
  if (!activeTab || isDedicatedAppTab(activeTab)) {
    if (browserTabs.length > 0) {
      await window.revBrowser.switchTab(browserTabs[0].id);
    } else {
      await window.revBrowser.newTab();
    }
  }
  const fresh = await window.revBrowser.getState();
  renderTabs({ tabs: fresh.tabs, activeTabId: fresh.activeTabId });
}

chooseAutoYoutube.addEventListener('click', () => setAppMode('youtube'));
let museComponentInstalled = true;
if (chooseMuseStudio) {
  chooseMuseStudio.addEventListener('click', async () => {
    if (!museComponentInstalled) {
      const cta = chooseMuseStudio.querySelector('.split-cta');
      if (cta) { cta.disabled = true; cta.textContent = 'Đang tải Muse Studio…'; }
      try {
        await installComponentById('muse-studio');
        museComponentInstalled = true;
        if (cta) { cta.disabled = false; cta.innerHTML = 'Vào Muse Studio &rarr;'; }
      } catch (err) {
        if (cta) { cta.disabled = false; cta.innerHTML = '&#8595; Thử tải lại Muse Studio'; }
        alert('Không tải được Muse Studio: ' + (err?.message || err));
        return;
      }
    }
    setAppMode('muse');
  });
}
chooseRevBrowser.addEventListener('click', () => setAppMode('browser'));

// Check if optional muse-studio component is installed; if installed, run every-launch HMA + License check & 1-time prompt
(async () => {
  const hmaModal = document.getElementById('revHmaOnboardingModal');
  const hmaCheckbox = document.getElementById('revHmaUseCheckbox');
  const hmaLicBadge = document.getElementById('revHmaLicenseBadge');
  const hmaConfirmBtn = document.getElementById('revHmaConfirmBtn');
  const hmaDeclineBtn = document.getElementById('revHmaDeclineBtn');

  const closeHmaModal = async () => {
    if (!hmaModal) return;
    hmaModal.classList.remove('open');
    const inLauncher =
      currentAppMode === 'launcher' ||
      (revSplitLauncher && !revSplitLauncher.classList.contains('hidden'));
    if (!inLauncher) {
      try { await window.revBrowser?.setTabsHidden?.(false); } catch {}
    } else {
      try { await window.revBrowser?.setTabsHidden?.(true); } catch {}
    }
  };

  const submitRevHmaChoice = async (enabled) => {
    if (hmaConfirmBtn) hmaConfirmBtn.disabled = true;
    if (hmaDeclineBtn) hmaDeclineBtn.disabled = true;
    try {
      const res = await fetch('http://127.0.0.1:9334/api/muse/hma/onboarding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: Boolean(enabled) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        if (data.error) alert(data.error);
      }
    } catch {} finally {
      if (hmaConfirmBtn) hmaConfirmBtn.disabled = false;
      if (hmaDeclineBtn) hmaDeclineBtn.disabled = false;
    }
    await closeHmaModal();
  };

  hmaConfirmBtn?.addEventListener('click', () => submitRevHmaChoice(hmaCheckbox ? hmaCheckbox.checked : true));
  hmaDeclineBtn?.addEventListener('click', () => submitRevHmaChoice(false));

  // Retry briefly while embedded MCP server on 127.0.0.1:9334 finishes binding on startup
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const res = await fetch('http://127.0.0.1:9334/api/components/status');
      if (!res.ok) throw new Error('not ready');
      const data = await res.json();
      const comp = (data.items || []).find((i) => i.id === 'muse-studio');
      if (!comp || !comp.installed) {
        museComponentInstalled = false;
        if (chooseMuseStudio) {
          const cta = chooseMuseStudio.querySelector('.split-cta');
          if (cta) cta.innerHTML = '&#8595; Tải &amp; Cài Muse Studio (59 KB)';
        }
        return;
      }

      // Every time the app opens, re-check HMA installation + active HMA License (auto-disables if uninstalled/unlicensed)
      const hmaRes = await fetch('http://127.0.0.1:9334/api/muse/hma/startup-check', { method: 'POST' });
      if (hmaRes.ok) {
        const hmaCheck = await hmaRes.json();
        if (hmaCheck?.shouldPromptOnboarding && hmaCheck?.usable && hmaModal) {
          const h = hmaCheck.hma || {};
          if (hmaLicBadge) {
            hmaLicBadge.textContent = h.walletKeyMasked
              ? `(${h.licenseType || 'active'} · ${h.walletKeyMasked})`
              : `(${h.licenseType || 'active'})`;
          }
          if (hmaCheckbox) hmaCheckbox.checked = true;
          hmaModal.classList.add('open');
          try { await window.revBrowser?.setTabsHidden?.(true); } catch {}
        }
      }
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 900));
    }
  }
})();
btnModeSwitch.addEventListener('click', () => setAppMode('launcher'));
document.getElementById('museModeMcpBtn')?.addEventListener('click', async () => {
  const willOpen = !ytMcpModal.classList.contains('open');
  ytMcpModal.classList.toggle('open', willOpen);
  if (willOpen) {
    await window.revBrowser.setTabsHidden(true);
    await refreshYtNgrokStatus();
    await refreshComponentsStatus();
  } else {
    await window.revBrowser.setTabsHidden(false);
  }
});
document.getElementById('museModeTrayBtn')?.addEventListener('click', () => window.revBrowser.minimizeToTray());
document.getElementById('ytModeTrayBtn')?.addEventListener('click', () => window.revBrowser.minimizeToTray());
document.getElementById('museModeSplitBtn')?.addEventListener('click', () => setAppMode('launcher'));
ytModeSplitBtn.addEventListener('click', () => setAppMode('launcher'));
ytModeDashBtn.addEventListener('click', async () => {
  ytModeDashBtn.classList.add('active');
  ytModeAccountsBtn.classList.remove('active');
  ytModeStudioBtn.classList.remove('active');
  await window.revBrowser.youtube.openDashboard();
  await window.revBrowser.navigate('http://127.0.0.1:9334/youtube');
});
ytModeAccountsBtn.addEventListener('click', async () => {
  ytModeAccountsBtn.classList.add('active');
  ytModeDashBtn.classList.remove('active');
  ytModeStudioBtn.classList.remove('active');
  await window.revBrowser.youtube.openDashboard();
  await window.revBrowser.navigate('http://127.0.0.1:9334/youtube?view=accounts');
});
ytModeStudioBtn.addEventListener('click', async () => {
  ytModeStudioBtn.classList.add('active');
  ytModeDashBtn.classList.remove('active');
  ytModeAccountsBtn.classList.remove('active');
  await window.revBrowser.youtube.openStudio();
});

// Compact MCP & Ngrok popup inside Auto YouTube header
let currentYtMcpUrl = '';
let currentYtLocalMcpUrl = 'http://127.0.0.1:9334/mcp';

function setYtMcpFeedback(msg, isError = false) {
  ytMcpFeedback.textContent = msg;
  ytMcpFeedback.style.color = isError ? '#f87171' : '#4ade80';
  if (msg) setTimeout(() => { if (ytMcpFeedback.textContent === msg) ytMcpFeedback.textContent = ''; }, 3500);
}

async function refreshYtNgrokStatus() {
  try {
    const res = await fetch('http://127.0.0.1:9334/api/ngrok/status');
    const st = await res.json();
    currentYtLocalMcpUrl = st.localMcpUrl || 'http://127.0.0.1:9334/mcp';
    currentYtMcpUrl = st.running && st.mcpUrl ? st.mcpUrl : '';
    ytLocalMcpUrlDisplay.textContent = currentYtLocalMcpUrl;
    ytMcpUrlDisplay.textContent = currentYtMcpUrl || 'Chưa bật ngrok';
    ytCopyMcpUrlBtn.disabled = !currentYtMcpUrl;
    ytCopyMcpJsonBtn.disabled = !currentYtMcpUrl;
    ytNgrokTokenMask.textContent = st.maskedToken || 'chưa đặt';
    ytMcpDot.classList.toggle('live', Boolean(st.running));
    if (st.running) {
      ytNgrokBadge.textContent = `NGROK LIVE · ${st.toolsCount || 0} tools`;
      ytNgrokBadge.style.color = '#4ade80';
      ytNgrokBadge.style.borderColor = '#166534';
      ytNgrokBadge.style.background = '#052e16';
    } else {
      ytNgrokBadge.textContent = `LOCAL · ${st.toolsCount || 0} tools`;
      ytNgrokBadge.style.color = '#a1a1aa';
      ytNgrokBadge.style.borderColor = '#27272a';
      ytNgrokBadge.style.background = '#18181b';
    }
  } catch {
    ytNgrokBadge.textContent = 'OFFLINE';
    ytNgrokBadge.style.color = '#f87171';
    ytMcpDot.classList.remove('live');
  }
}

ytModeMcpBtn.addEventListener('click', async () => {
  const willOpen = !ytMcpModal.classList.contains('open');
  ytMcpModal.classList.toggle('open', willOpen);
  if (willOpen) {
    await window.revBrowser.setTabsHidden(true);
    await refreshYtNgrokStatus();
  } else {
    await window.revBrowser.setTabsHidden(false);
  }
});

async function closeYtMcpModal() {
  ytMcpModal.classList.remove('open');
  if (currentAppMode === 'youtube' || currentAppMode === 'muse') {
    await window.revBrowser.setTabsHidden(false);
  }
}

ytMcpCloseBtn.addEventListener('click', closeYtMcpModal);
ytMcpModal.addEventListener('click', (e) => {
  if (e.target === ytMcpModal) closeYtMcpModal();
});

ytCopyLocalUrlBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(currentYtLocalMcpUrl);
  setYtMcpFeedback('Đã copy link MCP Local!');
});

ytCopyLocalJsonBtn.addEventListener('click', () => {
  const json = JSON.stringify({ mcpServers: { 'rev-youtube': { url: currentYtLocalMcpUrl } } }, null, 2);
  navigator.clipboard.writeText(json);
  setYtMcpFeedback('Đã copy JSON Local!');
});

ytCopyMcpUrlBtn.addEventListener('click', () => {
  if (!currentYtMcpUrl) return;
  navigator.clipboard.writeText(currentYtMcpUrl);
  setYtMcpFeedback('Đã copy link MCP Ngrok!');
});

ytCopyMcpJsonBtn.addEventListener('click', () => {
  if (!currentYtMcpUrl) return;
  const json = JSON.stringify({ mcpServers: { 'rev-youtube': { url: currentYtMcpUrl } } }, null, 2);
  navigator.clipboard.writeText(json);
  setYtMcpFeedback('Đã copy JSON Ngrok!');
});

ytNgrokRestartBtn.addEventListener('click', async () => {
  ytNgrokRestartBtn.disabled = true;
  ytNgrokRestartBtn.textContent = 'Đang restart...';
  try {
    const token = ytNgrokTokenInput.value.trim();
    const res = await fetch('http://127.0.0.1:9334/api/ngrok/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const st = await res.json();
    if (!res.ok) throw new Error(st.error || 'Lỗi restart ngrok');
    ytNgrokTokenInput.value = '';
    await refreshYtNgrokStatus();
    setYtMcpFeedback(st.running ? 'Ngrok đã chạy lại!' : (st.error || 'Chưa mở được tunnel'), !st.running);
  } catch (err) {
    setYtMcpFeedback(err.message, true);
  } finally {
    ytNgrokRestartBtn.disabled = false;
    ytNgrokRestartBtn.textContent = 'Lưu & Restart Ngrok';
  }
});

// Check ngrok dot on startup
setTimeout(refreshYtNgrokStatus, 1500);

// GitHub Auto-Updater UI
let pendingUpdateInfo = null;
ytCheckUpdateBtn.addEventListener('click', async () => {
  ytCheckUpdateBtn.disabled = true;
  ytCheckUpdateBtn.textContent = 'Đang kiểm tra...';
  try {
    const res = await fetch('http://127.0.0.1:9334/api/update/check');
    const info = await res.json();
    pendingUpdateInfo = info;
    if (!info.ok) {
      ytUpdateStatus.textContent = info.error || 'Lỗi kiểm tra';
      ytInstallUpdateBtn.style.display = 'none';
    } else if (info.updateAvailable && info.installerUrl) {
      ytUpdateStatus.textContent = `Có bản mới v${info.latestVersion} (${info.installerSizeMB || '?'} MB)`;
      ytUpdateStatus.style.color = '#4ade80';
      ytInstallUpdateBtn.innerHTML = '&#8595; Tải &amp; Cài';
      ytInstallUpdateBtn.style.display = 'inline-flex';
    } else {
      ytUpdateStatus.textContent = `Đã mới nhất · v${info.currentVersion}`;
      ytUpdateStatus.style.color = '#a1a1aa';
      ytInstallUpdateBtn.style.display = 'none';
    }
  } catch (err) {
    ytUpdateStatus.textContent = err.message;
  } finally {
    ytCheckUpdateBtn.disabled = false;
    ytCheckUpdateBtn.innerHTML = '&#8635; Kiểm tra cập nhật';
  }
});

ytInstallUpdateBtn.addEventListener('click', async () => {
  if (!pendingUpdateInfo?.installerUrl) return;
  const progressWrap = document.getElementById('ytUpdateProgressWrap');
  const progressText = document.getElementById('ytUpdateProgressText');
  const progressPct = document.getElementById('ytUpdateProgressPct');
  const progressFill = document.getElementById('ytUpdateProgressFill');
  ytInstallUpdateBtn.disabled = true;
  ytInstallUpdateBtn.textContent = 'Đang tải...';
  if (progressWrap) progressWrap.style.display = 'flex';
  if (progressText) progressText.textContent = 'Đang kết nối GitHub...';
  if (progressPct) progressPct.textContent = '0%';
  if (progressFill) progressFill.style.width = '0%';

  try {
    const res = await fetch('http://127.0.0.1:9334/api/update/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        async: true,
        installerUrl: pendingUpdateInfo.installerUrl,
        installerName: pendingUpdateInfo.installerName,
      }),
    });
    const startOut = await res.json();
    if (!res.ok || !startOut.ok) throw new Error(startOut.error || 'Lỗi bắt đầu tải bản cập nhật');

    while (true) {
      await new Promise((r) => setTimeout(r, 400));
      const pRes = await fetch('http://127.0.0.1:9334/api/update/progress');
      const p = await pRes.json();
      if (p.error) throw new Error(p.error);
      const pct = Number(p.percent || 0);
      if (progressFill) progressFill.style.width = `${pct}%`;
      if (progressPct) progressPct.textContent = `${pct}%`;
      if (progressText) {
        progressText.textContent = p.totalMB > 0
          ? `Đang tải: ${p.downloadedMB} / ${p.totalMB} MB (${p.speedMBps} MB/s)`
          : `Đang tải: ${p.downloadedMB || 0} MB...`;
      }
      if (p.done) {
        if (progressText) progressText.textContent = 'Tải xong! Đang mở trình cài đặt...';
        setYtMcpFeedback('Đã tải xong & mở trình cài đặt!');
        break;
      }
      if (!p.active && !p.done) break;
    }
  } catch (err) {
    if (progressText) progressText.textContent = err.message;
    setYtMcpFeedback(err.message, true);
  } finally {
    ytInstallUpdateBtn.disabled = false;
    ytInstallUpdateBtn.innerHTML = '&#8595; Tải &amp; Cài';
  }
});

// Components (Ghidra, REA, dnSpy, OmniRoute) Downloader UI
const ytInstallCompBtn = document.getElementById('ytInstallCompBtn');
const ytCompPills = document.getElementById('ytCompPills');
const ytCompProgressWrap = document.getElementById('ytCompProgressWrap');
const ytCompProgressText = document.getElementById('ytCompProgressText');
const ytCompProgressPct = document.getElementById('ytCompProgressPct');
const ytCompProgressFill = document.getElementById('ytCompProgressFill');

async function refreshComponentsStatus() {
  try {
    const res = await fetch('http://127.0.0.1:9334/api/components/status');
    const data = await res.json();
    if (!data?.ok) return data;
    if (ytCompPills && Array.isArray(data.items)) {
      ytCompPills.innerHTML = data.items
        .map((c) =>
          c.installed
            ? `<span class="yt-comp-pill installed" title="${c.label} đã cài">&#10003; ${c.label}</span>`
            : `<button type="button" class="yt-comp-pill clickable" data-comp-id="${c.id}" title="Bấm để tải riêng ${c.label}">&#8595; ${c.label}</button>`
        )
        .join('');
    }
    if (ytInstallCompBtn) {
      if (data.missingCount === 0) {
        ytInstallCompBtn.disabled = true;
        ytInstallCompBtn.textContent = 'Đã đủ Components';
      } else if (!data.installState?.active) {
        ytInstallCompBtn.disabled = false;
        ytInstallCompBtn.innerHTML = `&#8595; Tải tất cả (${data.missingCount})`;
      }
    }
    return data;
  } catch {
    return null;
  }
}

async function installComponentById(targetId = 'all') {
  if (ytInstallCompBtn) {
    ytInstallCompBtn.disabled = true;
    ytInstallCompBtn.textContent = 'Đang tải...';
  }
  if (ytCompProgressWrap) ytCompProgressWrap.style.display = 'flex';
  if (ytCompProgressText) ytCompProgressText.textContent = targetId === 'all' ? 'Đang bắt đầu tải tất cả...' : `Đang bắt đầu tải ${targetId}...`;
  if (ytCompProgressPct) ytCompProgressPct.textContent = '0%';
  if (ytCompProgressFill) ytCompProgressFill.style.width = '0%';

  try {
    const startRes = await fetch('http://127.0.0.1:9334/api/components/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: targetId }),
    });
    const startOut = await startRes.json();
    if (!startRes.ok || !startOut.ok) throw new Error(startOut.error || 'Lỗi bắt đầu tải components');
    if (startOut.nothingToInstall) {
      if (ytCompProgressText) ytCompProgressText.textContent = startOut.message;
      await refreshComponentsStatus();
      return;
    }

    while (true) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await refreshComponentsStatus();
      const p = st?.installState;
      if (!p) break;
      if (p.phase === 'error') throw new Error(p.error || 'Lỗi tải component');
      const pct = Number(p.percent || 0);
      if (ytCompProgressFill) ytCompProgressFill.style.width = `${pct}%`;
      if (ytCompProgressPct) ytCompProgressPct.textContent = `${pct}%`;
      if (ytCompProgressText) {
        if (p.phase === 'extracting') {
          ytCompProgressText.textContent = `[${p.queueIndex}/${p.queueTotal}] Đang giải nén ${p.currentLabel}...`;
        } else if (p.phase === 'done') {
          ytCompProgressText.textContent = 'Đã tải & giải nén xong!';
        } else {
          ytCompProgressText.textContent = `[${p.queueIndex}/${p.queueTotal}] Đang tải ${p.currentLabel} (${p.downloadedMB}/${p.totalMB} MB · ${p.speedMBps} MB/s)`;
        }
      }
      if (!p.active) break;
    }
  } finally {
    await refreshComponentsStatus();
  }
}

if (ytCompPills) {
  ytCompPills.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-comp-id]');
    if (!btn) return;
    const compId = btn.getAttribute('data-comp-id');
    try {
      await installComponentById(compId);
      setYtMcpFeedback(`Đã cài xong ${compId}!`);
    } catch (err) {
      if (ytCompProgressText) ytCompProgressText.textContent = err.message;
      setYtMcpFeedback(err.message, true);
    }
  });
}

if (ytInstallCompBtn) {
  ytInstallCompBtn.addEventListener('click', async () => {
    try {
      await installComponentById('all');
    } catch (err) {
      if (ytCompProgressText) ytCompProgressText.textContent = err.message;
      setYtMcpFeedback(err.message, true);
    }
  });
}
setTimeout(refreshComponentsStatus, 1800);

// Show 50/50 Split-Screen Launcher immediately on startup
setAppMode('launcher');

// IPC Event listeners
window.revBrowser.onTabsUpdated((payload) => renderTabs(payload));
window.revBrowser.onProfileUpdated((payload) => renderProfileBtn(payload.activeProfile));
window.revBrowser.onMcpStatus(({ port, clients }) => {
  if (!currentEmbeddedMcp?.running) {
    mcpText.textContent = clients > 0 ? `MCP :${port} (${clients})` : `MCP :${port}`;
  }
});
window.revBrowser.onEmbeddedMcpStatus((st) => renderEmbeddedMcp(st));
window.revBrowser.omniroute.onStatusUpdated((st) => renderOmniStatus(st));
if (window.revBrowser.youtube?.onStateUpdated) {
  window.revBrowser.youtube.onStateUpdated((st) => renderYoutubeState(st));
}

refreshAddons();
setTimeout(refreshAddons, 1000);
loadOmniConfigToForm();
refreshOmniStatus();
refreshEmbeddedMcp();
refreshYoutubeState();

window.revBrowser.getState().then((state) => {
  renderTabs({ tabs: state.tabs, activeTabId: state.activeTabId });
  renderProfileBtn(state.profile?.activeProfile);
  if (state.embeddedMcp) {
    renderEmbeddedMcp(state.embeddedMcp);
  } else {
    mcpText.textContent = state.clients > 0 ? `MCP :${state.port} (${state.clients})` : `MCP :${state.port}`;
  }
  refreshAddons();
});
