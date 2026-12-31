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
const mcpDot = document.getElementById('mcpDot');
const mcpText = document.getElementById('mcpText');
const museMcpDot = document.getElementById('museMcpDot');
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
  armor: document.getElementById('omniPaneArmor'),
  settings: document.getElementById('omniPaneSettings'),
};

// YouTube Auto-Uploader UI elements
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
const ytNgrokMissingHint = document.getElementById('ytNgrokMissingHint');
const ytQuickInstallNgrokBtn = document.getElementById('ytQuickInstallNgrokBtn');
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
mcpBadge.addEventListener('click', () => toggleMcpModal());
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
    if (target === 'armor') {
      refreshArmorStatus();
      refreshArmorLogs();
    }
    if (target === 'youtube') refreshYoutubeState();
  });
}

let currentEmbeddedMcp = null;

function renderEmbeddedMcp(st) {
  if (!st) return;
  currentEmbeddedMcp = st;
  mcpText.textContent = st.running
    ? `MCP :${st.port}${st.requestCount > 0 ? ` (${st.requestCount})` : ''}`
    : 'MCP OFF';
  if (mcpDot) {
    mcpDot.classList.toggle('live', Boolean(st.running));
    mcpDot.classList.toggle('offline', !st.running);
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

  if (state.running) {
    ytStatusText.textContent = state.stopRequested ? 'Đang dừng...' : 'Đang tự động đăng video...';
    ytStatusText.style.color = '#facc15';
  } else if (pendingCount > 0) {
    ytStatusText.textContent = `Sẵn sàng (${pendingCount} video đang chờ)`;
    ytStatusText.style.color = '#93c5fd';
  } else {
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

      // On-demand only: do NOT call /api/muse/hma/startup-check on boot so Muse Studio stays idle
      // until the user enters Muse Studio mode or calls a muse_* MCP tool.
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 900));
    }
  }
})();
btnModeSwitch.addEventListener('click', () => setAppMode('launcher'));
document.getElementById('museModeMcpBtn')?.addEventListener('click', () => toggleMcpModal());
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
    const ngrokNotInstalled = st.installed === false;
    if (ytNgrokMissingHint) {
      ytNgrokMissingHint.classList.toggle('show', ngrokNotInstalled);
    }
    ytMcpUrlDisplay.textContent = currentYtMcpUrl || (ngrokNotInstalled ? 'Chưa cài ngrok' : 'Chưa bật ngrok');
    ytCopyMcpUrlBtn.disabled = !currentYtMcpUrl;
    ytCopyMcpJsonBtn.disabled = !currentYtMcpUrl;
    ytNgrokTokenMask.textContent = st.maskedToken || 'chưa đặt';
    const isLive = Boolean(st.running);
    ytMcpDot.classList.toggle('live', isLive);
    if (museMcpDot) museMcpDot.classList.toggle('live', isLive);
    if (mcpDot && isLive) {
      mcpDot.classList.add('live');
      mcpDot.classList.remove('offline');
    }
    if (isLive) {
      ytNgrokBadge.textContent = `NGROK LIVE · ${st.toolsCount || 0} tools`;
      ytNgrokBadge.style.color = '#4ade80';
      ytNgrokBadge.style.borderColor = '#166534';
      ytNgrokBadge.style.background = '#052e16';
    } else if (ngrokNotInstalled) {
      ytNgrokBadge.textContent = `NO NGROK · ${st.toolsCount || 0} tools`;
      ytNgrokBadge.style.color = '#fbbf24';
      ytNgrokBadge.style.borderColor = 'rgba(245, 158, 11, 0.35)';
      ytNgrokBadge.style.background = 'rgba(245, 158, 11, 0.1)';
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
    if (museMcpDot) museMcpDot.classList.remove('live');
    if (mcpDot && !currentEmbeddedMcp?.running) {
      mcpDot.classList.remove('live');
      mcpDot.classList.add('offline');
    }
  }
}

async function toggleMcpModal() {
  const willOpen = !ytMcpModal.classList.contains('open');
  if (willOpen) {
    if (typeof closeSwarmModal === 'function' && swarmModal?.classList.contains('open')) {
      swarmModal.classList.remove('open');
      swarmBadge?.classList.remove('active');
    }
    if (extMenuOpen) setExtMenuOpen(false);
    if (addonsOpen) closeAddonsPanel();
    ytMcpModal.classList.add('open');
    await window.revBrowser.setTabsHidden(true);
    await refreshYtNgrokStatus();
    await refreshEmbeddedMcp();
    await refreshComponentsStatus();
  } else {
    await closeYtMcpModal();
  }
}

ytModeMcpBtn.addEventListener('click', () => toggleMcpModal());

