const BRIDGE_URL = 'http://127.0.0.1:11438';

const statusCard = document.getElementById('statusCard');
const promptBox = document.getElementById('promptBox');
const btnTest = document.getElementById('btnTest');
const output = document.getElementById('output');
const chkMasterLoop = document.getElementById('chkMasterLoop');
const subName = document.getElementById('subName');
const subRole = document.getElementById('subRole');
const btnSetMaster = document.getElementById('btnSetMaster');
const btnSetSub = document.getElementById('btnSetSub');
const btnSetVerifier = document.getElementById('btnSetVerifier');
const roleStatus = document.getElementById('roleStatus');
const tasksListEl = document.getElementById('tasksList');
const boardListEl = document.getElementById('boardList');
const boardMetaEl = document.getElementById('boardMeta');
const btnRefreshSwarm = document.getElementById('btnRefreshSwarm');
const btnResetSwarm = document.getElementById('btnResetSwarm');
const consoleLogEl = document.getElementById('consoleLog');
const btnRefreshLogs = document.getElementById('btnRefreshLogs');
const btnClearLogs = document.getElementById('btnClearLogs');

const popupLogs = [];
function addPopupLog(level, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  popupLogs.push(`[${ts}] [${level}] ${msg}`);
  if (popupLogs.length > 50) popupLogs.shift();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function fetchJson(path, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 5000);
  try {
    const res = await fetch(`${BRIDGE_URL}${path}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data?.ok !== false, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function getActiveTabUrl() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const u = tabs?.[0]?.url || '';
    if (/^https?:\/\//i.test(u)) return u;
  } catch {}
  try {
    const gTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    const g = gTabs?.find((t) => t.active) || gTabs?.[0];
    if (g?.url) return g.url;
  } catch {}
  return '';
}

function renderTasks(tasks = [], conflicts = []) {
  if (!tasksListEl) return;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    tasksListEl.innerHTML = '<div class="empty">Chưa có task nào.</div>';
    return;
  }
  const conflictHtml = Array.isArray(conflicts) && conflicts.length > 0
    ? `<div class="mini-item" style="border-color:#d97706;color:#fde68a;">⚠ Conflict: ${escapeHtml(conflicts.map((c) => c.file || JSON.stringify(c)).join(', '))}</div>`
    : '';
  tasksListEl.innerHTML = conflictHtml + tasks.slice(-8).reverse().map((t) => {
    const status = String(t.status || 'pending');
    const round = `${Number(t.round || 0)}/${Number(t.maxRounds || 3)}`;
    const goalText = t.goal || t.dod || t.title || t.task || '';
    const selfCheck = t.selfCheckPassed === true ? '✓ self-check' : t.selfCheckPassed === false ? '✗ self-check' : '';
    return `
      <div class="mini-item">
        <div class="mini-head">
          <strong>${escapeHtml(t.title || t.id || 'Task')}</strong>
          <span><span class="pill">${escapeHtml(round)}</span> <span class="pill ${escapeHtml(status)}">${escapeHtml(status)}</span></span>
        </div>
        <div style="color:#a1a1aa;">${escapeHtml(t.assignee || 'unassigned')} · ${escapeHtml(t.swarmRole || t.role || 'worker')} ${selfCheck ? `· ${escapeHtml(selfCheck)}` : ''}</div>
        ${goalText ? `<div style="color:#d4d4d8;margin-top:2px;">Goal: ${escapeHtml(String(goalText).slice(0, 120))}</div>` : ''}
      </div>
    `;
  }).join('');
}

function renderBoard(board = null) {
  if (!boardListEl) return;
  const msgs = Array.isArray(board?.messages) ? board.messages : [];
  if (boardMetaEl) boardMetaEl.textContent = `seq: ${Number(board?.seq || 0)} · ${msgs.length} msg`;
  if (msgs.length === 0) {
    boardListEl.innerHTML = '<div class="empty">Chưa có tin nhắn nào.</div>';
    return;
  }
  boardListEl.innerHTML = msgs.slice(-8).reverse().map((m) => {
    const status = String(m.status || m.type || '');
    const text = m.text || m.contract?.summary || '';
    return `
      <div class="mini-item">
        <div class="mini-head">
          <span class="info">#${escapeHtml(m.seq ?? '?')} ${escapeHtml(m.from || '?')} → ${escapeHtml(m.to || 'all')}</span>
          ${status ? `<span class="pill ${escapeHtml(status)}">${escapeHtml(status)}</span>` : ''}
        </div>
        ${text ? `<div style="color:#d4d4d8;">${escapeHtml(String(text).slice(0, 140))}</div>` : ''}
      </div>
    `;
  }).join('');
}

async function refreshStatus() {
  let stateData = null;
  try {
    const s = await fetchJson('/api/swarm/state?boardLimit=10');
    if (s.ok) stateData = s.data;
  } catch {}

  if (stateData) {
    const loop = stateData.loop;
    const masterText = loop?.masterTabId ? `Host: ${escapeHtml(loop.masterTabId)}` : 'Chưa đặt Host';
    const agents = Array.isArray(stateData.agents) ? stateData.agents : [];
    const workers = agents.filter((a) => (a.swarmRole || a.role) !== 'verifier').length;
    const verifiers = agents.filter((a) => (a.swarmRole || a.role) === 'verifier').length;
    const conflicts = Array.isArray(stateData.conflicts) ? stateData.conflicts.length : 0;
    statusCard.innerHTML = `
      <div class="row"><span class="label">Bridge (11438):</span><span class="ok">Đang kết nối</span></div>
      <div class="row"><span class="label">Swarm:</span><span class="${loop?.masterTabId ? 'ok' : 'warn'}">${masterText} · W:${workers} V:${verifiers}</span></div>
      <div class="row"><span class="label">Auto-wake / Conflicts:</span><span>${loop?.enabled !== false ? 'BẬT' : 'TẮT'} · ${conflicts > 0 ? `<span class="err">${conflicts}</span>` : '0'}</span></div>
    `;
    if (chkMasterLoop && loop) chkMasterLoop.checked = loop.enabled !== false;
    renderTasks(stateData.tasks, stateData.conflicts);
    renderBoard(stateData.board);
    return;
  }

  try {
    const r = await fetchJson('/_bridge/logs');
    const loop = r.data?.loop;
    const masterText = loop?.masterTabId ? `Host: ${escapeHtml(loop.masterTabId)}` : 'Chưa đặt Host';
    const agentsCount = Array.isArray(r.data?.agents) ? r.data.agents.length : 0;
    statusCard.innerHTML = `
      <div class="row"><span class="label">Bridge (11438):</span><span class="ok">Đang kết nối</span></div>
      <div class="row"><span class="label">Swarm:</span><span class="${loop?.masterTabId ? 'ok' : 'warn'}">${masterText} · Sub: ${agentsCount}</span></div>
      <div class="row"><span class="label">Auto-wake:</span><span>${loop?.enabled !== false ? 'BẬT' : 'TẮT'}</span></div>
    `;
    if (chkMasterLoop && loop) chkMasterLoop.checked = loop.enabled !== false;
  } catch (err) {
    statusCard.innerHTML = `
      <div class="row"><span class="label">Bridge (11438):</span><span class="err">Chưa kết nối</span></div>
      <div class="row"><span class="label">Lỗi:</span><span>${escapeHtml(err?.message || 'Timeout')}</span></div>
    `;
  }
}

async function refreshLogs() {
  if (!consoleLogEl) return;
  const parts = [];
  try {
    const r = await fetchJson('/_bridge/logs');
    if (r.data?.loop) {
      parts.push(`[SWARM] host=${r.data.loop.masterTabId || 'none'} activeAgents=${r.data.loop.activeAgents} autoApprove=${r.data.loop.autoApprove}`);
    }
    if (Array.isArray(r.data?.agents) && r.data.agents.length > 0) {
      parts.push('[AGENTS] ' + r.data.agents.map((a) => `${a.name}(${a.swarmRole || a.role}:${a.status}@${a.tabId})`).join(', '));
    }
    if (Array.isArray(r.data?.lines) && r.data.lines.length > 0) {
      parts.push('--- Bridge (11438) ---');
      parts.push(...r.data.lines.slice(-20));
    }
  } catch (err) {
    parts.push(`[ERR] Không gọi được /_bridge/logs: ${err?.message || err}`);
  }

  try {
    const st = await chrome.storage.local.get(['extLogs']);
    const ext = Array.isArray(st?.extLogs) ? st.extLogs : [];
    if (ext.length > 0) {
      parts.push('--- Worker ---');
      parts.push(...ext.slice(-12));
    }
  } catch {}

  if (popupLogs.length > 0) {
    parts.push('--- Popup ---');
    parts.push(...popupLogs.slice(-10));
  }

  consoleLogEl.textContent = parts.length > 0 ? parts.join('\n') : '(Chưa có log)';
  consoleLogEl.scrollTop = consoleLogEl.scrollHeight;
}

if (chkMasterLoop) {
  chkMasterLoop.addEventListener('change', async () => {
    try {
      const r = await fetchJson('/_bridge/master-loop', {
        method: 'POST',
        body: { enabled: chkMasterLoop.checked },
      });
      addPopupLog('INFO', `Auto-wake => ${chkMasterLoop.checked}`);
      roleStatus.className = 'role-status ok';
      roleStatus.textContent = r.ok
        ? `Auto-wake Master Loop: ${chkMasterLoop.checked ? 'BẬT' : 'TẮT'}`
        : 'Không cập nhật được Master Loop.';
    } catch (err) {
      addPopupLog('ERR', `Auto-wake failed: ${err?.message || err}`);
      roleStatus.className = 'role-status err';
      roleStatus.textContent = 'Lỗi: ' + (err?.message || err);
    }
    refreshLogs();
  });
}

function setRoleButtonsDisabled(disabled) {
  if (btnSetMaster) btnSetMaster.disabled = disabled;
  if (btnSetSub) btnSetSub.disabled = disabled;
  if (btnSetVerifier) btnSetVerifier.disabled = disabled;
}

async function setTabRole(action, swarmRole) {
  setRoleButtonsDisabled(true);
  roleStatus.className = 'role-status';
  const label = swarmRole === 'coordinator' ? 'Coordinator (Host)' : swarmRole === 'verifier' ? 'Verifier' : 'Worker';
  roleStatus.textContent = `Đang đặt tab hiện tại làm ${label}...`;
  try {
    const tabUrl = await getActiveTabUrl();
    const defaultName = swarmRole === 'verifier' ? 'verifier-1' : 'worker-1';
    const name = (subName.value || defaultName).trim();
    const role = swarmRole === 'verifier' ? 'verifier' : (subRole.value || 'qa');
    addPopupLog('INFO', `${action} swarmRole=${swarmRole} name=${name} role=${role}`);
    const r = await fetchJson('/_bridge/tab-role', {
      method: 'POST',
      timeoutMs: 15000,
      body: { action, tabUrl, name, role, swarmRole },
    });
    if (r.ok) {
      roleStatus.className = 'role-status ok';
      roleStatus.textContent =
        action === 'set-master'
          ? `Đã đặt Coordinator: ${r.data.masterTabId || 'OK'}`
          : `Đã đặt ${label} "${r.data.agent?.name || name}" (${role}) trên ${r.data.tabId || 'tab'}`;
      addPopupLog('INFO', roleStatus.textContent);
    } else {
      roleStatus.className = 'role-status err';
      roleStatus.textContent = 'Lỗi: ' + (r.data?.error || `HTTP ${r.status}`);
      addPopupLog('ERR', roleStatus.textContent);
    }
  } catch (err) {
    roleStatus.className = 'role-status err';
    roleStatus.textContent = 'Lỗi: ' + (err?.message || 'Không kết nối được REV Bridge (11438)');
    addPopupLog('ERR', roleStatus.textContent);
  } finally {
    setRoleButtonsDisabled(false);
    refreshStatus();
    refreshLogs();
  }
}

if (btnSetMaster) btnSetMaster.addEventListener('click', () => setTabRole('set-master', 'coordinator'));
if (btnSetSub) btnSetSub.addEventListener('click', () => setTabRole('register-subagent', 'worker'));
if (btnSetVerifier) btnSetVerifier.addEventListener('click', () => setTabRole('register-subagent', 'verifier'));

if (btnRefreshSwarm) btnRefreshSwarm.addEventListener('click', () => refreshStatus());
if (btnResetSwarm) {
  btnResetSwarm.addEventListener('click', async () => {
    btnResetSwarm.disabled = true;
    try {
      const r = await fetchJson('/api/swarm/reset', { method: 'POST', body: {} });
      roleStatus.className = r.ok ? 'role-status ok' : 'role-status err';
      roleStatus.textContent = r.ok ? 'Đã reset Swarm tasks & Message Board.' : (r.data?.error || 'Reset thất bại.');
      addPopupLog(r.ok ? 'INFO' : 'ERR', roleStatus.textContent);
    } catch (err) {
      roleStatus.className = 'role-status err';
      roleStatus.textContent = 'Lỗi reset: ' + (err?.message || err);
    } finally {
      btnResetSwarm.disabled = false;
      refreshStatus();
      refreshLogs();
    }
  });
}

btnTest.addEventListener('click', async () => {
  const prompt = promptBox.value.trim();
  if (!prompt) return;
  btnTest.disabled = true;
  output.textContent = 'Đang gửi tới tab Gemini và chờ trả lời...';
  addPopupLog('INFO', 'Sending test prompt...');
  try {
    const r = await fetchJson('/v1/chat/completions', {
      method: 'POST',
      timeoutMs: 60000,
      body: { model: 'gemini-web', messages: [{ role: 'user', content: prompt }] },
    });
    const text = r.data?.choices?.[0]?.message?.content;
    if (r.ok && text) {
      output.textContent = text;
      addPopupLog('INFO', 'Test prompt OK');
    } else {
      output.textContent = 'Lỗi: ' + (r.data?.error?.message || r.data?.error || `HTTP ${r.status}`);
      addPopupLog('ERR', output.textContent);
    }
  } catch (err) {
    output.textContent = 'Lỗi: ' + (err?.message || 'Timeout');
    addPopupLog('ERR', output.textContent);
  } finally {
    btnTest.disabled = false;
    refreshStatus();
    refreshLogs();
  }
});

if (btnRefreshLogs) btnRefreshLogs.addEventListener('click', refreshLogs);
if (btnClearLogs) {
  btnClearLogs.addEventListener('click', async () => {
    popupLogs.length = 0;
    try {
      await chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' });
    } catch {}
    try {
      await chrome.storage.local.set({ extLogs: [] });
    } catch {}
    refreshLogs();
  });
}

addPopupLog('INFO', 'Popup opened');
refreshStatus();
refreshLogs();
setInterval(() => {
  refreshStatus();
  refreshLogs();
}, 2500);
