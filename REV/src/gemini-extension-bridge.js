#!/usr/bin/env node
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.GEMINI_BRIDGE_PORT || 11438);
const HOST = ['127', '0', '0', '1'].join('.');

const jobQueue = [];
const pendingWaiters = new Map(); // jobId -> { resolve, timer }
const pollWaiters = []; // [{ res, timer }]
let latestBridgeStatus = { connected: false, hasGeminiTab: false, updatedAt: null };

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}

function bridgeServerLog(level, ...args) {
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(...args);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 10 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function flattenMessages(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const extractText = (content) => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
    }
    return '';
  };

  const valid = messages
    .map((m) => ({ role: m.role || 'user', text: extractText(m.content).trim() }))
    .filter((m) => m.text);

  if (valid.length === 0) return '';
  if (valid.length === 1 && valid[0].role === 'user') return valid[0].text;

  const systemParts = valid.filter((m) => m.role === 'system').map((m) => m.text);
  const turns = valid.filter((m) => m.role !== 'system');
  const lastTurn = turns[turns.length - 1];
  const prior = turns.slice(0, -1);

  const out = [];
  if (systemParts.length > 0) {
    out.push(`System:\n${systemParts.join('\n\n')}`);
  }
  if (prior.length > 0) {
    out.push(
      'Previous conversation:\n' +
        prior.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.text}`).join('\n\n')
    );
  }
  if (lastTurn) {
    out.push(prior.length > 0 || systemParts.length > 0 ? `Current user message:\n${lastTurn.text}` : lastTurn.text);
  }
  return out.join('\n\n');
}

function enqueueJob(job) {
  if (pollWaiters.length > 0) {
    const waiter = pollWaiters.shift();
    clearTimeout(waiter.timer);
    sendJson(waiter.res, 200, job);
  } else {
    jobQueue.push(job);
  }
}

async function executeViaTabManager(job) {
  const tm = global.__REV_TAB_MANAGER__;
  if (!tm || typeof tm.listTabs !== 'function' || typeof tm.evaluate !== 'function') {
    return null;
  }

  const tabs = tm.listTabs();
  let geminiTab =
    tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com') && t.active) ||
    tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com'));

  if (!geminiTab) {
    geminiTab = tm.createTab('https://gemini.google.com/devmode', { activate: false });
    await new Promise((r) => setTimeout(r, 4500));
  }

  const script = `
    const args = ${JSON.stringify({
      prompt: job.prompt,
      model: job.model || '',
      newChat: Boolean(job.newChat),
      timeoutMs: job.timeoutMs || 120000,
    })};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      clone
        .querySelectorAll(
          'button, svg, mat-icon, .code-block-decoration, follow-up-chips, .follow-up-chips, [class*="follow-up"], [class*="suggestion"]'
        )
        .forEach((el) => el.remove());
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
      return { ok: false, error: 'Composer not found on Gemini page' };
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

    const deadline = Date.now() + (args.timeoutMs || 120000);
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
            return { ok: true, text: currentText, responseCount: count, via: 'tab-manager' };
          }
        } else {
          stableTicks = 0;
          lastText = currentText;
        }
      }
    }

    if (lastText) {
      return { ok: true, text: lastText, partial: true, via: 'tab-manager' };
    }
    return { ok: false, error: 'Timeout waiting for Gemini response' };
  `;

  try {
    return await tm.evaluate(script, geminiTab.id);
  } catch (err) {
    return { ok: false, error: `TabManager evaluate failed: ${err?.message || String(err)}` };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    const tm = global.__REV_TAB_MANAGER__;
    const tabs = tm && typeof tm.listTabs === 'function' ? tm.listTabs() : [];
    const geminiTab = tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com'));
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      queuedJobs: jobQueue.length,
      pendingJobs: pendingWaiters.size,
      tabManagerAvailable: Boolean(tm),
      geminiTab: geminiTab ? { id: geminiTab.id, url: geminiTab.url, title: geminiTab.title } : null,
      extension: latestBridgeStatus,
    });
  }

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const now = Math.floor(Date.now() / 1000);
    return sendJson(res, 200, {
      object: 'list',
      data: [
        { id: 'gemini-web', object: 'model', created: now, owned_by: 'rev-extension' },
        { id: 'gemini-2.5-pro', object: 'model', created: now, owned_by: 'rev-extension' },
        { id: 'gemini-2.5-flash', object: 'model', created: now, owned_by: 'rev-extension' },
        { id: 'gemini-thinking', object: 'model', created: now, owned_by: 'rev-extension' },
      ],
    });
  }

  if (req.method === 'GET' && url.pathname === '/_bridge/logs') {
    let lines = [];
    try {
      const fs = require('fs');
      const path = require('path');
      const userDataDir = process.env.REV_USER_DATA_DIR || path.join(path.resolve(__dirname, '..'), 'user-data');
      const logFile = path.join(userDataDir, 'rev-bridge.log');
      if (fs.existsSync(logFile)) {
        const raw = fs.readFileSync(logFile, 'utf8');
        lines = raw.split(/\r?\n/).filter(Boolean).slice(-60);
      }
    } catch {
      /* ignore */
    }
    const swarm = global.__REV_AGENT_SWARM__;
    const loop = swarm && typeof swarm.getLoopConfig === 'function' ? swarm.getLoopConfig() : null;
    const agents = swarm && swarm.agents ? [...swarm.agents.values()].map((a) => ({ name: a.name, role: a.role, status: a.status, tabId: a.tabId })) : [];
    return sendJson(res, 200, { ok: true, loop, agents, lines });
  }

  if (req.method === 'POST' && url.pathname === '/_bridge/status') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      latestBridgeStatus = { ...parsed, updatedAt: new Date().toISOString() };
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/_bridge/poll') {
    latestBridgeStatus.connected = true;
    latestBridgeStatus.updatedAt = new Date().toISOString();

    if (jobQueue.length > 0) {
      const next = jobQueue.shift();
      return sendJson(res, 200, next);
    }

    const timer = setTimeout(() => {
      const idx = pollWaiters.findIndex((w) => w.res === res);
      if (idx !== -1) pollWaiters.splice(idx, 1);
      sendJson(res, 204, {});
    }, 20000);

    pollWaiters.push({ res, timer });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/_bridge/result') {
    try {
      const raw = await readBody(req);
      const data = JSON.parse(raw || '{}');
      latestBridgeStatus.lastResult = {
        id: data.id,
        ok: Boolean(data.ok),
        error: data.error || null,
        at: new Date().toISOString(),
      };
      const waiter = pendingWaiters.get(data.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingWaiters.delete(data.id);
        waiter.resolve(data);
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/agents') {
    if (!global.__REV_AGENT_SWARM__) {
      return sendJson(res, 200, { count: 0, agents: [], loop: null });
    }
    try {
      const list = await global.__REV_AGENT_SWARM__.list();
      return sendJson(res, 200, { ...list, loop: global.__REV_AGENT_SWARM__.getLoopConfig() });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/_bridge/master-events') {
    const swarm = global.__REV_AGENT_SWARM__;
    if (!swarm) return sendJson(res, 200, { event: null, loop: null });
    const evt = swarm.popMasterEvent();
    return sendJson(res, 200, { event: evt, loop: swarm.getLoopConfig() });
  }

  if (req.method === 'POST' && url.pathname === '/_bridge/master-loop') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm) return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager not ready' });
      const loop = swarm.setLoopConfig(body);
      return sendJson(res, 200, { ok: true, loop });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // --- Antigravity-style Swarm HTTP API ---
  if (req.method === 'GET' && url.pathname === '/api/swarm/state') {
    const swarm = global.__REV_AGENT_SWARM__;
    if (!swarm || typeof swarm.getSwarmState !== 'function') {
      return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
    }
    const boardSince = Number(url.searchParams.get('since') || 0);
    const boardLimit = Number(url.searchParams.get('limit') || 50);
    return sendJson(res, 200, swarm.getSwarmState({ boardSince, boardLimit }));
  }

  if (req.method === 'POST' && url.pathname === '/api/swarm/task') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm || typeof swarm.createSwarmTask !== 'function') {
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
      }
      const result = await swarm.createSwarmTask({
        title: body.title,
        task: body.task,
        goal: body.goal,
        dod: body.dod,
        assignee: body.assignee,
        role: body.role,
        ownedFiles: body.ownedFiles,
        maxRounds: body.maxRounds,
        requireVerifier: body.requireVerifier,
        autoDispatch: body.autoDispatch !== false,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/swarm/task/verify') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm || typeof swarm.verifyTask !== 'function') {
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
      }
      const result = await swarm.verifyTask({
        taskId: body.taskId,
        passed: body.passed,
        feedback: body.feedback,
        verifier: body.verifier,
        autoDispatch: body.autoDispatch !== false,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/swarm/task/retry') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm || typeof swarm.retryTask !== 'function') {
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
      }
      const result = await swarm.retryTask({
        taskId: body.taskId,
        feedback: body.feedback,
        autoDispatch: body.autoDispatch !== false,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/swarm/board') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm || typeof swarm.postBoardMessage !== 'function') {
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
      }
      const message = swarm.postBoardMessage({
        from: body.from,
        to: body.to,
        taskId: body.taskId,
        type: body.type,
        status: body.status,
        text: body.text,
        contract: body.contract,
      });
      return sendJson(res, 200, { ok: true, message });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/swarm/board') {
    const swarm = global.__REV_AGENT_SWARM__;
    if (!swarm || typeof swarm.getBoard !== 'function') {
      return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
    }
    const since = Number(url.searchParams.get('since') || 0);
    const limit = Number(url.searchParams.get('limit') || 50);
    return sendJson(res, 200, swarm.getBoard({ since, limit }));
  }

  if (req.method === 'POST' && url.pathname === '/api/swarm/reset') {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const swarm = global.__REV_AGENT_SWARM__;
      if (!swarm || typeof swarm.resetSwarm !== 'function') {
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager swarm API not ready' });
      }
      return sendJson(res, 200, swarm.resetSwarm({ closeTabs: Boolean(body.closeTabs) }));
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

function resolveTabManagerTabId(tm, rawTabId, fallbackUrl = '') {
  if (!tm || typeof tm.listTabs !== 'function') return rawTabId || null;
  const tabs = tm.listTabs();
  if (!Array.isArray(tabs) || tabs.length === 0) return rawTabId || null;
  const wanted = rawTabId !== undefined && rawTabId !== null ? String(rawTabId).trim() : '';
  if (wanted) {
    const exact = tabs.find((t) => String(t.id) === wanted);
    if (exact) return exact.id;
  }
  if (fallbackUrl) {
    const activeByUrl = tabs.find((t) => String(t.url || '') === String(fallbackUrl) && t.active);
    if (activeByUrl) return activeByUrl.id;
    const byUrl = tabs.find((t) => String(t.url || '') === String(fallbackUrl));
    if (byUrl) return byUrl.id;
  }
  return (
    tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com') && t.active)?.id ||
    tabs.find((t) => t.active)?.id ||
    tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com'))?.id ||
    null
  );
}

  if (req.method === 'POST' && url.pathname === '/_bridge/tab-role') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const swarm = global.__REV_AGENT_SWARM__;
      bridgeServerLog('log', '[REV Bridge /_bridge/tab-role] request', {
        action: body.action,
        rawTabId: body.tabId || null,
        adoptTabId: body.adoptTabId || null,
        tabUrl: body.tabUrl || '',
        name: body.name || null,
        role: body.role || null,
        hasSwarm: Boolean(swarm),
      });
      if (!swarm) {
        bridgeServerLog('warn', '[REV Bridge /_bridge/tab-role] 503 AgentSwarmManager not ready');
        return sendJson(res, 503, { ok: false, error: 'AgentSwarmManager not ready' });
      }

      const action = String(body.action || '').trim().toLowerCase();
      const tm = global.__REV_TAB_MANAGER__;
      const tabId = resolveTabManagerTabId(tm, body.tabId || body.adoptTabId || null, body.tabUrl || '');
      bridgeServerLog('log', '[REV Bridge /_bridge/tab-role] resolved tabId', { action, tabId });

      if (action === 'set-master') {
        if (!tabId) {
          bridgeServerLog('warn', '[REV Bridge /_bridge/tab-role] missing tabId for set-master');
          return sendJson(res, 400, { ok: false, error: 'Missing tabId for set-master' });
        }
        if (typeof swarm.setMasterTab === 'function') {
          const result = await swarm.setMasterTab(tabId, { tabUrl: body.tabUrl || '' });
          bridgeServerLog('log', '[REV Bridge /_bridge/tab-role] set-master result', {
            masterTabId: result?.masterTabId || tabId,
            ok: result?.ok !== false,
          });
          return sendJson(res, 200, result);
        }
        for (const [k, a] of [...swarm.agents.entries()]) {
          if (a.tabId === tabId) swarm.agents.delete(k);
        }
        swarm.setLoopConfig({ masterTabId: tabId });
        if (typeof swarm._markTabAsMaster === 'function') {
          await swarm._markTabAsMaster(tabId);
        }
        return sendJson(res, 200, { ok: true, action: 'set-master', masterTabId: tabId });
      }

      if (action === 'register-subagent') {
        if (!tabId) {
          bridgeServerLog('warn', '[REV Bridge /_bridge/tab-role] missing tabId for register-subagent');
          return sendJson(res, 400, { ok: false, error: 'Missing tabId for register-subagent' });
        }
        if (typeof swarm.registerSubAgentTab === 'function') {
          const result = await swarm.registerSubAgentTab({
            name: body.name || 'sub-1',
            role: body.role || 'qa',
            adoptTabId: tabId,
            activate: Boolean(body.activate),
            tabUrl: body.tabUrl || '',
          });
          bridgeServerLog('log', '[REV Bridge /_bridge/tab-role] register-subagent result', {
            tabId: result?.tabId || tabId,
            agentName: result?.agent?.name || body.name || 'sub-1',
            ok: result?.ok !== false,
          });
          return sendJson(res, 200, result);
        }
        if (swarm.loopConfig?.masterTabId === tabId) {
          swarm.setLoopConfig({ masterTabId: null });
        }
        const agentInfo = await swarm.spawn({
          name: body.name || 'sub-1',
          role: body.role || 'qa',
          adoptTabId: tabId,
          activate: Boolean(body.activate),
          reuseRole: false,
        });
        if (typeof swarm._markTabAsSubAgent === 'function') {
          await swarm._markTabAsSubAgent(tabId, body.role || 'qa');
        }
        return sendJson(res, 200, { ok: true, action: 'register-subagent', tabId, agent: agentInfo?.agent || null });
      }

      bridgeServerLog('warn', '[REV Bridge /_bridge/tab-role] unsupported action', action);
      return sendJson(res, 400, { ok: false, error: 'Unsupported action. Use "set-master" or "register-subagent".' });
    } catch (err) {
      bridgeServerLog('error', '[REV Bridge /_bridge/tab-role] error', err?.message || String(err));
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

async function handleIdeConfigRequest(req, res, pathname) {
  const fs = require('fs');
  const path = require('path');
  const rootDir = path.resolve(__dirname, '..');
  const userDataDir = process.env.REV_USER_DATA_DIR || path.join(rootDir, 'user-data');
  const cfgPath = path.join(userDataDir, 'ide-mcp-config.json');

  if (req.method === 'GET' && pathname === '/_bridge/ide-config') {
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      config = {};
    }
    return sendJson(res, 200, { ok: true, config });
  }

  if (req.method === 'POST' && pathname === '/_bridge/ide-config') {
    const raw = await readBody(req);
    const body = JSON.parse(raw || '{}');
    const incoming = body && typeof body.config === 'object' && body.config ? body.config : body;

    let current = {};
    try {
      current = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      current = {};
    }

    const next = { ...current };
    const fields = ['geminiApiKey', 'geminiVisionModel', 'ngrokAuthtoken', 'ngrokDomain', 'tunnel'];
    for (const key of fields) {
      if (Object.prototype.hasOwnProperty.call(incoming, key)) {
        const val = String(incoming[key] ?? '').trim();
        if (val) next[key] = val;
        else delete next[key];
      }
    }

    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return sendJson(res, 200, { ok: true, syncedToFile: true, config: next });
  }

  return false;
}

  const ideCfgHandled = await handleIdeConfigRequest(req, res, url.pathname);
  if (ideCfgHandled !== false) return;

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const prompt = flattenMessages(body.messages);
      if (!prompt) {
        return sendJson(res, 400, { error: { message: 'messages is required', type: 'invalid_request_error' } });
      }

      const jobId = `job-${crypto.randomUUID()}`;
      const timeoutMs = Number(body.timeout_ms || 120000);
      const job = {
        id: jobId,
        prompt,
        model: body.model || 'gemini-web',
        newChat: Boolean(body.new_chat),
        timeoutMs,
      };

      let result = null;
      const agentMatch = String(body.model || '').match(/@([a-z0-9_-]+)$/i);
      if (agentMatch && global.__REV_AGENT_SWARM__) {
        const agentName = agentMatch[1].toLowerCase();
        const swarm = global.__REV_AGENT_SWARM__;
        const subAgentTask = /@rev\s*(?:unified|agent\s+ide)\b/i.test(prompt)
          ? prompt
          : `@Rev Unified ${prompt}`;
        await swarm.spawn({ name: agentName, role: agentName });
        await swarm.assign({ name: agentName, task: subAgentTask, newChat: Boolean(body.new_chat) });
        const deadline = Date.now() + timeoutMs;
        let st = await swarm.status({ name: agentName, waitMs: 12000 });
        while ((st.status === 'working' || st.status === 'waiting_permission') && Date.now() < deadline) {
          if (st.status === 'waiting_permission') {
            await swarm.approve({ name: agentName, always: true });
          }
          st = await swarm.status({ name: agentName, waitMs: 12000 });
        }
        const finalRes = await swarm.readResult({ name: agentName });
        result = finalRes.response
          ? { ok: true, text: finalRes.response }
          : { ok: false, error: `Agent "${agentName}" finished with status=${finalRes.status} and empty response` };
      } else if (global.__REV_TAB_MANAGER__) {
        result = await executeViaTabManager(job);
      }

      if (!result) {
        result = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            pendingWaiters.delete(jobId);
            resolve({ ok: false, error: 'Bridge server timeout waiting for REV Extension' });
          }, timeoutMs + 8000);

          pendingWaiters.set(jobId, { resolve, timer });
          enqueueJob(job);
        });
      }

      if (!result.ok) {
        return sendJson(res, 502, {
          error: { message: result.error || 'Gemini Web Bridge failed', type: 'upstream_error' },
        });
      }

      const created = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const model = body.model || 'gemini-web';
      const content = result.text || '';

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        const chunk1 = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        };
        const chunk2 = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      return sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (err) {
      return sendJson(res, 500, { error: { message: err.message, type: 'server_error' } });
    }
  }

  sendJson(res, 404, { error: 'Not Found' });
});

function startBridge(port = PORT) {
  if (!server.listening) {
    server.listen(port, HOST, () => {
      console.log(`[REV Gemini Bridge] OpenAI-compatible API listening on http://${HOST}:${port}/v1`);
    });
  }
  return server;
}

if (require.main === module) {
  startBridge(PORT);
}

module.exports = { startBridge, server };
