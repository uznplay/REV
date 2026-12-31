const BRIDGE_PORT = 11438;
const BRIDGE_HOST = ['127', '0', '0', '1'].join('.');
const BRIDGE_URL = `${['http', '://'].join('')}${BRIDGE_HOST}:${BRIDGE_PORT}`;
let activePollTimer = null;
const MAX_EXT_LOGS = 80;
let extLogs = [];

function extLog(level, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  const line = `[${ts}] [${level}] ${String(msg)}`;
  extLogs.push(line);
  if (extLogs.length > MAX_EXT_LOGS) extLogs = extLogs.slice(-MAX_EXT_LOGS);
  try {
    chrome.storage?.local?.set?.({ extLogs });
  } catch {}
}

extLog('INFO', 'REV Gemini Bridge service worker started');

async function findGeminiTab() {
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  if (!tabs || tabs.length === 0) return null;
  return tabs.find((t) => t.active) || tabs[0];
}

async function reportStatus(extra = {}) {
  const tab = await findGeminiTab();
  const payload = {
    connected: true,
    hasGeminiTab: Boolean(tab),
    tabId: tab?.id || null,
    tabUrl: tab?.url || null,
    ...extra,
  };
  await chrome.storage.local.set({ bridgeStatus: payload });
  try {
    await fetch(`${BRIDGE_URL}/_bridge/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Local HTTP bridge server may not be started yet
  }
  return payload;
}

function runPromptInPage(args) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const findComposer = () =>
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('.ql-editor[role="textbox"][contenteditable="true"]') ||
        document.querySelector('div[role="textbox"][contenteditable="true"]');

      const findSendButton = () =>
        document.querySelector('button[aria-label*="Send" i]') ||
        document.querySelector('button[aria-label*="Gửi" i]') ||
        document.querySelector('button.send-button') ||
        document.querySelector('button[data-test-id="send-button"]');

      const isGenerating = () => {
        if (document.querySelector('model-response .markdown[aria-busy="true"]')) return true;
        const stopBtn =
          document.querySelector('button[aria-label*="Stop" i]') ||
          document.querySelector('button[aria-label*="Dừng" i]');
        return Boolean(stopBtn && stopBtn.offsetParent !== null);
      };

      const extractLastResponseText = () => {
        const responses = Array.from(document.querySelectorAll('model-response'));
        if (responses.length === 0) return '';
        const last = responses[responses.length - 1];
        const md = last.querySelector('.markdown') || last.querySelector('message-content') || last;
        const clone = md.cloneNode(true);
        clone.querySelectorAll('button, svg, mat-icon, .code-block-decoration').forEach((el) => el.remove());
        return (clone.innerText || clone.textContent || '').trim();
      };

      if (args.newChat) {
        const newChatBtn =
          document.querySelector('a[href="/app"]') ||
          document.querySelector('button[aria-label*="New chat" i]') ||
          document.querySelector('button[aria-label*="Cuộc trò chuyện mới" i]');
        if (newChatBtn) {
          newChatBtn.click();
          await sleep(800);
        }
      }

      const composer = findComposer();
      if (!composer) {
        return resolve({ ok: false, error: 'Composer not found on Gemini page' });
      }

      const beforeCount = document.querySelectorAll('model-response').length;
      const beforeText = extractLastResponseText();

      composer.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      const inserted = document.execCommand('insertText', false, args.prompt);
      if (!inserted) {
        composer.textContent = args.prompt;
        composer.dispatchEvent(
          new InputEvent('input', { bubbles: true, data: args.prompt, inputType: 'insertText' })
        );
      }

      await sleep(250);
      const sendBtn = findSendButton();
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
      } else {
        composer.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
        );
      }

      const timeoutMs = args.timeoutMs || 120000;
      const deadline = Date.now() + timeoutMs;
      let sawStarted = false;
      let lastText = '';
      let stableTicks = 0;

      while (Date.now() < deadline) {
        await sleep(350);
        const count = document.querySelectorAll('model-response').length;
        const busy = isGenerating();
        const currentText = extractLastResponseText();

        if (count > beforeCount || busy || (currentText && currentText !== beforeText)) {
          sawStarted = true;
        }

        if (sawStarted && currentText) {
          if (currentText === lastText && !busy) {
            stableTicks += 1;
            if (stableTicks >= 3) {
              return resolve({ ok: true, text: currentText, responseCount: count });
            }
          } else {
            stableTicks = 0;
            lastText = currentText;
          }
        }
      }

      if (lastText) {
        return resolve({ ok: true, text: lastText, partial: true });
      }
      resolve({ ok: false, error: 'Timeout waiting for Gemini response' });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err) });
    }
  });
}

async function executeJob(job) {
  let tab = await findGeminiTab();
  if (!tab) {
    tab = await chrome.tabs.create({ url: 'https://gemini.google.com/devmode', active: false });
    await new Promise((r) => setTimeout(r, 4000));
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: runPromptInPage,
      args: [
        {
          prompt: job.prompt,
          model: job.model || '',
          newChat: Boolean(job.newChat),
          timeoutMs: job.timeoutMs || 120000,
        },
      ],
    });
    const first = Array.isArray(results) ? results[0]?.result : null;
    return first || { ok: false, error: 'No result returned from executeScript' };
  } catch (err) {
    return { ok: false, error: `executeScript failed: ${err?.message || String(err)}` };
  }
}

async function pollLoop() {
  try {
    const res = await fetch(`${BRIDGE_URL}/_bridge/poll`, { method: 'GET' });
    if (res.status === 200) {
      const job = await res.json();
      if (job && job.id) {
        await chrome.storage.local.set({ lastJob: { id: job.id, state: 'running', at: Date.now() } });
        const result = await executeJob(job);
        await fetch(`${BRIDGE_URL}/_bridge/result`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: job.id, ...result }),
        });
        await chrome.storage.local.set({
          lastJob: { id: job.id, state: result.ok ? 'done' : 'error', error: result.error || null, at: Date.now() },
        });
      }
    }
  } catch {
    // Server offline or poll aborted; retry shortly
  } finally {
    activePollTimer = setTimeout(pollLoop, 600);
  }
}

function injectWakePromptInPage(promptText) {
  return new Promise(async (resolve) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const stopBtn =
        document.querySelector('button[aria-label*="Stop" i]') ||
        document.querySelector('button[aria-label*="Dừng" i]');
      const busy = Boolean(
        document.querySelector('model-response .markdown[aria-busy="true"]') ||
          (stopBtn && stopBtn.offsetParent !== null)
      );
      if (busy) return resolve({ ok: false, busy: true });

      const ed =
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('.ql-editor[role="textbox"][contenteditable="true"]') ||
        document.querySelector('div[role="textbox"][contenteditable="true"]');
      if (!ed) return resolve({ ok: false, error: 'Composer not found' });

      ed.focus();
      const lines = String(promptText || '').split(/\r?\n/);
      ed.replaceChildren(...lines.map((l) => {
        const p = document.createElement('p');
        if (l) p.textContent = l;
        else p.appendChild(document.createElement('br'));
        return p;
      }));
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));

      await sleep(350);
      const sendBtn =
        document.querySelector('button[aria-label*="Send" i]') ||
        document.querySelector('button[aria-label*="Gửi" i]') ||
        document.querySelector('button.send-button') ||
        document.querySelector('button[data-test-id="send-button"]');
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
        return resolve({ ok: true, via: 'click' });
      }
      ed.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
      return resolve({ ok: true, via: 'enter' });
    } catch (err) {
      return resolve({ ok: false, error: err?.message || String(err) });
    }
  });
}

let pendingLocalWakeEvent = null;

async function masterEventLoop() {
  try {
    const stored = await chrome.storage.local.get(['masterLoopEnabled']);
    const enabled = stored.masterLoopEnabled !== false; // default ON
    if (enabled) {
      if (!pendingLocalWakeEvent) {
        const res = await fetch(`${BRIDGE_URL}/_bridge/master-events`, { method: 'GET' });
        if (res.ok) {
          const data = await res.json();
          if (data?.event?.prompt) {
            pendingLocalWakeEvent = data.event;
          }
        }
      }
      if (pendingLocalWakeEvent) {
        const tab = await findGeminiTab();
        if (tab?.id) {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: injectWakePromptInPage,
            args: [pendingLocalWakeEvent.prompt],
          });
          const r = Array.isArray(results) ? results[0]?.result : null;
          if (r?.ok) {
            await chrome.storage.local.set({
              lastMasterWake: { id: pendingLocalWakeEvent.id, at: Date.now(), agents: pendingLocalWakeEvent.agents },
            });
            pendingLocalWakeEvent = null;
          }
          // If r?.busy === true, keep pendingLocalWakeEvent and retry on next tick!
        }
      }
    }
  } catch {
    // Bridge offline or tab unavailable; retry
  } finally {
    setTimeout(masterEventLoop, 3000);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'GET_STATUS') {
    reportStatus().then(sendResponse);
    return true;
  }
  if (msg?.type === 'SET_MASTER_LOOP') {
    chrome.storage.local.set({ masterLoopEnabled: Boolean(msg.enabled) }).then(() => {
      sendResponse({ ok: true, masterLoopEnabled: Boolean(msg.enabled) });
    });
    return true;
  }
  if (msg?.type === 'SET_TAB_ROLE') {
    (async () => {
      try {
        let activeTab = null;
        try {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const candidate = tabs && tabs[0];
          if (candidate && candidate.url && /^https?:\/\//i.test(candidate.url)) {
            activeTab = candidate;
          }
        } catch {}
        if (!activeTab) {
          activeTab = await findGeminiTab().catch(() => null);
        }
        const tabUrl = activeTab && /^https?:\/\//i.test(activeTab.url || '') ? activeTab.url : '';
        const swarmRole = msg.swarmRole || (msg.action === 'set-master' ? 'coordinator' : (msg.role === 'verifier' ? 'verifier' : 'worker'));
        extLog('INFO', `SET_TAB_ROLE action=${msg.action} name=${msg.name || 'sub-1'} role=${msg.role || 'qa'} swarmRole=${swarmRole} tabUrl=${tabUrl || '(auto)'}`);
        const res = await fetch(`${BRIDGE_URL}/_bridge/tab-role`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: msg.action,
            tabUrl,
            name: msg.name || 'sub-1',
            role: msg.role || 'qa',
            swarmRole,
            activate: Boolean(msg.activate),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false) {
          const errMsg = data?.error || `HTTP ${res.status}`;
          extLog('ERR', `SET_TAB_ROLE failed: ${errMsg}`);
          return sendResponse({ ok: false, error: errMsg });
        }
        extLog('INFO', `SET_TAB_ROLE OK: ${JSON.stringify({ action: data.action, masterTabId: data.masterTabId, tabId: data.tabId })}`);
        sendResponse(data);
      } catch (err) {
        const errMsg = err?.message || String(err);
        extLog('ERR', `SET_TAB_ROLE exception: ${errMsg}`);
        sendResponse({ ok: false, error: errMsg });
      }
    })();
    return true;
  }
  if (msg?.type === 'GET_SWARM_STATE') {
    (async () => {
      try {
        const res = await fetch(`${BRIDGE_URL}/api/swarm/state`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return sendResponse({ ok: false, error: data?.error || `HTTP ${res.status}` });
        sendResponse(data);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }
  if (msg?.type === 'GET_LOGS') {
    (async () => {
      let bridge = null;
      try {
        const res = await fetch(`${BRIDGE_URL}/_bridge/logs`);
        if (res.ok) bridge = await res.json();
      } catch {}
      if (extLogs.length === 0) {
        try {
          const st = await chrome.storage.local.get(['extLogs']);
          if (Array.isArray(st.extLogs)) extLogs = st.extLogs;
        } catch {}
      }
      sendResponse({ ok: true, extLogs, bridge });
    })();
    return true;
  }
  if (msg?.type === 'CLEAR_LOGS') {
    extLogs = [];
    chrome.storage.local.set({ extLogs: [] }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'TEST_PROMPT') {
    executeJob({
      id: `manual-${Date.now()}`,
      prompt: msg.prompt || 'Xin chào, hãy trả lời ngắn gọn: Bridge OK!',
      model: msg.model || '',
      newChat: Boolean(msg.newChat),
      timeoutMs: 60000,
    }).then(sendResponse);
    return true;
  }
});

chrome.alarms?.create?.('keepAlive', { periodInMinutes: 0.4 });
chrome.alarms?.onAlarm?.addListener?.(() => {
  reportStatus();
});

reportStatus();
pollLoop();
masterEventLoop();
