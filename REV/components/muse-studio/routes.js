'use strict';

const fs = require('fs');
const path = require('path');
const {
  parsePrompts,
  pairReferences,
  parseProxy,
  parseCookies,
  parseBatchLoginLines,
  DEFAULT_TEMPLATES,
  DEFAULT_RATIOS,
} = require('./muse-logic');

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 30 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isPathInside(targetPath, allowedRoot) {
  if (!targetPath || !allowedRoot) return false;
  const normTarget = path.resolve(targetPath).toLowerCase();
  const normRoot = path.resolve(allowedRoot).toLowerCase();
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

function createMuseRoutes({ store, engine }) {
  const uiFile = path.join(__dirname, 'ui', 'index.html');

  return async function handleMuseRequest(req, res, pathname, parsedUrl) {
    // Dashboard HTML
    if (req.method === 'GET' && (pathname === '/muse' || pathname === '/muse/')) {
      try {
        const html = fs.readFileSync(uiFile, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load Muse Studio UI: ${err?.message || err}`);
      }
      return true;
    }

    if (!pathname.startsWith('/api/muse')) return false;

    try {
      // SSE events stream
      if (req.method === 'GET' && pathname === '/api/muse/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const onEvent = (evt) => {
          try {
            res.write(`data: ${JSON.stringify(evt)}\n\n`);
          } catch {}
        };
        engine.on('event', onEvent);
        req.on('close', () => engine.off('event', onEvent));
        res.write(`data: ${JSON.stringify({ type: 'state', data: engine.getSummary() })}\n\n`);
        return true;
      }

function getMuseComponentVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'component.json'), 'utf8'));
    return String(manifest?.version || '');
  } catch {
    return '';
  }
}

      // Full state snapshot
      if (req.method === 'GET' && pathname === '/api/muse/state') {
        const pid = Number(parsedUrl?.searchParams?.get('projectId') || 0) || undefined;
        sendJson(res, 200, { ok: true, museVersion: getMuseComponentVersion(), ratios: DEFAULT_RATIOS, ...engine.getFullState(pid) });
        return true;
      }

      // Safe local media preview (restricted strictly to output_dir and refsDir)
      if (req.method === 'GET' && pathname === '/api/muse/media') {
        const rawPath = parsedUrl?.searchParams?.get('path') || '';
        const settings = store.getSettings();
        const allowedRoots = [
          settings.output_dir || store.defaultOutputDir,
          store.defaultOutputDir,
          store.refsDir,
        ];
        if (!rawPath || !allowedRoots.some((root) => isPathInside(rawPath, root))) {
          sendJson(res, 403, { ok: false, error: 'Đường dẫn media không hợp lệ.' });
          return true;
        }
        if (!fs.existsSync(rawPath)) {
          sendJson(res, 404, { ok: false, error: 'File không tồn tại.' });
          return true;
        }
        const ext = path.extname(rawPath).toLowerCase();
        const stat = fs.statSync(rawPath);
        res.writeHead(200, {
          'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
          'Content-Length': stat.size,
          'Cache-Control': 'private, max-age=300',
        });
        fs.createReadStream(rawPath).pipe(res);
        return true;
      }

      // Library
      if (req.method === 'GET' && pathname === '/api/muse/library') {
        const projectId = Number(parsedUrl?.searchParams?.get('projectId') || 0) || undefined;
        const type = parsedUrl?.searchParams?.get('type') || 'all';
        const search = parsedUrl?.searchParams?.get('search') || '';
        sendJson(res, 200, { ok: true, ...engine.getLibrary({ projectId, type, search }) });
        return true;
      }

      // ---- Projects ----
      if (req.method === 'GET' && pathname === '/api/muse/projects') {
        sendJson(res, 200, { ok: true, projects: store.listProjects() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/projects') {
        const body = await readJsonBody(req);
        const p = store.createProject(body.name);
        sendJson(res, 200, { ok: true, project: p });
        return true;
      }
      const projMatch = pathname.match(/^\/api\/muse\/projects\/(\d+)$/);
      if (projMatch) {
        const id = Number(projMatch[1]);
        if (req.method === 'PATCH' || req.method === 'PUT') {
          const body = await readJsonBody(req);
          const p = store.renameProject(id, body.name);
          sendJson(res, p ? 200 : 404, p ? { ok: true, project: p } : { ok: false, error: 'Not found' });
          return true;
        }
        if (req.method === 'DELETE') {
          const ok = store.deleteProject(id);
          sendJson(res, ok ? 200 : 404, { ok });
          return true;
        }
      }

      // ---- Tasks ----
      if (req.method === 'GET' && pathname === '/api/muse/tasks') {
        const projectId = Number(parsedUrl?.searchParams?.get('projectId') || 0) || undefined;
        const status = parsedUrl?.searchParams?.get('status') || undefined;
        const search = parsedUrl?.searchParams?.get('search') || undefined;
        sendJson(res, 200, { ok: true, tasks: store.listTasks({ projectId, status, search }) });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/tasks/bulk') {
        const body = await readJsonBody(req);
        const projectId = Number(body.projectId || store.ensureDefaultProject().id);
        const type = body.type === 'video' ? 'video' : 'image';
        const ratio = body.ratio || '16:9';
        const count = type === 'video' ? 1 : Math.min(4, Math.max(1, Number(body.count) || 1));
        const prompts = Array.isArray(body.prompts)
          ? body.prompts.map((x) => String(x || '').trim()).filter(Boolean)
          : parsePrompts(body.promptText || '', body.separator || '');
        if (!prompts.length) {
          sendJson(res, 400, { ok: false, error: 'Chưa có prompt nào.' });
          return true;
        }
        const refs = Array.isArray(body.refs) ? body.refs : [];
        const paired = pairReferences(prompts, refs, body.pairMode || 'pair');
        const created = store.addTasks(
          prompts.map((prompt, i) => ({
            project_id: projectId,
            type,
            prompt,
            ratio,
            count,
            refs: paired[i] || [],
          }))
        );
        if (body.runImmediately !== false) {
          engine.enqueueTasks(created.map((t) => t.id));
        }
        sendJson(res, 200, { ok: true, created, count: created.length });
        return true;
      }
      // Dedicated Batch Image -> Video endpoint (pairs images sorted by filename with prompts 1-to-1)
      if (req.method === 'POST' && pathname === '/api/muse/tasks/image-to-video') {
        const body = await readJsonBody(req);
        const projectId = Number(body.projectId || store.ensureDefaultProject().id);
        const ratio = body.ratio || '16:9';
        const refs = (Array.isArray(body.refs) ? body.refs : [])
          .filter(Boolean)
          .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }));
        const prompts = Array.isArray(body.prompts)
          ? body.prompts.map((x) => String(x || '').trim()).filter(Boolean)
          : parsePrompts(body.promptText || '', body.separator || '');
        const total = Math.min(refs.length, prompts.length);
        if (!total) {
          sendJson(res, 400, { ok: false, error: 'Cần chọn ít nhất 1 cặp ảnh và prompt.' });
          return true;
        }
        const items = Array.from({ length: total }, (_, i) => ({
          project_id: projectId,
          type: 'video',
          name: `i2v_${String(i + 1).padStart(3, '0')}`,
          prompt: prompts[i],
          ratio,
          count: 1,
          refs: [refs[i]],
        }));
        const created = store.addTasks(items);
        if (body.runImmediately !== false) {
          engine.enqueueTasks(created.map((t) => t.id));
        }
        sendJson(res, 200, { ok: true, created, count: created.length, skippedImages: refs.length - total, skippedPrompts: prompts.length - total });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/tasks/action') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
        if (action === 'run') {
          const queued = engine.enqueueTasks(ids);
          sendJson(res, 200, { ok: true, queued });
          return true;
        }
        if (action === 'retry_errors') {
          const projectId = Number(body.projectId || 0) || undefined;
          const errs = store.listTasks({ projectId, status: 'error' }).map((t) => t.id);
          for (const id of errs) store.updateTask(id, { attempts: 0, error: '' });
          const queued = engine.enqueueTasks(errs);
          sendJson(res, 200, { ok: true, queued });
          return true;
        }
        if (action === 'resume_pending') {
          sendJson(res, 200, engine.resumePendingTasks());
          return true;
        }
        if (action === 'dismiss_pending') {
          sendJson(res, 200, engine.dismissPendingTasks());
          return true;
        }
        if (action === 'stop' || action === 'stop_all') {
          if (action === 'stop' && ids.length) engine.stopTasks(ids); else engine.stopAll();
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (action === 'delete') {
          engine.stopTasks(ids);
          const deleted = store.deleteTasks(ids);
          sendJson(res, 200, { ok: true, deleted });
          return true;
        }
        if (action === 'open_browser') {
          const out = await engine.openTaskBrowser(ids[0]);
          sendJson(res, out.ok ? 200 : 400, out);
          return true;
        }
        if (action === 'hide_browser') {
          const out = engine.hideTaskBrowser(ids[0]);
          sendJson(res, out.ok ? 200 : 400, out);
          return true;
        }
        if (action === 'renumber') {
          const list = store.renumberProject(Number(body.projectId || store.ensureDefaultProject().id));
          sendJson(res, 200, { ok: true, count: list.length });
          return true;
        }
        sendJson(res, 400, { ok: false, error: `Unknown action: ${action}` });
        return true;
      }

      // ---- Reference upload (base64 JSON) ----
      if (req.method === 'POST' && pathname === '/api/muse/refs') {
        const body = await readJsonBody(req);
        const files = Array.isArray(body.files) ? body.files : [];
        const saved = [];
        for (const f of files) {
          if (!f || !f.dataUrl) continue;
          const m = String(f.dataUrl).match(/^data:image\/([a-z0-9+]+);base64,(.+)$/i);
          if (!m) continue;
          const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase().replace(/[^a-z0-9]/g, '');
          const cleanName = path.basename(String(f.name || `ref.${ext}`)).replace(/[<>:"/\\|?*]/g, '_');
          const outPath = path.join(store.refsDir, `${Date.now()}_${cleanName}`);
          fs.writeFileSync(outPath, Buffer.from(m[2], 'base64'));
          saved.push({ name: cleanName, path: outPath });
        }
        sendJson(res, 200, { ok: true, files: saved });
        return true;
      }

      // ---- Merge Videos ----
      if (req.method === 'POST' && pathname === '/api/muse/merge') {
        const body = await readJsonBody(req);
        const record = await engine.mergeVideos({
          projectId: Number(body.projectId || store.ensureDefaultProject().id),
          taskIds: Array.isArray(body.taskIds) ? body.taskIds : [],
          name: body.name || '',
        });
        sendJson(res, 200, { ok: true, merge: record });
        return true;
      }

      // ---- Accounts ----
      if (req.method === 'GET' && pathname === '/api/muse/accounts') {
        sendJson(res, 200, { ok: true, accounts: store.listAccounts() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/accounts') {
        const body = await readJsonBody(req);
        const count = Math.min(20, Math.max(1, Number(body.count) || 1));
        const created = [];
        let skipped = 0;
        try {
          for (let i = 0; i < count; i += 1) {
            const res = store.addAccount(count === 1 ? body : {});
            if (res && res.duplicate) { skipped += 1; continue; }
            created.push(res);
          }
          sendJson(res, 200, { ok: true, created, skipped, account: created[0] || null });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || String(err), created, skipped });
        }
        return true;
      }
      // Bulk account actions (must be matched before /accounts/:id)
      if (req.method === 'POST' && pathname === '/api/muse/accounts/action') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        const out = await engine.accountsActionAll(action);
        sendJson(res, 200, out);
        return true;
      }
      // Auto Batch Login (email | mailbox_url)
      if (req.method === 'POST' && pathname === '/api/muse/accounts/batch-login') {
        const body = await readJsonBody(req);
        const entries = Array.isArray(body.entries)
          ? body.entries
          : parseBatchLoginLines(body.raw || '');
        const out = await engine.startBatchLogin(entries, { concurrency: Number(body.concurrency) || 1 });
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/muse/accounts/batch-login/status') {
        sendJson(res, 200, { ok: true, ...engine.getBatchLoginStatus() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/accounts/batch-login/stop') {
        sendJson(res, 200, { ok: true, ...engine.stopBatchLogin() });
        return true;
      }
      // Auto Batch Register via Proxy
      if (req.method === 'POST' && pathname === '/api/muse/accounts/batch-register') {
        const body = await readJsonBody(req);
        const entries = Array.isArray(body.entries)
          ? body.entries
          : (body.raw ? parseBatchLoginLines(body.raw) : []);
        const out = await engine.startBatchRegister({
          count: Number(body.count) || 1,
          domain: body.domain || 'gndaihub.site',
          entries,
          concurrency: Number(body.concurrency) || 1,
          visible: Boolean(body.visible),
          maxProxyRetries: body.maxProxyRetries !== undefined ? Number(body.maxProxyRetries) : 4,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/muse/accounts/batch-register/status') {
        sendJson(res, 200, { ok: true, ...engine.getBatchRegisterStatus() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/accounts/batch-register/stop') {
        sendJson(res, 200, { ok: true, ...engine.stopBatchRegister() });
        return true;
      }
      const accMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)$/);
      if (accMatch) {
        const id = decodeURIComponent(accMatch[1]);
        if (req.method === 'PATCH' || req.method === 'PUT') {
          const body = await readJsonBody(req);
          const a = store.updateAccount(id, body);
          if (a && body.enabled === false) {
            engine.stopAccountTasks(id, { requeue: true });
          }
          sendJson(res, a ? 200 : 404, a ? { ok: true, account: a } : { ok: false, error: 'Not found' });
          return true;
        }
        if (req.method === 'DELETE') {
          const out = await engine.deleteAccountClean(id);
          sendJson(res, out.ok ? 200 : 404, out);
          return true;
        }
      }
      const accIpMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/check-ip$/);
      if (accIpMatch && req.method === 'POST') {
        const id = decodeURIComponent(accIpMatch[1]);
        const acc = store.getAccount(id);
        if (!acc) { sendJson(res, 404, { ok: false, error: 'Account not found' }); return true; }
        const out = await engine.driver.checkSlotIp(acc);
        sendJson(res, 200, out);
        return true;
      }
      const accBrowserMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/browser$/);
      if (accBrowserMatch && req.method === 'POST') {
        const id = decodeURIComponent(accBrowserMatch[1]);
        const acc = store.getAccount(id);
        if (!acc) {
          sendJson(res, 404, { ok: false, error: 'Account not found' });
          return true;
        }
        const body = await readJsonBody(req);
        sendJson(res, 200, await engine.driver.browserControl(acc, body));
        return true;
      }
      const accActMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/action$/);
      if (accActMatch && req.method === 'POST') {
        const id = decodeURIComponent(accActMatch[1]);
        const acc = store.getAccount(id);
        if (!acc) {
          sendJson(res, 404, { ok: false, error: 'Account not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (action === 'login') {
          sendJson(res, 200, await engine.driver.openForLogin(acc));
          return true;
        }
        if (action === 'check_cookie') {
          sendJson(res, 200, await engine.driver.checkCookie(acc));
          return true;
        }
        if (action === 'refresh_cookie') {
          sendJson(res, 200, await engine.driver.refreshCookie(acc));
          return true;
        }
        if (action === 'check_quota') {
          sendJson(res, 200, await engine.driver.checkQuota(acc));
          return true;
        }
        if (action === 'dump_controls') {
          sendJson(res, 200, await engine.driver.dumpControls(acc));
          return true;
        }
        if (action === 'release_hold') {
          engine.driver.releaseHold(id);
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (action === 'import_cookies') {
          const cookies = parseCookies(body.cookies || '');
          sendJson(res, 200, await engine.driver.importCookies(acc, cookies));
          return true;
        }
        if (action === 'reset_quota') {
          store.updateAccount(id, { quota_percent: 0, quota_exhausted: false, quota_text: '0%' });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (action === 'close_browser') {
          engine.driver.closeAccount(id);
          sendJson(res, 200, { ok: true });
          return true;
        }
        sendJson(res, 400, { ok: false, error: `Unknown account action: ${action}` });
        return true;
      }

      // ---- Proxies ----
      if (req.method === 'GET' && pathname === '/api/muse/proxies') {
        sendJson(res, 200, {
          ok: true,
          proxies: store.listProxies().map(({ password, ...rest }) => rest),
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/proxies') {
        const body = await readJsonBody(req);
        const lines = String(body.raw || '').split(/\r?\n/);
        const added = [];
        let skipped = 0;
        for (const line of lines) {
          const parsed = parseProxy(line);
          if (!parsed) continue;
          const p = store.addProxy(parsed);
          if (p) added.push(p);
          else skipped += 1;
        }
        sendJson(res, 200, { ok: true, added: added.length, skipped });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/proxies/action') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (action === 'test_all') {
          const out = await engine.testAllProxies();
          sendJson(res, out.ok ? 200 : 400, out);
          return true;
        }
        if (action === 'assign_auto') {
          const out = store.autoAssignProxies();
          sendJson(res, 200, { ok: true, ...out });
          return true;
        }
        if (action === 'unassign_all') {
          for (const a of store.listAccounts()) store.updateAccount(a.id, { proxy_id: null });
          sendJson(res, 200, { ok: true });
          return true;
        }
        if (action === 'delete_dead') {
          const dead = store.listProxies().filter((p) => p.status === 'dead');
          for (const p of dead) store.deleteProxy(p.id);
          sendJson(res, 200, { ok: true, deleted: dead.length });
          return true;
        }
        sendJson(res, 400, { ok: false, error: `Unknown proxy action: ${action}` });
        return true;
      }

      // ---- HMA VPN Canada Fallback ----
      if (req.method === 'GET' && pathname === '/api/muse/hma/status') {
        const out = await engine.hmaAction('status');
        sendJson(res, 200, out);
        return true;
      }
      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/muse/hma/startup-check') {
        const out = await engine.reconcileHmaAvailability({ retries: 3, source: 'app_open' });
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/hma/onboarding') {
        const body = await readJsonBody(req);
        const out = await engine.submitHmaOnboarding({ enabled: body.enabled !== false });
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      // ---- muse2api OpenAI-compatible Sub-Agent Gateway (/api/muse/v1/*) & Orchestrator ----
      if (req.method === 'GET' && pathname === '/api/muse/v1/models') {
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'muse-subagent', object: 'model', created: nowSec, owned_by: 'muse-studio' },
            { id: 'muse-chat', object: 'model', created: nowSec, owned_by: 'muse-studio' },
          ],
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/v1/chat/completions') {
        const body = await readJsonBody(req);
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const prompt = msgs.length
          ? msgs.map((m) => `${m.role === 'system' ? '[System] ' : (m.role === 'assistant' ? '[Assistant] ' : '')}${typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')}`).join('\n\n')
          : String(body.prompt || '');
        const model = String(body.model || 'muse-subagent');
        const out = await engine.runChat({ prompt, model, timeoutSec: Number(body.timeoutSec) || 120 });
        const created = Math.floor(Date.now() / 1000);
        const id = `chatcmpl-muse-${created}-${Math.random().toString(16).slice(2, 8)}`;
        if (body.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const chunk = {
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { role: 'assistant', content: out.text }, finish_reason: null }],
          };
          const done = {
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write(`data: ${JSON.stringify(done)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return true;
        }
        sendJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model,
          muse_account: out.accountName,
          elapsed_ms: out.elapsedMs,
          choices: [{ index: 0, message: { role: 'assistant', content: out.text }, finish_reason: 'stop' }],
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/subagent/delegate') {
        const body = await readJsonBody(req);
        const out = await engine.delegateSubagents({
          tasks: body.tasks || [],
          maxConcurrency: Number(body.maxConcurrency) || 3,
          timeoutSec: Number(body.timeoutSec) || 120,
          model: String(body.model || 'muse-subagent'),
        });
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/subagent/agent') {
        const body = await readJsonBody(req);
        const out = await engine.runSubagentLoop({
          task: body.task || body.prompt || '',
          cwd: body.cwd || process.cwd(),
          maxSteps: Number(body.maxSteps) || 8,
          allowWrite: Boolean(body.allowWrite),
          allowShell: Boolean(body.allowShell),
          timeoutSec: Number(body.timeoutSec) || 90,
        });
        sendJson(res, 200, out);
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/muse/supabase/status') {
        sendJson(res, 200, { ok: true, ...engine.supabase.getStatus() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/supabase/action') {
        const body = await readJsonBody(req);
        const action = String(body.action || 'status');
        let out;
        if (action === 'test') out = await engine.supabase.testConnection();
        else if (action === 'pull') out = await engine.supabase.pullAll({ silent: false });
        else if (action === 'push_all') out = await engine.supabase.pushAllLocal();
        else out = { ok: true, ...engine.supabase.getStatus() };
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/hma/action') {
        const body = await readJsonBody(req);
        const action = String(body.action || 'status');
        const out = await engine.hmaAction(action, { gatewayId: body.gatewayId || '' });
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      const pxMatch = pathname.match(/^\/api\/muse\/proxies\/([^/]+)$/);
      if (pxMatch && req.method === 'DELETE') {
        const ok = store.deleteProxy(decodeURIComponent(pxMatch[1]));
        sendJson(res, ok ? 200 : 404, { ok });
        return true;
      }
      const pxTestMatch = pathname.match(/^\/api\/muse\/proxies\/([^/]+)\/test$/);
      if (pxTestMatch && req.method === 'POST') {
        sendJson(res, 200, await engine.testProxy(decodeURIComponent(pxTestMatch[1])));
        return true;
      }

      // ---- Pick / Open Output Folder ----
      if (req.method === 'POST' && pathname === '/api/muse/pick-folder') {
        const body = await readJsonBody(req);
        let electron = null;
        try { electron = require('electron'); } catch {}
        if (!electron || !electron.dialog) {
          sendJson(res, 500, { ok: false, error: 'Chức năng chọn thư mục cần chạy trong REV Browser (Electron).' });
          return true;
        }
        const cur = store.getSettings().output_dir || store.defaultOutputDir;
        const win = electron.BrowserWindow.getFocusedWindow() || electron.BrowserWindow.getAllWindows()[0] || null;
        const picked = await electron.dialog.showOpenDialog(win, {
          title: 'Chọn thư mục lưu tất cả dự án Muse Studio',
          defaultPath: fs.existsSync(cur) ? cur : undefined,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (picked.canceled || !picked.filePaths?.length) {
          sendJson(res, 200, { ok: true, canceled: true });
          return true;
        }
        const chosen = picked.filePaths[0];
        fs.mkdirSync(chosen, { recursive: true });
        if (body.save !== false) {
          store.updateSettings({ output_dir: chosen });
        }
        sendJson(res, 200, { ok: true, canceled: false, path: chosen, settings: store.getSettings() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/muse/open-folder') {
        const body = await readJsonBody(req);
        let electron = null;
        try { electron = require('electron'); } catch {}
        const target = body.path || store.getSettings().output_dir || store.defaultOutputDir;
        fs.mkdirSync(target, { recursive: true });
        if (electron && electron.shell) {
          await electron.shell.openPath(target);
        }
        sendJson(res, 200, { ok: true, path: target });
        return true;
      }

      // ---- Settings ----
      if (req.method === 'GET' && pathname === '/api/muse/settings') {
        sendJson(res, 200, { ok: true, settings: store.getSettings(), defaultTemplates: DEFAULT_TEMPLATES });
        return true;
      }
      if ((req.method === 'POST' || req.method === 'PUT') && pathname === '/api/muse/settings') {
        const body = await readJsonBody(req);
        // If user attempts to enable HMA Fallback manually, verify HMA installation + valid License first!
        if (body.hma_fallback_enabled === true) {
          const st = await engine.hma.checkHealthAndLicense({ retries: 2 });
          store.setRuntimeHmaStatus(st);
          if (!st.usable) {
            store.updateSettings({ hma_fallback_enabled: false, hma_auto_disabled: true });
            engine._emitState();
            const errMsg = !st.installed
              ? 'Không thể bật HMA Fallback: Máy chưa cài đặt HMA VPN.'
              : `Không thể bật HMA Fallback: ${st.licenseReason || 'HMA chưa kích hoạt License hợp lệ'}.`;
            sendJson(res, 400, { ok: false, error: errMsg, settings: store.getSettings() });
            return true;
          }
          body.hma_onboarding_asked = true;
          body.hma_auto_disabled = false;
        } else if (body.hma_fallback_enabled === false) {
          body.hma_onboarding_asked = true;
          body.hma_auto_disabled = false;
        }
        const updated = store.updateSettings(body);
        if (body.browser_visibility) {
          engine.driver.applyVisibilityAll(body.browser_visibility);
        }
        if ('hma_fallback_enabled' in body && store.listProxies().length > 0) {
          store.autoAssignProxies();
        }
        if (body.hma_fallback_enabled === false && engine._countRunningByMode().hmaRunning === 0) {
          engine.hma.ensureDisconnected({ reason: 'Tắt HMA Fallback trong Cài đặt' })
            .then(() => { engine._netMode = 'idle'; engine._emitState(); })
            .catch(() => {});
        }
        engine._emitState();
        sendJson(res, 200, { ok: true, settings: updated });
        return true;
      }

      // ---- Logs ----
      if (req.method === 'POST' && pathname === '/api/muse/logs/clear') {
        engine.clearLogs();
        sendJson(res, 200, { ok: true });
        return true;
      }

      sendJson(res, 404, { ok: false, error: `Unknown Muse API route: ${pathname}` });
      return true;
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      return true;
    }
  };
}

module.exports = { createMuseRoutes };