async function closeYtMcpModal() {
  ytMcpModal.classList.remove('open');
  if (currentAppMode !== 'launcher') {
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

function escapeCompAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function uninstallComponentById(compId, compLabel, btnEl) {
  const label = compLabel || compId;
  const extra = compId === 'ngrok' ? '\nTunnel ngrok đang chạy (nếu có) sẽ được dừng trước.' : '';
  if (!window.confirm(`Gỡ component "${label}"?${extra}\nThư mục đã cài sẽ bị xóa.`)) {
    return;
  }
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Đang gỡ...';
  }
  try {
    let out;
    if (window.revBrowser?.components?.uninstall) {
      out = await window.revBrowser.components.uninstall(compId);
    } else {
      const res = await fetch('http://127.0.0.1:9334/api/components/uninstall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: compId }),
      });
      out = await res.json();
    }
    if (!out?.ok) throw new Error(out?.error || `Không thể gỡ ${label}`);
    setYtMcpFeedback(`Đã gỡ ${out.label || label}!`);
  } catch (err) {
    setYtMcpFeedback(err.message || `Lỗi gỡ ${label}`, true);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = 'Gỡ';
    }
  } finally {
    await refreshComponentsStatus();
    await refreshYtNgrokStatus();
  }
}

async function refreshComponentsStatus() {
  try {
    const res = await fetch('http://127.0.0.1:9334/api/components/status');
    const data = await res.json();
    if (!data?.ok) return data;
    if (ytCompPills && Array.isArray(data.items)) {
      ytCompPills.innerHTML = data.items
        .map((c) => {
          const safeId = escapeCompAttr(c.id);
          const safeLabel = escapeCompAttr(c.label);
          if (c.installed) {
            return `<span class="yt-comp-pill installed" title="${safeLabel} đã cài"><span>&#10003; ${safeLabel}</span><button type="button" class="yt-comp-remove-btn" data-comp-uninstall="${safeId}" data-comp-label="${safeLabel}" title="Gỡ ${safeLabel}">Gỡ</button></span>`;
          }
          return `<button type="button" class="yt-comp-pill clickable" data-comp-id="${safeId}" title="Bấm để tải riêng ${safeLabel}">&#8595; ${safeLabel}</button>`;
        })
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
    await refreshYtNgrokStatus();
  }
}

if (ytQuickInstallNgrokBtn) {
  ytQuickInstallNgrokBtn.addEventListener('click', async () => {
    ytQuickInstallNgrokBtn.disabled = true;
    ytQuickInstallNgrokBtn.textContent = 'Đang cài...';
    try {
      await installComponentById('ngrok');
      setYtMcpFeedback('Đã cài xong ngrok Tunnel!');
    } catch (err) {
      if (ytCompProgressText) ytCompProgressText.textContent = err.message;
      setYtMcpFeedback(err.message, true);
    } finally {
      ytQuickInstallNgrokBtn.disabled = false;
      ytQuickInstallNgrokBtn.innerHTML = '&#8595; Cài ngrok';
    }
  });
}

if (ytCompPills) {
  ytCompPills.addEventListener('click', async (e) => {
    const removeBtn = e.target.closest('[data-comp-uninstall]');
    if (removeBtn) {
      const compId = removeBtn.getAttribute('data-comp-uninstall');
      const compLabel = removeBtn.getAttribute('data-comp-label');
      await uninstallComponentById(compId, compLabel, removeBtn);
      return;
    }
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

if (window.revBrowser.armor?.onStatusUpdated) {
  window.revBrowser.armor.onStatusUpdated((st) => renderArmorStatus(st));
}

// Armor / Divert HUD controls
const armorDivertStatusVal = document.getElementById('armorDivertStatusVal');
const armorBadge = document.getElementById('armorBadge');
const armorTopDot = document.getElementById('armorTopDot');
const armorBadgeText = document.getElementById('armorBadgeText');
if (armorBadge) {
  armorBadge.addEventListener('click', () => {
    if (window.revBrowser.armor?.openDashboard) {
      window.revBrowser.armor.openDashboard();
    }
  });
}
const armorHudStatusVal = document.getElementById('armorHudStatusVal');
const armorDivertStartBtn = document.getElementById('armorDivertStartBtn');
const armorDivertStopBtn = document.getElementById('armorDivertStopBtn');
const armorHudOpenBtn = document.getElementById('armorHudOpenBtn');
const armorHudStopBtn = document.getElementById('armorHudStopBtn');
const armorAutoStartDivertCheck = document.getElementById('armorAutoStartDivertCheck');
const armorHostTargetSelect = document.getElementById('armorHostTargetSelect');
const armorNativeOnlyCheck = document.getElementById('armorNativeOnlyCheck');
const armorOneClickInstallBtn = document.getElementById('armorOneClickInstallBtn');
const armorOneClickUninstallBtn = document.getElementById('armorOneClickUninstallBtn');
const armorHostStatusBtn = document.getElementById('armorHostStatusBtn');
const armorFrameSelect = document.getElementById('armorFrameSelect');
const armorModeSelect = document.getElementById('armorModeSelect');
const armorCustomApiCheck = document.getElementById('armorCustomApiCheck');
const armorCustomModeSelect = document.getElementById('armorCustomModeSelect');
const armorCustomRotateSelect = document.getElementById('armorCustomRotateSelect');
const armorSaveCfgBtn = document.getElementById('armorSaveCfgBtn');
const armorSaveFeedback = document.getElementById('armorSaveFeedback');
const armorProvidersList = document.getElementById('armorProvidersList');
const armorTestProvidersBtn = document.getElementById('armorTestProvidersBtn');
const armorToggleAddProviderBtn = document.getElementById('armorToggleAddProviderBtn');
const armorAddProviderForm = document.getElementById('armorAddProviderForm');
const armorNewProvName = document.getElementById('armorNewProvName');
const armorNewProvProto = document.getElementById('armorNewProvProto');
const armorNewProvUrl = document.getElementById('armorNewProvUrl');
const armorNewProvKey = document.getElementById('armorNewProvKey');
const armorNewProvModel = document.getElementById('armorNewProvModel');
const armorAddProviderSaveBtn = document.getElementById('armorAddProviderSaveBtn');
const armorCliStatusBtn = document.getElementById('armorCliStatusBtn');
const armorCliVerifyBtn = document.getElementById('armorCliVerifyBtn');
const armorCliDoctorBtn = document.getElementById('armorCliDoctorBtn');
const armorCliReanchorBtn = document.getElementById('armorCliReanchorBtn');
const armorClearLogsBtn = document.getElementById('armorClearLogsBtn');
const armorLogBox = document.getElementById('armorLogBox');

let cachedArmorProviders = [];

function maskApiKey(k) {
  const s = String(k || '').trim();
  if (s.length <= 10) return s ? '***' : '(trống)';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function renderArmorProviders(providers = []) {
  cachedArmorProviders = Array.isArray(providers) ? providers : [];
  if (!armorProvidersList) return;
  if (!cachedArmorProviders.length) {
    armorProvidersList.innerHTML = '<div style="font-size:11.5px; color:#94a3b8;">Chưa có provider nào.</div>';
    return;
  }
  armorProvidersList.innerHTML = '';
  cachedArmorProviders.forEach((p, idx) => {
    const card = document.createElement('div');
    card.style.cssText = 'padding:8px; border-radius:6px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); display:flex; flex-direction:column; gap:4px; font-size:11.5px;';

    const top = document.createElement('div');
    top.style.cssText = 'display:flex; justify-content:space-between; align-items:center; gap:6px;';
    const title = document.createElement('span');
    title.style.fontWeight = '600';
    title.style.color = p.enabled !== false ? '#68d391' : '#94a3b8';
    title.textContent = `${p.name || 'Provider ' + (idx + 1)} [${p.protocol || 'openai'}]`;

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex; gap:4px;';
    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'mini-btn';
    toggleBtn.textContent = p.enabled !== false ? 'Tắt' : 'Bật';
    toggleBtn.onclick = async () => {
      const next = cachedArmorProviders.map((item, i) => (i === idx ? { ...item, enabled: item.enabled === false } : item));
      await window.revBrowser.armor.setConfig({ divert: { customApi: { providers: next } } });
      refreshArmorStatus();
    };
    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn danger';
    delBtn.textContent = 'Xóa';
    delBtn.onclick = async () => {
      const next = cachedArmorProviders.filter((_, i) => i !== idx);
      await window.revBrowser.armor.setConfig({ divert: { customApi: { providers: next } } });
      refreshArmorStatus();
    };
    actions.append(toggleBtn, delBtn);
    top.append(title, actions);

    const meta = document.createElement('div');
    meta.style.cssText = 'color:#cbd5e1; word-break:break-all; font-size:11px;';
    meta.textContent = `URL: ${p.baseUrl || '-'} | Key: ${maskApiKey(p.apiKey)}`;

    const models = document.createElement('div');
    models.style.cssText = 'color:#94a3b8; word-break:break-word; font-size:11px;';
    models.textContent = `Model: ${p.model || p.models || '-'}`;

    card.append(top, meta, models);
    armorProvidersList.appendChild(card);
  });
}

function renderArmorStatus(st) {
  if (!st || !armorDivertStatusVal) return;
  const divertUp = Boolean(st.divert?.running);
  if (armorTopDot) {
    armorTopDot.classList.toggle('live', divertUp);
    armorTopDot.classList.toggle('offline', !divertUp);
  }
  if (armorBadgeText) {
    armorBadgeText.textContent = divertUp ? `Armor :${st.divert.port}` : 'Armor';
  }
  armorDivertStatusVal.textContent = divertUp ? `running (:${st.divert.port})` : 'stopped';
  armorDivertStatusVal.style.color = st.divert?.running ? '#68d391' : '#f87171';
  armorHudStatusVal.textContent = st.hud?.running ? `running (:${st.hud.port})` : 'stopped';
  armorHudStatusVal.style.color = st.hud?.running ? '#68d391' : '#94a3b8';
}

async function refreshArmorStatus() {
  if (!window.revBrowser.armor) return;
  const [st, cfg] = await Promise.all([
    window.revBrowser.armor.getStatus(),
    window.revBrowser.armor.getConfig(),
  ]);
  renderArmorStatus(st);
  if (armorAutoStartDivertCheck) armorAutoStartDivertCheck.checked = Boolean(cfg?.autoStartDivert);
  if (cfg?.divert) {
    if (armorFrameSelect) armorFrameSelect.value = cfg.divert.frame || 'auto';
    if (armorModeSelect) armorModeSelect.value = cfg.divert.mode || 'inject';
    if (armorCustomApiCheck) armorCustomApiCheck.checked = Boolean(cfg.divert.customApi?.enabled);
    if (armorCustomModeSelect) armorCustomModeSelect.value = cfg.divert.customApi?.mode || 'hybrid';
    if (armorCustomRotateSelect) armorCustomRotateSelect.value = cfg.divert.customApi?.rotate || 'round-robin';
    renderArmorProviders(cfg.divert.customApi?.providers || []);
  }
}

async function refreshArmorLogs() {
  if (!window.revBrowser.armor || !armorLogBox) return;
  const logs = await window.revBrowser.armor.getLogs();
  armorLogBox.textContent = Array.isArray(logs) && logs.length ? logs.join('\n') : 'Chưa có log Armor.';
}

armorDivertStartBtn?.addEventListener('click', async () => {
  renderArmorStatus(await window.revBrowser.armor.divertStart());
  refreshArmorLogs();
});
armorDivertStopBtn?.addEventListener('click', async () => {
  renderArmorStatus(await window.revBrowser.armor.divertStop());
  refreshArmorLogs();
});
armorHudOpenBtn?.addEventListener('click', async () => {
  await window.revBrowser.armor.openHud();
  refreshArmorStatus();
});
armorHudStopBtn?.addEventListener('click', async () => {
  renderArmorStatus(await window.revBrowser.armor.hudStop());
});
armorSaveCfgBtn?.addEventListener('click', async () => {
  await window.revBrowser.armor.setConfig({
    autoStartDivert: Boolean(armorAutoStartDivertCheck?.checked),
    divert: {
      frame: armorFrameSelect?.value || 'auto',
      mode: armorModeSelect?.value || 'inject',
      customApi: {
        enabled: Boolean(armorCustomApiCheck?.checked),
        mode: armorCustomModeSelect?.value || 'hybrid',
        rotate: armorCustomRotateSelect?.value || 'round-robin',
      },
    },
  });
  if (armorSaveFeedback) {
    armorSaveFeedback.textContent = 'Đã lưu!';
    setTimeout(() => { armorSaveFeedback.textContent = ''; }, 2000);
  }
  refreshArmorStatus();
});
armorOneClickInstallBtn?.addEventListener('click', async () => {
  const target = armorHostTargetSelect?.value || 'antigravity';
  const nativeOnly = Boolean(armorNativeOnlyCheck?.checked);
  if (armorLogBox) armorLogBox.textContent = `Đang cài đặt 1-Click cho ${target}...`;
  const res = target === 'trae'
    ? await window.revBrowser.armor.runTraeCli(['install', '--apply'])
    : await window.revBrowser.armor.runCli(nativeOnly ? ['install', '--native', '--apply'] : ['install', '--apply']);
  if (armorLogBox) armorLogBox.textContent = res.output || res.error || '(xong)';
  refreshArmorStatus();
});
armorOneClickUninstallBtn?.addEventListener('click', async () => {
  const target = armorHostTargetSelect?.value || 'antigravity';
  if (armorLogBox) armorLogBox.textContent = `Đang gỡ cài đặt cho ${target}...`;
  const res = target === 'trae'
    ? await window.revBrowser.armor.runTraeCli(['rollback'])
    : await window.revBrowser.armor.runCli(['uninstall', '--apply']);
  if (armorLogBox) armorLogBox.textContent = res.output || res.error || '(xong)';
  refreshArmorStatus();
});
armorHostStatusBtn?.addEventListener('click', async () => {
  const target = armorHostTargetSelect?.value || 'antigravity';
  if (armorLogBox) armorLogBox.textContent = `Đang kiểm tra ${target}...`;
  const res = target === 'trae'
    ? await window.revBrowser.armor.runTraeCli(['status'])
    : await window.revBrowser.armor.runCli(['status']);
  if (armorLogBox) armorLogBox.textContent = res.output || res.error || '(trống)';
});
armorToggleAddProviderBtn?.addEventListener('click', () => {
  if (!armorAddProviderForm) return;
  armorAddProviderForm.style.display = armorAddProviderForm.style.display === 'none' ? 'flex' : 'none';
});
armorAddProviderSaveBtn?.addEventListener('click', async () => {
  const name = armorNewProvName?.value.trim() || `Provider ${cachedArmorProviders.length + 1}`;
  const protocol = armorNewProvProto?.value || 'openai';
  const baseUrl = armorNewProvUrl?.value.trim() || '';
  const apiKey = armorNewProvKey?.value.trim() || '';
  const model = armorNewProvModel?.value.trim() || '';
  if (!baseUrl) return;
  const next = [...cachedArmorProviders, { enabled: true, name, protocol, baseUrl, apiKey, model }];
  await window.revBrowser.armor.setConfig({ divert: { customApi: { providers: next } } });
  if (armorNewProvName) armorNewProvName.value = '';
  if (armorNewProvUrl) armorNewProvUrl.value = '';
  if (armorNewProvKey) armorNewProvKey.value = '';
  if (armorNewProvModel) armorNewProvModel.value = '';
  if (armorAddProviderForm) armorAddProviderForm.style.display = 'none';
  refreshArmorStatus();
});
armorTestProvidersBtn?.addEventListener('click', async () => {
  if (armorLogBox) armorLogBox.textContent = 'Đang kiểm tra kết nối API Providers...';
  const results = await window.revBrowser.armor.testProviders();
  if (armorLogBox) {
    armorLogBox.textContent = Array.isArray(results) && results.length
      ? results.map((r) => `${r.ok ? 'OK  ' : 'FAIL'} ${r.name} [${r.protocol || '-'}] -> ${r.detail}`).join('\n')
      : 'Không có provider nào để test.';
  }
});
for (const [btn, args] of [
  [armorCliStatusBtn, ['status']],
  [armorCliVerifyBtn, ['verify']],
  [armorCliDoctorBtn, ['doctor']],
  [armorCliReanchorBtn, ['reanchor']],
]) {
  btn?.addEventListener('click', async () => {
    if (armorLogBox) armorLogBox.textContent = `Đang chạy agarmor ${args.join(' ')}...`;
    const res = await window.revBrowser.armor.runCli(args);
    if (armorLogBox) armorLogBox.textContent = res.output || res.error || '(trống)';
  });
}
armorClearLogsBtn?.addEventListener('click', async () => {
  await window.revBrowser.armor.clearLogs();
  refreshArmorLogs();
});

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

// ---------------- Swarm Manager UI (Coordinator · Worker · Verifier) ----------------
const SWARM_API_BASE = 'http://127.0.0.1:11438';
const swarmBadge = document.getElementById('swarmBadge');
const swarmDot = document.getElementById('swarmDot');
const swarmBadgeText = document.getElementById('swarmBadgeText');
const swarmModal = document.getElementById('swarmModal');
const swarmCloseBtn = document.getElementById('swarmCloseBtn');
const swarmRefreshBtn = document.getElementById('swarmRefreshBtn');
const swarmResetBtn = document.getElementById('swarmResetBtn');
const swarmSummaryPill = document.getElementById('swarmSummaryPill');
const swarmFeedback = document.getElementById('swarmFeedback');
const swarmConflictBar = document.getElementById('swarmConflictBar');
const swarmLoopBadge = document.getElementById('swarmLoopBadge');
const swarmAgentsGrid = document.getElementById('swarmAgentsGrid');
const swarmTaskForm = document.getElementById('swarmTaskForm');
const swarmTaskTitle = document.getElementById('swarmTaskTitle');
const swarmTaskAssignee = document.getElementById('swarmTaskAssignee');
const swarmTaskGoal = document.getElementById('swarmTaskGoal');
const swarmTaskDetail = document.getElementById('swarmTaskDetail');
const swarmTaskFiles = document.getElementById('swarmTaskFiles');
const swarmTaskRole = document.getElementById('swarmTaskRole');
const swarmTaskMaxRounds = document.getElementById('swarmTaskMaxRounds');
const swarmTaskRequireVerifier = document.getElementById('swarmTaskRequireVerifier');
const swarmAssignBtn = document.getElementById('swarmAssignBtn');
const swarmTasksCount = document.getElementById('swarmTasksCount');
const swarmTasksList = document.getElementById('swarmTasksList');
const swarmBoardSeqBadge = document.getElementById('swarmBoardSeqBadge');
const swarmBoardList = document.getElementById('swarmBoardList');
const swarmBoardForm = document.getElementById('swarmBoardForm');
const swarmBoardFrom = document.getElementById('swarmBoardFrom');
const swarmBoardTo = document.getElementById('swarmBoardTo');
const swarmBoardText = document.getElementById('swarmBoardText');

let swarmPollTimer = null;

function setSwarmFeedback(msg, isError = false) {
  if (!swarmFeedback) return;
  swarmFeedback.textContent = msg || '';
  swarmFeedback.style.color = isError ? '#f87171' : '#4ade80';
  if (msg) {
    setTimeout(() => {
      if (swarmFeedback.textContent === msg) swarmFeedback.textContent = '';
    }, 3500);
  }
}

async function swarmApiFetch(path, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${SWARM_API_BASE}${path}`, opts);
  const data = await res.json();
  if (!res.ok && data?.ok !== false) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

const swarmClient = {
  async getState() {
    if (window.revBrowser?.swarm?.getState) return window.revBrowser.swarm.getState();
    return swarmApiFetch('/api/swarm/state');
  },
  async createTask(payload) {
    if (window.revBrowser?.swarm?.createTask) return window.revBrowser.swarm.createTask(payload);
    return swarmApiFetch('/api/swarm/task', 'POST', payload);
  },
  async verifyTask(payload) {
    if (window.revBrowser?.swarm?.verifyTask) return window.revBrowser.swarm.verifyTask(payload);
    return swarmApiFetch('/api/swarm/task/verify', 'POST', payload);
  },
  async retryTask(payload) {
    if (window.revBrowser?.swarm?.retryTask) return window.revBrowser.swarm.retryTask(payload);
    return swarmApiFetch('/api/swarm/task/retry', 'POST', payload);
  },
  async postBoard(payload) {
    if (window.revBrowser?.swarm?.postBoard) return window.revBrowser.swarm.postBoard(payload);
    return swarmApiFetch('/api/swarm/board', 'POST', payload);
  },
  async reset(payload = {}) {
    if (window.revBrowser?.swarm?.reset) return window.revBrowser.swarm.reset(payload);
    return swarmApiFetch('/api/swarm/reset', 'POST', payload);
  },
};

function renderSwarmContract(contract) {
  if (!contract || typeof contract !== 'object') return '';
  const files = Array.isArray(contract.files_changed) && contract.files_changed.length
    ? contract.files_changed.map((f) => escapeCompAttr(f)).join(', ')
    : '(không có)';
  const blockers = Array.isArray(contract.blockers) && contract.blockers.length
    ? contract.blockers.map((b) => escapeCompAttr(b)).join('; ')
    : '';
  return `<div class="swarm-contract-box">
    <div>status: <strong>${escapeCompAttr(contract.status || 'unknown')}</strong> · self_check: <strong style="color:${contract.self_check_passed ? '#4ade80' : '#fca5a5'}">${contract.self_check_passed ? 'PASS' : 'FAIL'}</strong>${contract.round ? ` · round ${escapeCompAttr(contract.round)}/${escapeCompAttr(contract.max_rounds || '?')}` : ''}</div>
    ${contract.summary ? `<div>summary: ${escapeCompAttr(contract.summary)}</div>` : ''}
    <div>files_changed: ${files}</div>
    ${blockers ? `<div style="color:#fca5a5;">blockers: ${blockers}</div>` : ''}
  </div>`;
}

function renderSwarmState(state) {
  if (!state) return;
  const agents = Array.isArray(state.agents) ? state.agents : [];
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const conflicts = Array.isArray(state.conflicts) ? state.conflicts : [];
  const board = state.board || { seq: 0, count: 0, messages: [] };
  const messages = Array.isArray(board.messages) ? board.messages : [];

  const coords = agents.filter((a) => (a.swarmRole || a.role) === 'coordinator').length;
  const workers = agents.filter((a) => (a.swarmRole || 'worker') === 'worker').length;
  const verifiers = agents.filter((a) => (a.swarmRole || a.role) === 'verifier').length;
  const activeTasks = tasks.filter((t) => !['verified', 'done'].includes(t.status)).length;

  if (swarmSummaryPill) {
    swarmSummaryPill.textContent = `${coords} Coord · ${workers} Workers · ${verifiers} Verifiers · ${tasks.length} Tasks`;
  }
  if (swarmLoopBadge) {
    swarmLoopBadge.textContent = state.loop?.running ? 'running' : 'idle';
    swarmLoopBadge.style.color = state.loop?.running ? '#4ade80' : '#71717a';
  }
  if (swarmDot) {
    swarmDot.classList.toggle('live', activeTasks > 0 || Boolean(state.loop?.running));
    swarmDot.classList.toggle('warn', conflicts.length > 0);
  }
  if (swarmBadgeText) {
    swarmBadgeText.textContent = tasks.length > 0 ? `Swarm (${activeTasks}/${tasks.length})` : 'Swarm';
  }

  if (swarmConflictBar) {
    if (conflicts.length > 0) {
      const desc = conflicts
        .map((c) => `${escapeCompAttr(c.file || c.path || JSON.stringify(c))}${Array.isArray(c.tasks) ? ` (${c.tasks.join(', ')})` : ''}`)
        .join(' · ');
      swarmConflictBar.innerHTML = `&#9888; Xung đột quyền sở hữu file: ${desc}`;
      swarmConflictBar.classList.add('show');
    } else {
      swarmConflictBar.classList.remove('show');
      swarmConflictBar.textContent = '';
    }
  }

  if (swarmAgentsGrid) {
    if (!agents.length) {
      swarmAgentsGrid.innerHTML = '<div style="font-size:11px; color:#71717a; grid-column:1/-1;">Chưa có tab/agent Swarm nào đang kết nối.</div>';
    } else {
      swarmAgentsGrid.innerHTML = agents
        .map((a) => {
          const sRole = String(a.swarmRole || 'worker').toLowerCase();
          const roleClass = ['coordinator', 'worker', 'verifier'].includes(sRole) ? sRole : 'worker';
          const status = String(a.status || 'idle');
          const name = escapeCompAttr(a.name || a.id || a.tabId || 'Agent');
          return `<div class="swarm-agent-card">
            <div class="swarm-agent-top">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${name}</span>
              <span class="swarm-status-pill ${escapeCompAttr(status)}">${escapeCompAttr(status)}</span>
            </div>
            <div class="swarm-agent-meta">
              <span class="swarm-role-tag ${roleClass}">${escapeCompAttr(sRole)}</span>
              ${a.role && a.role !== sRole ? `<span>${escapeCompAttr(a.role)}</span>` : ''}
            </div>
          </div>`;
        })
        .join('');
    }
  }

  if (swarmTasksCount) swarmTasksCount.textContent = String(tasks.length);
  if (swarmTasksList) {
    if (!tasks.length) {
      swarmTasksList.innerHTML = '<div style="font-size:11.5px; color:#71717a; padding:6px 2px;">Chưa có task nào. Giao task ở form phía trên để bắt đầu vòng lặp Goal-gated.</div>';
    } else {
      swarmTasksList.innerHTML = tasks
        .slice()
        .reverse()
        .map((t) => {
          const hasConflict = Array.isArray(t.conflicts) && t.conflicts.length > 0;
          const owned = Array.isArray(t.ownedFiles) ? t.ownedFiles : [];
          const canVerify = ['awaiting_verify', 'verifying', 'in_progress', 'retrying'].includes(t.status);
          const canRetry = ['blocked', 'awaiting_verify', 'retrying'].includes(t.status);
          const safeId = escapeCompAttr(t.id);
          return `<div class="swarm-task-card${hasConflict ? ' has-conflict' : ''}">
            <div class="swarm-task-head">
              <div class="swarm-task-title">${escapeCompAttr(t.title || t.id)}</div>
              <div style="display:flex; align-items:center; gap:5px;">
                <span class="swarm-round-badge">${escapeCompAttr(t.round ?? 0)}/${escapeCompAttr(t.maxRounds ?? 3)}</span>
                <span class="swarm-status-pill ${escapeCompAttr(t.status)}">${escapeCompAttr(t.status)}</span>
              </div>
            </div>
            <div style="font-size:11px; color:#a1a1aa; display:flex; gap:8px; flex-wrap:wrap;">
              <span>id: <strong style="color:#d4d4d8;">${safeId}</strong></span>
              ${t.assignee ? `<span>assignee: <strong style="color:#d4d4d8;">${escapeCompAttr(t.assignee)}</strong></span>` : ''}
              <span class="swarm-role-tag ${escapeCompAttr(t.swarmRole || 'worker')}">${escapeCompAttr(t.swarmRole || 'worker')}</span>
            </div>
            ${(t.goal || t.dod) ? `<div style="font-size:11px; color:#e4e4e7;">Goal/DoD: ${escapeCompAttr(t.goal || t.dod)}</div>` : ''}
            ${owned.length ? `<div style="display:flex; flex-wrap:wrap; gap:4px;">${owned.map((f) => `<span class="swarm-file-chip">${escapeCompAttr(f)}</span>`).join('')}</div>` : ''}
            ${hasConflict ? `<div style="font-size:10.5px; color:#fcd34d;">&#9888; Xung đột: ${t.conflicts.map((c) => escapeCompAttr(typeof c === 'string' ? c : (c.file || JSON.stringify(c)))).join(', ')}</div>` : ''}
            ${t.verifyFeedback ? `<div style="font-size:10.5px; color:#fca5a5;">Verify feedback: ${escapeCompAttr(t.verifyFeedback)}</div>` : ''}
            ${renderSwarmContract(t.lastContract)}
            <div class="swarm-task-actions">
              ${canVerify ? `<button type="button" class="swarm-btn pass" data-swarm-verify="pass" data-task-id="${safeId}">Pass Verify</button>` : ''}
              ${canVerify ? `<button type="button" class="swarm-btn danger" data-swarm-verify="fail" data-task-id="${safeId}">Fail Verify</button>` : ''}
              ${canRetry ? `<button type="button" class="swarm-btn" data-swarm-retry="${safeId}">Retry</button>` : ''}
            </div>
          </div>`;
        })
        .join('');
    }
  }

  if (swarmBoardSeqBadge) swarmBoardSeqBadge.textContent = `seq #${board.seq || 0}`;
  if (swarmBoardList) {
    if (!messages.length) {
      swarmBoardList.innerHTML = '<div style="font-size:11.5px; color:#71717a; padding:6px 2px;">Message Board trống.</div>';
    } else {
      swarmBoardList.innerHTML = messages
        .slice()
        .reverse()
        .map((m) => `<div class="swarm-board-item">
          <div class="swarm-board-head">
            <span><strong style="color:#e4e4e7;">#${escapeCompAttr(m.seq)}</strong> ${escapeCompAttr(m.from || '?')} &rarr; ${escapeCompAttr(m.to || 'all')}${m.taskId ? ` · ${escapeCompAttr(m.taskId)}` : ''}</span>
            ${m.status ? `<span class="swarm-status-pill ${escapeCompAttr(m.status)}">${escapeCompAttr(m.status)}</span>` : ''}
          </div>
          ${m.text ? `<div style="color:#d4d4d8; white-space:pre-wrap; word-break:break-word;">${escapeCompAttr(m.text)}</div>` : ''}
          ${renderSwarmContract(m.contract)}
        </div>`)
        .join('');
    }
  }
}

async function refreshSwarmState(silent = false) {
  try {
    const st = await swarmClient.getState();
    if (st && st.ok !== false) {
      renderSwarmState(st);
    } else if (!silent) {
      setSwarmFeedback(st?.error || 'Không lấy được trạng thái Swarm', true);
    }
  } catch (err) {
    if (!silent) {
      setSwarmFeedback('Swarm bridge chưa sẵn sàng (:11438)', true);
    }
  }
}

async function toggleSwarmModal() {
  if (!swarmModal) return;
  const willOpen = !swarmModal.classList.contains('open');
  if (willOpen) {
    if (ytMcpModal?.classList.contains('open')) ytMcpModal.classList.remove('open');
    if (extMenuOpen) setExtMenuOpen(false);
    if (addonsOpen) closeAddonsPanel();
    swarmModal.classList.add('open');
    swarmBadge?.classList.add('active');
    await window.revBrowser.setTabsHidden(true);
    await refreshSwarmState(false);
    if (swarmPollTimer) clearInterval(swarmPollTimer);
    swarmPollTimer = setInterval(() => refreshSwarmState(true), 2500);
  } else {
    await closeSwarmModal();
  }
}

async function closeSwarmModal() {
  if (!swarmModal) return;
  swarmModal.classList.remove('open');
  swarmBadge?.classList.remove('active');
  if (swarmPollTimer) {
    clearInterval(swarmPollTimer);
    swarmPollTimer = null;
  }
  if (currentAppMode !== 'launcher') {
    await window.revBrowser.setTabsHidden(false);
  }
}

swarmBadge?.addEventListener('click', () => toggleSwarmModal());
swarmCloseBtn?.addEventListener('click', () => closeSwarmModal());
swarmModal?.addEventListener('click', (e) => {
  if (e.target === swarmModal) closeSwarmModal();
});
swarmRefreshBtn?.addEventListener('click', () => refreshSwarmState(false));
swarmResetBtn?.addEventListener('click', async () => {
  if (!window.confirm('Reset toàn bộ tasks và Shared Message Board trong Swarm?')) return;
  try {
    const out = await swarmClient.reset({ closeTabs: false });
    if (out?.ok === false) throw new Error(out.error || 'Lỗi reset Swarm');
    setSwarmFeedback('Đã reset Swarm!');
    await refreshSwarmState(true);
  } catch (err) {
    setSwarmFeedback(err.message, true);
  }
});

swarmTaskForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const ownedFiles = String(swarmTaskFiles?.value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const payload = {
    title: swarmTaskTitle.value.trim(),
    goal: swarmTaskGoal.value.trim(),
    dod: swarmTaskGoal.value.trim(),
    task: swarmTaskDetail.value.trim() || swarmTaskGoal.value.trim(),
    assignee: swarmTaskAssignee.value.trim(),
    role: swarmTaskRole.value,
    ownedFiles,
    maxRounds: Math.min(5, Math.max(1, Number(swarmTaskMaxRounds.value) || 3)),
    requireVerifier: Boolean(swarmTaskRequireVerifier.checked),
  };
  if (!payload.title || !payload.goal) return;
  swarmAssignBtn.disabled = true;
  try {
    const out = await swarmClient.createTask(payload);
    if (out?.ok === false) throw new Error(out.error || 'Không thể giao task');
    swarmTaskTitle.value = '';
    swarmTaskGoal.value = '';
    swarmTaskDetail.value = '';
    swarmTaskFiles.value = '';
    if (Array.isArray(out.conflicts) && out.conflicts.length > 0) {
      setSwarmFeedback(`Đã giao (có ${out.conflicts.length} cảnh báo xung đột file!)`, true);
    } else {
      setSwarmFeedback(`Đã giao task ${out.task?.id || ''}!`);
    }
    await refreshSwarmState(true);
  } catch (err) {
    setSwarmFeedback(err.message, true);
  } finally {
    swarmAssignBtn.disabled = false;
  }
});

swarmTasksList?.addEventListener('click', async (e) => {
  const verifyBtn = e.target.closest('[data-swarm-verify]');
  if (verifyBtn) {
    const taskId = verifyBtn.getAttribute('data-task-id');
    const passed = verifyBtn.getAttribute('data-swarm-verify') === 'pass';
    let feedback = '';
    if (!passed) {
      const input = window.prompt('Lý do Fail Verify (sẽ gửi lại Worker để sửa):', '');
      if (input === null) return;
      feedback = input.trim();
    }
    verifyBtn.disabled = true;
    try {
      const out = await swarmClient.verifyTask({ taskId, passed, feedback, verifier: 'coordinator-ui' });
      if (out?.ok === false) throw new Error(out.error || 'Lỗi verify task');
      setSwarmFeedback(`${taskId} -> ${out.action || (passed ? 'verified' : 'retrying')}`);
      await refreshSwarmState(true);
    } catch (err) {
      setSwarmFeedback(err.message, true);
      verifyBtn.disabled = false;
    }
    return;
  }
  const retryBtn = e.target.closest('[data-swarm-retry]');
  if (retryBtn) {
    const taskId = retryBtn.getAttribute('data-swarm-retry');
    const input = window.prompt('Ghi chú retry (tùy chọn):', '');
    if (input === null) return;
    retryBtn.disabled = true;
    try {
      const out = await swarmClient.retryTask({ taskId, feedback: input.trim() });
      if (out?.ok === false) throw new Error(out.error || 'Lỗi retry task');
      setSwarmFeedback(`${taskId} -> ${out.action || 'retrying'}`);
      await refreshSwarmState(true);
    } catch (err) {
      setSwarmFeedback(err.message, true);
      retryBtn.disabled = false;
    }
  }
});

swarmBoardForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = swarmBoardText.value.trim();
  if (!text) return;
  try {
    const out = await swarmClient.postBoard({
      from: swarmBoardFrom.value.trim() || 'coordinator',
      to: swarmBoardTo.value.trim() || 'all',
      type: 'note',
      text,
    });
    if (out?.ok === false) throw new Error(out.error || 'Lỗi gửi message');
    swarmBoardText.value = '';
    await refreshSwarmState(true);
  } catch (err) {
    setSwarmFeedback(err.message, true);
  }
});

setTimeout(() => refreshSwarmState(true), 2200);
