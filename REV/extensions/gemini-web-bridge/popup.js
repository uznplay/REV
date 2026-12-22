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
const roleStatus = document.getElementById('roleStatus');
const consoleLogEl = document.getElementById('consoleLog');
const btnRefreshLogs = document.getElementById('btnRefreshLogs');
const btnClearLogs = document.getElementById('btnClearLogs');

const popupLogs = [];
function addPopupLog(level, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  popupLogs.push(`[${ts}] [${level}] ${msg}`);
  if (popupLogs.length > 50) popupLogs.shift();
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

async function refreshStatus() {
  try {
    const r = await fetchJson('/_bridge/logs');
    const loop = r.data?.loop;
    const masterText = loop?.masterTabId ? `Master: ${loop.masterTabId}` : 'Chưa đặt Master';
    const agentsCount = Array.isArray(r.data?.agents) ? r.data.agents.length : 0;
    statusCard.innerHTML = `
      <div class="row"><span class="label">Bridge (11438):</span><span class="ok">Đang kết nối</span></div>
      <div class="row"><span class="label">Swarm:</span><span class="${loop?.masterTabId ? 'ok' : 'warn'}">${masterText} | Sub: ${agentsCount}</span></div>
      <div class="row"><span class="label">Auto-wake:</span><span>${loop?.enabled !== false ? 'BẬT' : 'TẮT'}</span></div>
    `;
    if (chkMasterLoop && loop) chkMasterLoop.checked = loop.enabled !== false;
  } catch (err) {
    statusCard.innerHTML = `
      <div class="row"><span class="label">Bridge (11438):</span><span class="err">Chưa kết nối</span></div>
      <div class="row"><span class="label">Lỗi:</span><span>${err?.message || 'Timeout'}</span></div>
    `;
  }
}

async function refreshLogs() {
  if (!consoleLogEl) return;
  const parts = [];
  try {
    const r = await fetchJson('/_bridge/logs');
    if (r.data?.loop) {
      parts.push(`[SWARM] masterTab=${r.data.loop.masterTabId || 'none'} activeAgents=${r.data.loop.activeAgents} autoApprove=${r.data.loop.autoApprove}`);
    }
    if (Array.isArray(r.data?.agents) && r.data.agents.length > 0) {
      parts.push('[AGENTS] ' + r.data.agents.map((a) => `${a.name}(${a.role}:${a.status}@${a.tabId})`).join(', '));
    }
    if (Array.isArray(r.data?.lines) && r.data.lines.length > 0) {
      parts.push('--- Bridge (11438) ---');
      parts.push(...r.data.lines.slice(-25));
    }
  } catch (err) {
    parts.push(`[ERR] Không gọi được /_bridge/logs: ${err?.message || err}`);
  }

  try {
    const st = await chrome.storage.local.get(['extLogs']);
    const ext = Array.isArray(st?.extLogs) ? st.extLogs : [];
    if (ext.length > 0) {
      parts.push('--- Worker ---');
      parts.push(...ext.slice(-15));
    }
  } catch {}

  if (popupLogs.length > 0) {
    parts.push('--- Popup ---');
    parts.push(...popupLogs.slice(-15));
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

async function setTabRole(action) {
  btnSetMaster.disabled = true;
  btnSetSub.disabled = true;
  roleStatus.className = 'role-status';
  roleStatus.textContent = action === 'set-master' ? 'Đang đặt tab hiện tại làm Master...' : 'Đang đăng ký tab hiện tại làm Sub-Agent...';
  try {
    const tabUrl = await getActiveTabUrl();
    const name = (subName.value || 'sub-1').trim();
    const role = subRole.value || 'qa';
    addPopupLog('INFO', `${action} name=${name} role=${role}`);
    const r = await fetchJson('/_bridge/tab-role', {
      method: 'POST',
      timeoutMs: 15000,
      body: { action, tabUrl, name, role },
    });
    if (r.ok) {
      roleStatus.className = 'role-status ok';
      roleStatus.textContent =
        action === 'set-master'
          ? `Đã đặt Master: ${r.data.masterTabId || 'OK'}`
          : `Đã đặt Sub-Agent "${r.data.agent?.name || name}" (${r.data.agent?.role || role}) trên ${r.data.tabId || 'tab'}`;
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
    btnSetMaster.disabled = false;
    btnSetSub.disabled = false;
    refreshStatus();
    refreshLogs();
  }
}

btnSetMaster.addEventListener('click', () => setTabRole('set-master'));
btnSetSub.addEventListener('click', () => setTabRole('register-subagent'));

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
      await chrome.storage.local.set({ extLogs: [] });
    } catch {}
    refreshLogs();
  });
}

addPopupLog('INFO', 'Popup opened');
refreshStatus();
refreshLogs();
setInterval(refreshLogs, 2500);
