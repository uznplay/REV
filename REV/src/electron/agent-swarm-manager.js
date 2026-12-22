// Multi-Tab Gemini Sub-Agent Orchestrator for REV Browser.
// Each sub-agent owns a dedicated Gemini Web tab with its own role, conversation context,
// and independent tool-call budget. The Master Orchestrator (via MCP or OmniRoute) can
// spawn specialist workers (OmniRoute, REV Browser, Extension, QA), assign tasks in parallel,
// monitor live progress, approve pending tool prompts if requested, and verify results.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { workspace } = require('../platform/workspace');

const GEMINI_APP_URL = 'https://gemini.google.com/devmode';
const REV_AGENT_IDE_MENTION = '@Rev Agent Ide';
const REV_AGENT_IDE_RE = /@rev\s+agent\s+ide\b/i;
const MASTER_AGENT_PREFIX = 'Role: Master Agent\n[Master Agent]';
const MASTER_AGENT_RE = /(\[master\s*agent\]|role:\s*master\s*agent|\[agent\s*tổng\]|role:\s*agent\s*tổng)/i;
const MASTER_MENTION_TEXT = '@Rev Agent Ide';
const MASTER_MENTION_RE = /@\s*rev\s+agent\s+ide\b/i;

const AUTO_PREFIX_RE_SOURCE =
  '^(?:role:\\s*(?:master\\s*agent|agent\\s*tổng)\\s*)?(?:\\[(?:master\\s*agent|agent\\s*tổng)\\]\\s*)?(?:yêu\\s*cầu\\s*sử\\s*dụng\\s*subagent\\s*để\\s*làm\\s*việc[^\\n@]*|chế\\s*độ\\s*tự\\s*làm[^\\n@]*|\\[\\s*(?:giao\\s*việc\\s*cho\\s*subagent|tự\\s*làm)\\s*\\])?\\s*(?:(?:@\\s*)?rev\\s+agent\\s+ide\\b\\s*)?$';

function ensureMasterAgentPrefix(text) {
  const raw = String(text ?? '').trim();
  const withRole = !raw
    ? MASTER_AGENT_PREFIX
    : MASTER_AGENT_RE.test(raw)
      ? raw
      : `${MASTER_AGENT_PREFIX}\n\n${raw}`;
  if (MASTER_MENTION_RE.test(withRole)) return withRole;
  return `${withRole}\n${MASTER_MENTION_TEXT}`;
}

function ensureRevAgentIdeMention(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return REV_AGENT_IDE_MENTION;
  if (REV_AGENT_IDE_RE.test(raw)) return raw;
  return `${REV_AGENT_IDE_MENTION}\n\n${raw}`;
}

function buildSubAgentPrompt(agent, task) {
  const cleanTask = String(task ?? '').trim();
  const roleHeader = `Role: SubAgent (${agent.name} / ${agent.role})`;
  const body =
    agent.turns === 0 && agent.systemPrompt
      ? `${roleHeader}\n${agent.systemPrompt}\n\n[ASSIGNED TASK]\n${cleanTask}\n\n[EXECUTION RULE]\nExecute completely using Rev Agent Ide MCP tools. Do NOT stop early to ask permission for next steps and do NOT do bare-minimum / partial work ("làm đủ hoặc ít hơn" / "chỉ làm đủ hoặc thiếu"). First analyze what a complete real-world app/system in this domain actually has and needs ("xem nó có gì, như nào mới là đạt yêu cầu"), then build and verify beyond the bare minimum ("làm đầy đủ và vượt mức tối thiểu cần thiết" — full end-to-end flows, edge cases, and real verification). When a tool asks permission, wait for auto-approval and finish your work before reporting thorough evidence via [SWARM EVENT - SUB-AGENT REPORT] chat report. End your final reply with a concise status summary: DONE or BLOCKED + exact files/commands verified.`
      : `${roleHeader}\n\n${cleanTask}\n\n[DEPTH REMINDER]\nDo NOT settle for bare-minimum or partial scope: verify real-world domain completeness, edge cases, and concrete evidence before reporting via [SWARM EVENT - SUB-AGENT REPORT].`;
  return ensureRevAgentIdeMention(body);
}

function buildPeerPrompt(agent, task, scope) {
  const cleanTask = String(task ?? '').trim();
  const cleanScope = String(scope ?? '').trim();
  const lines = [
    `[PEER COLLABORATION - ${agent.name}]`,
    'You are collaborating as a peer AI alongside Antigravity IDE (which is working in parallel on a separate slice of the task).',
  ];
  if (cleanScope) {
    lines.push(`Owned scope (touch ONLY these files/targets): ${cleanScope}`);
  }
  lines.push(
    '',
    '[TASK]',
    cleanTask,
    '',
    '[INSTRUCTIONS]',
    '- Use Rev Agent Ide MCP tools directly to inspect, analyze, edit, or verify within your scope.',
    '- Keep your final response concise, structured, and evidence-backed (files changed, key findings, or command outputs) so Antigravity can integrate it immediately.'
  );
  return ensureRevAgentIdeMention(lines.join('\n'));
}

const REV_SRC_DIR = path.join(workspace.appDir, 'src');
const ROLE_PRESETS = {
  omniroute: `You are the OmniRoute Specialist Sub-Agent. Focus on ${workspace.componentDir(
    'omniroute'
  )} (open-sse executors, provider validation, Next.js API routes, combos, streaming). Use Rev Agent Ide MCP tools to inspect, edit, and verify.`,
  'rev-browser': `You are the REV Browser Specialist Sub-Agent. Focus on ${path.join(
    REV_SRC_DIR,
    'electron'
  )} (Electron main, TabManager, RpcServer, ExtensionManager, UserscriptManager, UI). Use Rev Agent Ide MCP tools to inspect, edit, and verify.`,
  extension: `You are the Chrome Extension & Bridge Specialist Sub-Agent. Focus on ${path.join(
    workspace.appDir,
    'extensions',
    'gemini-web-bridge'
  )} and ${path.join(REV_SRC_DIR, 'gemini-extension-bridge.js')} (MV3 service worker, content scripts, DOM selectors, OpenAI bridge).`,
  qa: 'You are the QA & Verification Sub-Agent. Independently verify code changes, run tests/commands, inspect live pages in REV Browser, and report pass/fail with concrete evidence.',
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function safeLog(level, ...args) {
  const method = level === 'warn' || level === 'error' ? level : 'log';
  const stream = method === 'error' ? process.stderr : process.stdout;
  if (!stream || stream.writableEnded || stream.destroyed) return;
  try {
    console[method](...args);
  } catch (err) {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'EIO')) {
      return;
    }
  }
}

class AgentSwarmManager {
  constructor(tabManager, { omniRouteManager } = {}) {
    this.tabManager = tabManager;
    this.omniRouteManager = omniRouteManager || null;
    this.agents = new Map(); // name -> agent state
    this.goals = new Map(); // goalId -> durable goal state
    const rawUserDataDir = this.tabManager?.userDataDir || process.env.REV_USER_DATA_DIR || '';
    const goalsBaseDir = rawUserDataDir
      ? path.resolve(rawUserDataDir)
      : path.join(process.cwd(), 'user-data');
    this.goalStatePath = path.join(goalsBaseDir, 'swarm-goals.json');
    this._loadGoalsFromDisk();
    this.loopConfig = {
      enabled: true,
      autoApprove: true,
      maxAgents: 1, // default cap to 1 sub-agent so user limits are respected unless explicitly raised
      masterTabId: null, // auto-detected if null (any open Gemini tab not belonging to a sub-agent)
      pollIntervalMs: 3000,
    };
    this.pendingMasterEvents = []; // queue consumed by Chrome Extension (/_bridge/master-events)
    this.pendingRevWakePrompts = []; // queue retried on REV Browser master tab once it becomes idle
    this._watcherTimer = null;
    this._ticking = false;
    this._lastWakeAt = 0;
    this._bindTabReloadRolePersistence();
    this._startWatcher();
  }

  _bindTabReloadRolePersistence() {
    if (!this.tabManager || !this.tabManager.onTabLoadedListeners) return;
    this.tabManager.onTabLoadedListeners.add((tabId, url) => {
      if (!String(url || '').startsWith('https://gemini.google.com/')) return;
      // Re-apply role flags & badge automatically whenever a Master or Sub-Agent tab reloads or navigates
      setTimeout(() => {
        if (this.loopConfig.masterTabId && this.loopConfig.masterTabId === tabId) {
          this._markTabAsMaster(tabId).catch(() => {});
          return;
        }
        for (const agent of this.agents.values()) {
          if (agent && agent.tabId === tabId) {
            this._markTabAsSubAgent(tabId, agent.role || 'subagent').catch(() => {});
            return;
          }
        }
      }, 350);
    });
  }

  _startWatcher() {
    if (this._watcherTimer) return;
    this._watcherTimer = setInterval(() => {
      this._watcherTick().catch(() => { });
    }, this.loopConfig.pollIntervalMs);
  }

  setLoopConfig({ enabled, autoApprove, masterTabId, maxAgents } = {}) {
    if (typeof enabled === 'boolean') this.loopConfig.enabled = enabled;
    if (typeof autoApprove === 'boolean') this.loopConfig.autoApprove = autoApprove;
    if (masterTabId !== undefined) this.loopConfig.masterTabId = masterTabId || null;
    if (maxAgents !== undefined && maxAgents !== null && !Number.isNaN(Number(maxAgents))) {
      this.loopConfig.maxAgents = Math.max(1, Math.min(20, Math.floor(Number(maxAgents))));
    }
    return this.getLoopConfig();
  }

  getLoopConfig() {
    return {
      ...this.loopConfig,
      queuedMasterEvents: this.pendingMasterEvents.length,
      activeAgents: this.agents.size,
    };
  }

  popMasterEvent() {
    const evt = this.pendingMasterEvents.shift() || null;
    if (evt && evt.prompt && this.pendingRevWakePrompts.length > 0) {
      this.pendingRevWakePrompts = this.pendingRevWakePrompts.filter(
        (item) => (typeof item === 'string' ? item : item?.prompt) !== evt.prompt
      );
    }
    return evt;
  }

  _loadGoalsFromDisk() {
    try {
      if (!this.goalStatePath || !fs.existsSync(this.goalStatePath)) return;
      const raw = fs.readFileSync(this.goalStatePath, 'utf8');
      const parsed = JSON.parse(raw || '{}');
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.goals) ? parsed.goals : [];
      for (const item of items) {
        if (item && item.id) {
          this.goals.set(String(item.id), item);
        }
      }
    } catch (err) {
      safeLog('warn', '[REV Swarm Goal] failed to load goals from disk:', err?.message || String(err));
    }
  }

  _saveGoalsToDisk() {
    try {
      if (!this.goalStatePath) return;
      fs.mkdirSync(path.dirname(this.goalStatePath), { recursive: true });
      const payload = {
        updatedAt: new Date().toISOString(),
        goals: [...this.goals.values()],
      };
      fs.writeFileSync(this.goalStatePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    } catch (err) {
      safeLog('warn', '[REV Swarm Goal] failed to save goals to disk:', err?.message || String(err));
    }
  }

  _getGoalOrThrow(goalId) {
    const id = String(goalId || '').trim();
    const goal = id ? this.goals.get(id) : null;
    if (!goal) {
      throw new Error(`Goal "${goalId}" not found.`);
    }
    return goal;
  }

  _assertCasRevision(goal, expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null || Number.isNaN(Number(expectedRevision))) {
      throw new Error(`CAS expectedRevision is required for goal "${goal.id}" (current revision: ${goal.revision}).`);
    }
    const expected = Number(expectedRevision);
    if (goal.revision !== expected) {
      throw new Error(
        `CAS revision conflict on goal "${goal.id}": expected revision ${expected}, but current revision is ${goal.revision}.`
      );
    }
  }

  _serializeGoal(goal) {
    return {
      ...goal,
      remainingRounds: Math.max(0, (Number(goal.maxRounds) || 3) - (Number(goal.roundsStarted) || 0)),
    };
  }

  _recordGoalEvidence(goal, entry = {}) {
    if (!goal) return;
    if (!Array.isArray(goal.evidence)) goal.evidence = [];
    const record = {
      id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      revision: goal.revision,
      round: goal.roundsStarted || 0,
      agent: entry.agent || goal.assignedAgent || null,
      status: entry.status || 'reported',
      turns: entry.turns ?? null,
      summary: String(entry.summary || '').trim().slice(0, 2000),
      response: String(entry.response || '').slice(0, 8000),
    };
    const prev = goal.evidence[goal.evidence.length - 1];
    if (
      prev &&
      prev.agent === record.agent &&
      prev.status === record.status &&
      prev.turns === record.turns &&
      prev.summary === record.summary
    ) {
      return;
    }
    goal.evidence.push(record);
    if (goal.evidence.length > 50) {
      goal.evidence = goal.evidence.slice(-50);
    }
    goal.updatedAt = new Date().toISOString();
    this._saveGoalsToDisk();
  }

  _attachEvidenceToActiveGoals(agentInfo, fullResponse = '') {
    if (!agentInfo) return;
    const summary = String(fullResponse || agentInfo.responsePreview || agentInfo.lastError || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1200);
    if (!summary) return;

    const activePhases = new Set(['planned', 'in_progress', 'needs_revision', 'grading']);
    for (const goal of this.goals.values()) {
      if (!activePhases.has(goal.phase)) continue;
      if (goal.assignedAgent && agentInfo.name && goal.assignedAgent !== agentInfo.name) continue;
      this._recordGoalEvidence(goal, {
        agent: agentInfo.name,
        status: agentInfo.status,
        turns: agentInfo.turns,
        summary,
        response: fullResponse || agentInfo.responsePreview || '',
      });
    }
  }

  _getActiveGoalSummaries() {
    const activePhases = new Set(['planned', 'in_progress', 'needs_revision', 'grading']);
    return [...this.goals.values()]
      .filter((g) => activePhases.has(g.phase))
      .map((g) => ({
        id: g.id,
        revision: g.revision,
        phase: g.phase,
        roundsStarted: g.roundsStarted,
        maxRounds: g.maxRounds,
        assignedAgent: g.assignedAgent,
        objective: g.objective,
        acceptanceCriteria: g.acceptanceCriteria,
      }));
  }

  createGoal({ objective, acceptanceCriteria = [], maxRounds = 3, assignedAgent = null } = {}) {
    const cleanObjective = String(objective || '').trim();
    if (!cleanObjective) {
      throw new Error('Goal objective is required.');
    }
    const criteria = Array.isArray(acceptanceCriteria)
      ? acceptanceCriteria.map((c) => String(c || '').trim()).filter(Boolean)
      : [];
    const capRounds = Math.max(1, Math.min(20, Math.floor(Number(maxRounds) || 3)));
    const normalizedAgent = assignedAgent ? this._normalizeName(assignedAgent) : null;
    const now = new Date().toISOString();
    const id = `goal-${crypto.randomUUID().slice(0, 8)}`;

    const goal = {
      id,
      revision: 1,
      objective: cleanObjective,
      acceptanceCriteria: criteria,
      phase: 'planned',
      roundsStarted: 0,
      maxRounds: capRounds,
      blockedReason: null,
      assignedAgent: normalizedAgent,
      evidence: [],
      grade: null,
      createdAt: now,
      updatedAt: now,
    };
    this.goals.set(id, goal);
    this._saveGoalsToDisk();
    return { ok: true, goal: this._serializeGoal(goal) };
  }

  getGoal({ goalId } = {}) {
    const goal = this._getGoalOrThrow(goalId);
    return { ok: true, goal: this._serializeGoal(goal) };
  }

  listGoals() {
    const goals = [...this.goals.values()].map((g) => this._serializeGoal(g));
    return { count: goals.length, goals };
  }

  reviseGoal({ goalId, expectedRevision, objective, acceptanceCriteria, maxRounds } = {}) {
    const goal = this._getGoalOrThrow(goalId);
    this._assertCasRevision(goal, expectedRevision);

    if (objective !== undefined) {
      const nextObj = String(objective || '').trim();
      if (!nextObj) throw new Error('Goal objective cannot be empty.');
      goal.objective = nextObj;
    }
    if (Array.isArray(acceptanceCriteria)) {
      goal.acceptanceCriteria = acceptanceCriteria.map((c) => String(c || '').trim()).filter(Boolean);
    }
    if (maxRounds !== undefined && maxRounds !== null && !Number.isNaN(Number(maxRounds))) {
      goal.maxRounds = Math.max(1, Math.min(20, Math.floor(Number(maxRounds))));
    }
    if (goal.phase === 'failed' || goal.phase === 'blocked') {
      goal.blockedReason = null;
      goal.phase = 'needs_revision';
    }
    goal.revision += 1;
    goal.updatedAt = new Date().toISOString();
    this._saveGoalsToDisk();
    return { ok: true, goal: this._serializeGoal(goal) };
  }

  async runGoalRound({ goalId, expectedRevision, name, task, newChat = false, model } = {}) {
    const goal = this._getGoalOrThrow(goalId);
    this._assertCasRevision(goal, expectedRevision);

    const cleanTask = String(task || '').trim();
    if (!cleanTask) {
      throw new Error('Round task cannot be empty.');
    }
    if (goal.phase === 'passed') {
      throw new Error(`Goal "${goal.id}" is already passed.`);
    }
    if ((goal.roundsStarted || 0) >= (goal.maxRounds || 3)) {
      goal.phase = 'blocked';
      goal.blockedReason = goal.blockedReason || `Max rounds (${goal.maxRounds}) reached.`;
      goal.revision += 1;
      goal.updatedAt = new Date().toISOString();
      this._saveGoalsToDisk();
      this.setLoopConfig({ enabled: false });
      return {
        ok: false,
        blocked: true,
        reason: goal.blockedReason,
        goal: this._serializeGoal(goal),
      };
    }

    const agentName = this._normalizeName(name || goal.assignedAgent || 'sub-1');
    if (!this.agents.has(agentName)) {
      await this.spawn({ name: agentName, role: 'qa', model });
    }

    const nextRound = (goal.roundsStarted || 0) + 1;
    const criteriaBlock =
      goal.acceptanceCriteria && goal.acceptanceCriteria.length > 0
        ? goal.acceptanceCriteria.map((c, idx) => `${idx + 1}. ${c}`).join('\n')
        : '1. Complete the objective with concrete verified evidence.';

    const roundPrompt = [
      `[GOAL ROUND ${nextRound}/${goal.maxRounds}] Goal ID: ${goal.id} (rev ${goal.revision + 1})`,
      `Objective: ${goal.objective}`,
      `Acceptance Criteria:\n${criteriaBlock}`,
      `Round Task:\n${cleanTask}`,
      'Submit concrete evidence (exact files changed, commands/tests executed, and pass/fail results) in your final summary.',
    ].join('\n\n');

    const assignResult = await this.assign({
      name: agentName,
      task: roundPrompt,
      newChat: Boolean(newChat),
      model,
    });

    goal.roundsStarted = nextRound;
    goal.assignedAgent = agentName;
    goal.phase = 'in_progress';
    goal.blockedReason = null;
    goal.revision += 1;
    goal.updatedAt = new Date().toISOString();
    this._saveGoalsToDisk();

    return {
      ok: true,
      round: nextRound,
      assign: assignResult,
      goal: this._serializeGoal(goal),
    };
  }

  async gradeGoal({
    goalId,
    expectedRevision,
    verdict,
    score = null,
    missingCriteria = [],
    feedback = '',
    blockedReason = null,
    autoContinueTask = '',
    newChat = false,
    model,
  } = {}) {
    const goal = this._getGoalOrThrow(goalId);
    this._assertCasRevision(goal, expectedRevision);

    const normVerdict = String(verdict || '').trim().toUpperCase();
    if (!['PASS', 'REVISE', 'FAIL', 'BLOCKED'].includes(normVerdict)) {
      throw new Error(`Invalid goal verdict "${verdict}". Expected PASS, REVISE, FAIL, or BLOCKED.`);
    }

    const cleanMissing = Array.isArray(missingCriteria)
      ? missingCriteria.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    const cleanFeedback = String(feedback || '').trim();
    const now = new Date().toISOString();

    goal.grade = {
      verdict: normVerdict,
      score: score === null || score === undefined ? null : Number(score),
      missingCriteria: cleanMissing,
      feedback: cleanFeedback,
      gradedAt: now,
    };

    let continuation = null;

    if (normVerdict === 'PASS') {
      goal.phase = 'passed';
      goal.blockedReason = null;
      goal.revision += 1;
      goal.updatedAt = now;
      this._saveGoalsToDisk();
      this.setLoopConfig({ enabled: false });
    } else if (normVerdict === 'FAIL' || normVerdict === 'BLOCKED') {
      goal.phase = normVerdict === 'BLOCKED' ? 'blocked' : 'failed';
      goal.blockedReason = String(blockedReason || cleanFeedback || `Goal marked ${normVerdict}.`).trim();
      goal.revision += 1;
      goal.updatedAt = now;
      this._saveGoalsToDisk();
      this.setLoopConfig({ enabled: false });
    } else {
      // REVISE
      const roundsReached = (goal.roundsStarted || 0) >= (goal.maxRounds || 3);
      if (roundsReached) {
        goal.phase = 'blocked';
        goal.blockedReason =
          String(blockedReason || '').trim() ||
          `Max rounds (${goal.maxRounds}) reached while verdict was REVISE.`;
        goal.revision += 1;
        goal.updatedAt = now;
        this._saveGoalsToDisk();
        this.setLoopConfig({ enabled: false });
      } else {
        goal.phase = 'needs_revision';
        goal.blockedReason = null;
        goal.revision += 1;
        goal.updatedAt = now;
        this._saveGoalsToDisk();

        const nextTask = String(autoContinueTask || '').trim();
        if (nextTask) {
          const targetAgent = goal.assignedAgent || 'sub-1';
          const criteriaFocus =
            cleanMissing.length > 0
              ? `Address missing criteria:\n${cleanMissing.map((m, i) => `${i + 1}. ${m}`).join('\n')}`
              : '';
          const combinedTask = [
            nextTask,
            criteriaFocus,
            cleanFeedback ? `Master Grading Feedback: ${cleanFeedback}` : '',
          ]
            .filter(Boolean)
            .join('\n\n');

          try {
            continuation = await this.runGoalRound({
              goalId: goal.id,
              expectedRevision: goal.revision,
              name: targetAgent,
              task: combinedTask,
              newChat: Boolean(newChat),
              model,
            });
          } catch (err) {
            continuation = {
              ok: false,
              deferred: true,
              error: err?.message || String(err),
              nextExpectedRevision: goal.revision,
              hint: `Goal graded and revision is now ${goal.revision}. Wait for sub-agent to become idle, then call goal_round with expected_revision: ${goal.revision}.`,
            };
          }
        }
      }
    }

    return {
      ok: true,
      verdict: normVerdict,
      continuation,
      goal: this._serializeGoal(this.goals.get(goal.id)),
    };
  }

  async _isTabBusyOrTyping(tabId) {
    try {
      return await this.tabManager.evaluate(
        `
        const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i]');
        const sendBtn = document.querySelector('button[aria-label*="Send" i], button[aria-label*="Gửi" i], button.send-button, button[data-test-id="send-button"]');
        const ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]');
        const draftText = ed ? (ed.innerText || ed.textContent || '').trim() : '';
        const isOnlyAutoPrefix =
          draftText.length > 0 &&
          new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(draftText);
        const hasDraft = draftText.length > 0 && !isOnlyAutoPrefix;
        const busyDom = Boolean(
          document.querySelector('model-response .markdown[aria-busy="true"]') ||
          document.querySelector('model-response [aria-busy="true"]') ||
          document.querySelector('model-response mat-progress-bar, model-response .loading-indicator, model-response .thinking-indicator, .response-streaming') ||
          (stopBtn && stopBtn.offsetParent !== null) ||
          (sendBtn && sendBtn.offsetParent === null && stopBtn)
        );
        return busyDom || hasDraft;
      `,
        tabId
      );
    } catch {
      return true;
    }
  }

  async _sendWakeToMasterTab(tabId, promptText) {
    try {
      if (Date.now() - this._lastWakeAt < 2000) {
        safeLog('log', '[REV Swarm Wake] skipped: cooldown active', { tabId });
        return false;
      }
      const busy = await this._isTabBusyOrTyping(tabId);
      if (busy) {
        safeLog('log', '[REV Swarm Wake] skipped: master tab busy or has draft', { tabId });
        return false;
      }

      const normalizedPrompt = ensureMasterAgentPrefix(promptText);
      const ok = await this.tabManager.evaluate(
        `
        const ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]');
        if (!ed) return false;
        const existingText = (ed.textContent || '').trim();
        const isOnlyAutoPrefix =
          existingText.length > 0 &&
          new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(existingText);
        if (existingText.length > 0 && !isOnlyAutoPrefix) return false;
        ed.focus();
        const lines = ${JSON.stringify(normalizedPrompt)}.split(/\\r?\\n/);
        ed.replaceChildren(...lines.map((l) => {
          const p = document.createElement('p');
          if (l) p.textContent = l;
          else p.appendChild(document.createElement('br'));
          return p;
        }));
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
        return true;
      `,
        tabId
      );
      if (!ok) {
        safeLog('warn', '[REV Swarm Wake] failed to populate master composer', { tabId });
        return false;
      }
      await delay(300);
      const clicked = await this.tabManager.evaluate(
        `
        const findSafeSendBtn = () => {
          const candidates = document.querySelectorAll('button.send-button, button[data-test-id="send-button"], .input-area-container button[aria-label*="Send" i], .input-area-container button[aria-label*="Gửi" i], input-container button[aria-label*="Send" i], input-container button[aria-label*="Gửi" i]');
          for (const b of candidates) {
            const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
            if (lbl.includes('feedback') || lbl.includes('phản hồi')) continue;
            if (!b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.offsetParent !== null) return b;
          }
          return null;
        };
        const btn = findSafeSendBtn();
        if (btn) { btn.click(); return true; }
        const ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]');
        if (ed) {
          ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
          return true;
        }
        return false;
      `,
        tabId
      );
      if (!clicked) {
        safeLog('warn', '[REV Swarm Wake] failed to click Send or press Enter on master tab', { tabId });
        return false;
      }
      this._lastWakeAt = Date.now();
      safeLog('log', '[REV Swarm Wake] sent wake prompt to master tab', { tabId });
      return true;
    } catch (err) {
      safeLog('error', '[REV Swarm Wake] error', { tabId, error: err?.message || String(err) });
      return false;
    }
  }

  async _markTabAsSubAgent(tabId, agentRole = 'subagent') {
    if (!tabId) return;
    try {
      const normalizedRole = String(agentRole || 'subagent').trim() || 'subagent';
      await this.tabManager.evaluate(
        `
        window.__REV_SUB_AGENT_TAB__ = true;
        window.__REV_MASTER_TAB__ = false;
        window.__REV_AGENT_ROLE__ = ${JSON.stringify(normalizedRole)};
        document.documentElement?.setAttribute('data-rev-subagent-tab', '1');
        document.documentElement?.setAttribute('data-rev-subagent-role', ${JSON.stringify(normalizedRole)});
        document.documentElement?.removeAttribute('data-rev-master-tab');
        window.dispatchEvent(new CustomEvent('rev:role-updated', { detail: { role: 'subagent', agentRole: ${JSON.stringify(normalizedRole)} } }));
        document.querySelectorAll('[data-rev-master-badge="1"]').forEach((el) => el.remove());
        const composer =
          document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
          document.querySelector('.ql-editor[contenteditable="true"]') ||
          document.querySelector('div[role="textbox"][contenteditable="true"]') ||
          document.querySelector('[contenteditable="true"]');
        if (composer) {
          const cur = composer.innerText || composer.textContent || '';
          const cleaned = cur.replace(/^\\s*(\\[(?:master\\s*agent|agent\\s*tổng)\\]\\s*|role:\\s*(?:master\\s*agent|agent\\s*tổng)\\s*)/i, '');
          if (cleaned !== cur) {
            composer.focus();
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
            const ok = document.execCommand('insertText', false, cleaned);
            if (!ok) {
              composer.textContent = cleaned;
              composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: cleaned, inputType: 'insertText' }));
            }
          }
          const host = composer.closest('rich-textarea, .input-area, [class*="input-box"], [class*="chat-input"], [class*="composer"]') || composer.parentElement;
          if (host && host.parentElement) {
            let subBadge = host.parentElement.querySelector('[data-rev-subagent-badge="1"]');
            if (!subBadge) {
              subBadge = document.createElement('div');
              subBadge.setAttribute('data-rev-subagent-badge', '1');
              subBadge.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;padding:2px 8px;margin:0 0 6px 4px;border-radius:999px;background:rgba(16,185,129,0.16);color:#059669;border:1px solid rgba(16,185,129,0.38);pointer-events:none;z-index:20;';
              host.parentElement.insertBefore(subBadge, host);
            }
            subBadge.textContent = 'Role: Sub-Agent (' + ${JSON.stringify(normalizedRole)} + ')';
            if (subBadge.nextElementSibling !== host) {
              host.parentElement.insertBefore(subBadge, host);
            }
          }
        }
        return true;
      `,
        tabId
      );
    } catch {
      /* ignore transient navigation/evaluate errors */
    }
  }

  async _markTabAsMaster(tabId, { hasSubAgent = null } = {}) {
    if (!tabId) return;
    try {
      const resolvedHasSub =
        typeof hasSubAgent === 'boolean'
          ? hasSubAgent
          : [...this.agents.values()].some((a) => a.tabId && a.status !== 'closed');
      const modeInstruction = resolvedHasSub
        ? 'Yêu cầu sử dụng subagent để làm việc: khi có subagent thì bắt buộc giao việc cho subagent qua agent_assign, tuyệt đối không tự làm việc trực tiếp.'
        : 'Chế độ tự làm (chưa có subagent).';
      await this.tabManager.evaluate(
        `
        window.__REV_SUB_AGENT_TAB__ = false;
        window.__REV_MASTER_TAB__ = true;
        window.__REV_AGENT_ROLE__ = 'master';
        window.__REV_HAS_SUBAGENT__ = ${resolvedHasSub ? 'true' : 'false'};
        document.documentElement?.setAttribute('data-rev-master-tab', '1');
        document.documentElement?.removeAttribute('data-rev-subagent-tab');
        if (${resolvedHasSub ? 'true' : 'false'}) {
          document.documentElement?.setAttribute('data-rev-has-subagent', '1');
        } else {
          document.documentElement?.removeAttribute('data-rev-has-subagent');
        }
        window.dispatchEvent(new CustomEvent('rev:role-updated', { detail: { role: 'master', hasSubAgent: ${resolvedHasSub ? 'true' : 'false'} } }));
        const composer =
          document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
          document.querySelector('.ql-editor[contenteditable="true"]') ||
          document.querySelector('div[role="textbox"][contenteditable="true"]') ||
          document.querySelector('[contenteditable="true"]');
        if (composer) {
          const host = composer.closest('rich-textarea, .input-area, [class*="input-box"], [class*="chat-input"], [class*="composer"]') || composer.parentElement;
          if (host && host.parentElement && !host.parentElement.querySelector('[data-rev-master-badge="1"]')) {
            const badge = document.createElement('div');
            badge.setAttribute('data-rev-master-badge', '1');
            badge.textContent = 'Role: Master Agent [Master Agent]';
            badge.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;padding:2px 8px;margin:0 0 6px 4px;border-radius:999px;background:rgba(26,115,232,0.16);color:#1a73e8;border:1px solid rgba(26,115,232,0.35);pointer-events:none;z-index:20;';
            host.parentElement.insertBefore(badge, host);
          }
          const rawNow = composer.innerText || composer.textContent || '';
          const withoutTags = rawNow
            .replace(/(\\[giao\\s*việc\\s*cho\\s*subagent\\s*\\]?|\\[tự\\s*làm\\s*\\]?|yêu\\s*cầu\\s*sử\\s*dụng\\s*subagent\\s*để\\s*làm\\s*việc[^\\n@]*|chế\\s*độ\\s*tự\\s*làm[^\\n@]*)/gi, '')
            .replace(/^\s*(\\[(?:master\\s*agent|agent\\s*tổng)\\]\s*|role:\\s*(?:master\\s*agent|agent\\s*tổng)\\s*)/i, '')
            .replace(/(?:@\s*)?rev\s+agent\s+ide\b\s*/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim();
          const targetPrefix = '[Master Agent] ' + ${JSON.stringify(modeInstruction)} + ' @Rev Agent Ide ';
          const desiredText = withoutTags ? (targetPrefix + withoutTags) : targetPrefix;
          if (rawNow !== desiredText && (!rawNow.trim() || /^(\\[(?:master\\s*agent|agent\\s*tổng)\\]|role:|\\[giao\\s*việc|\\[tự\\s*làm|yêu\\s*cầu\\s*sử\\s*dụng\\s*subagent|chế\\s*độ\\s*tự\\s*làm)/i.test(rawNow.trim()))) {
            composer.focus();
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
            const ok = document.execCommand('insertText', false, desiredText);
            if (!ok) {
              composer.textContent = desiredText;
              composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: desiredText, inputType: 'insertText' }));
            }
          }
        }
        return true;
      `,
        tabId
      );
    } catch {
      /* ignore */
    }
  }

  async setMasterTab(tabId, { tabUrl = '' } = {}) {
    const tabs = this.tabManager.listTabs();
    const target =
      (tabId ? tabs.find((t) => t.id === tabId) : null) ||
      (tabUrl ? tabs.find((t) => String(t.url || '') === String(tabUrl) && t.active) || tabs.find((t) => String(t.url || '') === String(tabUrl)) : null) ||
      tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com') && t.active) ||
      tabs.find((t) => t.active) ||
      tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com')) ||
      tabs[0];
    if (!target) {
      throw new Error('Không tìm thấy tab hợp lệ để đặt làm tab Master.');
    }
    for (const [agentName, agent] of [...this.agents.entries()]) {
      if (agent.tabId === target.id) {
        this.agents.delete(agentName);
      }
    }
    this.loopConfig.masterTabId = target.id;
    await this._markTabAsMaster(target.id);
    await this._syncTabRoleFlags();
    return {
      ok: true,
      action: 'set-master',
      masterTabId: target.id,
      tab: { id: target.id, url: target.url, title: target.title },
      loop: this.getLoopConfig(),
    };
  }

  async registerSubAgentTab({ name, role = 'qa', adoptTabId = null, activate = false, tabUrl = '' } = {}) {
    const tabs = this.tabManager.listTabs();
    const matchedByUrl =
      tabUrl
        ? tabs.find((t) => String(t.url || '') === String(tabUrl) && t.active)?.id ||
          tabs.find((t) => String(t.url || '') === String(tabUrl))?.id ||
          null
        : null;
    const targetTabId =
      adoptTabId ||
      matchedByUrl ||
      tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com') && t.active)?.id ||
      tabs.find((t) => t.active)?.id ||
      tabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com'))?.id ||
      tabs[0]?.id ||
      null;
    if (!targetTabId) {
      throw new Error('Không tìm thấy tab để đăng ký làm Sub-Agent.');
    }
    if (this.loopConfig.masterTabId === targetTabId) {
      this.loopConfig.masterTabId = null;
    }
    const cleanRole = String(role || 'qa').trim() || 'qa';
    const cleanName = String(name || `sub-${cleanRole}`).trim() || 'sub-1';
    const nextMaxAgents = Math.max(Number(this.loopConfig.maxAgents) || 1, this.agents.size + 1);
    const spawned = await this.spawn({
      name: cleanName,
      role: cleanRole,
      adoptTabId: targetTabId,
      activate: Boolean(activate),
      reuseRole: false,
      maxAgents: nextMaxAgents,
    });
    const resolvedTabId = spawned?.agent?.tabId || targetTabId;
    await this._markTabAsSubAgent(resolvedTabId, spawned?.agent?.role || cleanRole);
    await this._syncTabRoleFlags();
    return {
      ok: true,
      action: 'register-subagent',
      tabId: resolvedTabId,
      agent: spawned?.agent || null,
      loop: this.getLoopConfig(),
    };
  }

  async applyTabRole({ action, tabId = null, name = 'sub-1', role = 'qa', activate = false, tabUrl = '' } = {}) {
    const normalizedAction = String(action || '').trim().toLowerCase();
    if (normalizedAction === 'set-master') {
      return await this.setMasterTab(tabId, { tabUrl });
    }
    if (normalizedAction === 'register-subagent') {
      return await this.registerSubAgentTab({ name, role, adoptTabId: tabId, activate, tabUrl });
    }
    throw new Error(`Unsupported tab-role action: "${action}". Use "set-master" or "register-subagent".`);
  }

  async _syncTabRoleFlags() {
    const allTabs = this.tabManager.listTabs();
    const liveTabIds = new Set(allTabs.map((t) => t.id));
    for (const [k, a] of [...this.agents.entries()]) {
      if (!a || !a.tabId || !liveTabIds.has(a.tabId) || a.status === 'closed') {
        this.agents.delete(k);
      }
    }
    const tabs = allTabs.filter((t) => String(t.url || '').startsWith('https://gemini.google.com/'));
    const subTabRoleMap = new Map();
    for (const a of this.agents.values()) {
      if (a.tabId && liveTabIds.has(a.tabId) && a.status !== 'closed') {
        subTabRoleMap.set(a.tabId, a.role || 'subagent');
      }
    }
    const hasActiveSubAgent = subTabRoleMap.size > 0;
    const masterId = this._resolveMasterTabId();
    for (const t of tabs) {
      try {
        await this.tabManager.evaluate(
          `
          window.__REV_HAS_SUBAGENT__ = ${hasActiveSubAgent ? 'true' : 'false'};
          if (${hasActiveSubAgent ? 'true' : 'false'}) {
            document.documentElement?.setAttribute('data-rev-has-subagent', '1');
          } else {
            document.documentElement?.removeAttribute('data-rev-has-subagent');
          }
          window.dispatchEvent(new CustomEvent('rev:role-updated', { detail: { hasSubAgent: ${hasActiveSubAgent ? 'true' : 'false'} } }));
          return true;
          `,
          t.id
        );
      } catch {
        /* ignore */
      }
      if (subTabRoleMap.has(t.id)) {
        await this._markTabAsSubAgent(t.id, subTabRoleMap.get(t.id));
      } else if (masterId && t.id === masterId) {
        await this._markTabAsMaster(t.id, { hasSubAgent: hasActiveSubAgent });
      }
    }
  }

  _resolveMasterTabId() {
    const tabs = this.tabManager.listTabs();
    const subTabIds = new Set(
      [...this.agents.values()]
        .filter((a) => a && a.tabId && a.status !== 'closed')
        .map((a) => a.tabId)
    );
    if (this.loopConfig.masterTabId) {
      const configuredTab = tabs.find((t) => t.id === this.loopConfig.masterTabId);
      if (configuredTab && !subTabIds.has(configuredTab.id)) {
        return configuredTab.id;
      }
    }
    const candidates = tabs.filter(
      (t) => String(t.url || '').startsWith('https://gemini.google.com/') && !subTabIds.has(t.id)
    );
    const active = candidates.find((t) => t.active);
    return (active || candidates[0])?.id || null;
  }

  isMasterTab(tabId) {
    if (!tabId) return false;
    const tabs = this.tabManager.listTabs();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return false;
    if (this.loopConfig.masterTabId) {
      return tab.id === this.loopConfig.masterTabId;
    }
    const subTabIds = new Set([...this.agents.values()].map((a) => a.tabId));
    return String(tab.url || '').startsWith('https://gemini.google.com/') && !subTabIds.has(tab.id);
  }

  async _clickAlwaysAllowInTab(tabId) {
    return await this.tabManager.evaluate(
      `
      const alwaysRe = /^(always allow|luôn cho phép)$/i;
      const onceRe = /^(allow once|cho phép một lần|allow|cho phép)$/i;
      // Strict safe scoping: ONLY inspect real confirmation banners/dialogs, NEVER arbitrary page buttons or links.
      const pool = document.querySelectorAll('section.gem-banner-container button, [role="dialog"] button, model-response:last-of-type button');
      if (pool.length === 0) return { clicked: false };
      const alwaysCandidates = [];
      const onceCandidates = [];
      for (const b of pool) {
        if (b.tagName === 'A' || b.closest('a')) continue;
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
        const txt = (b.textContent || '').trim();
        if (!txt || txt.length > 32) continue;
        if (alwaysRe.test(txt)) {
          if (b.offsetParent !== null) alwaysCandidates.push(b);
        } else if (onceRe.test(txt)) {
          if (b.offsetParent !== null) onceCandidates.push(b);
        }
      }
      if (alwaysCandidates.length === 0 && onceCandidates.length === 0) return { clicked: false };

      const isMcpConfirmBtn = (b) => {
        const box = b.closest('section.gem-banner-container, [role="dialog"], mat-card');
        if (!box) return false;
        const ctx = (box.textContent || '').toLowerCase();
        return ctx.includes('rev agent ide') || ctx.includes('let gemini use') || ctx.includes('cho phép gemini');
      };

      const preferred = alwaysCandidates.find(isMcpConfirmBtn);
      if (preferred) {
        preferred.click();
        return { clicked: true, label: (preferred.textContent || '').trim() };
      }

      const target = onceCandidates.find(isMcpConfirmBtn);
      if (target) {
        target.click();
        return { clicked: true, label: (target.textContent || '').trim() };
      }

      return { clicked: false };
    `,
      tabId
    );
  }

  async _autoApproveAllGeminiTabs() {
    if (!this.loopConfig.autoApprove) return;
    const tabs = this.tabManager.listTabs().filter((t) => String(t.url || '').startsWith('https://gemini.google.com/'));
    for (const tab of tabs) {
      try {
        await this._clickAlwaysAllowInTab(tab.id);
      } catch {
        /* ignore tab mid-navigation */
      }
    }
  }

  async _watcherTick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      // 0. Prune closed tabs from active sub-agents and sync role/sub-agent state
      const allTabs = this.tabManager.listTabs();
      const liveTabIds = new Set(allTabs.map((t) => t.id));
      let prunedAny = false;
      for (const [k, a] of [...this.agents.entries()]) {
        if (!a || !a.tabId || !liveTabIds.has(a.tabId) || a.status === 'closed') {
          this.agents.delete(k);
          prunedAny = true;
        }
      }
      if (prunedAny) {
        await this._syncTabRoleFlags();
      }

      // 1. Always auto-approve Rev Agent Ide permission prompts on ALL Gemini tabs (Master + Sub-Agents)
      await this._autoApproveAllGeminiTabs();

      if (!this.loopConfig.enabled) return;

      // 2. Retry any pending REV Browser master wake prompt if master tab is now idle & not typing (with TTL/max retries)
      const nowMs = Date.now();
      this.pendingRevWakePrompts = this.pendingRevWakePrompts.filter((item) => {
        if (typeof item === 'string') return true;
        return nowMs - (item.createdAt || 0) < 60000 && (item.attempts || 0) < 8;
      });
      const masterTabId = this._resolveMasterTabId();
      if (masterTabId && this.pendingRevWakePrompts.length > 0 && nowMs - this._lastWakeAt > 3500) {
        const busyMaster = await this._isTabBusyOrTyping(masterTabId);
        if (!busyMaster) {
          const entry = this.pendingRevWakePrompts[0];
          const nextPrompt = typeof entry === 'string' ? entry : entry.prompt;
          if (typeof entry === 'object' && entry) entry.attempts = (entry.attempts || 0) + 1;
          const sent = await this._sendWakeToMasterTab(masterTabId, nextPrompt);
          if (sent) {
            this.pendingRevWakePrompts.shift();
            safeLog('log', `[REV Swarm] Auto-woke Master tab (${masterTabId})!`);
          }
        }
      }

      if (this.agents.size === 0) return;

      const completedNow = [];
      for (const agent of this.agents.values()) {
        if (agent.status !== 'working' && agent.status !== 'waiting_permission') continue;
        const info = await this._inspectAgent(agent);
        if (info.status === 'waiting_permission' && this.loopConfig.autoApprove) {
          await this.approve({ name: agent.name, always: true }).catch(() => { });
          continue;
        }
        const turnKey = `${agent.turns}:${agent._completionSeq || 0}`;
        if ((info.status === 'done' || info.status === 'error') && agent._notifiedKey !== turnKey) {
          agent._notifiedKey = turnKey;
          agent._notifiedTurn = agent.turns;
          this._attachEvidenceToActiveGoals(info, agent.lastResponse || '');
          completedNow.push(info);
        }
      }

      if (completedNow.length > 0) {
        const lines = completedNow.map((a) => {
          const fullAgent = this.agents.get(a.name);
          const rawReply = String(fullAgent?.lastResponse || a.responsePreview || a.lastError || '').trim();
          const MAX_INLINE_REPORT = 60000;
          const isTruncated = rawReply.length > MAX_INLINE_REPORT;
          const reportBody = isTruncated
            ? `${rawReply.slice(0, MAX_INLINE_REPORT)}\n...[END OF INLINE REPORT: ${MAX_INLINE_REPORT}/${rawReply.length} chars shown — sub-agent completed its full reply.]`
            : rawReply;
          return [
            `- Sub-agent "${a.name}" (${a.role}) -> status: ${a.status} (${a.elapsedSec}s, turn ${a.turns}, fullLength: ${rawReply.length} chars).`,
            `  Task: ${String(a.task || '').replace(/\s+/g, ' ').slice(0, 200)}`,
            `  Chat Report:\n${reportBody || '(chưa có nội dung)'}`,
          ].join('\n');
        });
        const activeGoals = this._getActiveGoalSummaries();
        const goalLines =
          activeGoals.length > 0
            ? [
                '[ACTIVE GOALS FOR MASTER GRADING]',
                ...activeGoals.map(
                  (g) =>
                    `- ${g.id} (rev ${g.revision}, phase: ${g.phase}, rounds: ${g.roundsStarted}/${g.maxRounds}): ${g.objective}`
                ),
              ]
            : [];
        const wakePrompt = [
          '[SWARM EVENT - SUB-AGENT REPORT]',
          'Sub-agent đã gửi báo cáo kết quả trực tiếp qua chat dưới đây (hãy sử dụng trực tiếp nội dung báo cáo chat này):',
          ...lines,
          ...goalLines,
          'Đánh giá nghiêm ngặt xem MỤC TIÊU GỐC của người dùng đã đạt 100% VÀ đáp ứng đầy đủ phạm vi thực tế của bài toán (không chỉ làm mức tối thiểu / thiếu sót kiểu chỉ làm một phần rời rạc) chưa — KHÔNG bao giờ pass sớm hoặc tắt loop sớm:',
          '- Nếu sub-agent mới làm mức tối thiểu / thiếu tính năng thực tế / còn bước chưa hoàn tất / gặp lỗi / chưa kiểm chứng đầy đủ: BẮT BUỘC giao ngay vòng/bước tiếp theo qua agent_assign hoặc goal_round (kèm expected_revision và đánh giá REVISE / FAIL nếu có goal) để đẩy sub-agent hoàn thiện đầy đủ và vượt mức tối thiểu cần thiết.',
          '- CHỈ KHI mục tiêu gốc của người dùng đã hoàn thành 100% thực sự và đạt trọn vẹn yêu cầu thực tế mới được gọi agent_loop_control({ enabled: false }) và tổng kết đầy đủ cho người dùng.',
        ].join('\n');

        if (masterTabId) {
          const busyMaster = await this._isTabBusyOrTyping(masterTabId);
          const sent = !busyMaster && Date.now() - this._lastWakeAt > 2000
            ? await this._sendWakeToMasterTab(masterTabId, wakePrompt)
            : false;
          if (sent) {
            safeLog('log', `[REV Swarm] Auto-woke Master tab (${masterTabId}) immediately!`);
            return;
          }
          this.pendingRevWakePrompts.push({ prompt: wakePrompt, createdAt: Date.now(), attempts: 0 });
          if (this.pendingRevWakePrompts.length > 10) this.pendingRevWakePrompts.shift();
          this.pendingMasterEvents.push({
            id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            at: new Date().toISOString(),
            masterTabId,
            agents: completedNow.map((a) => a.name),
            prompt: wakePrompt,
          });
          if (this.pendingMasterEvents.length > 25) {
            this.pendingMasterEvents.shift();
          }
          return;
        }

        this.pendingMasterEvents.push({
          id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          at: new Date().toISOString(),
          masterTabId: null,
          agents: completedNow.map((a) => a.name),
          prompt: wakePrompt,
        });
        if (this.pendingMasterEvents.length > 25) {
          this.pendingMasterEvents.shift();
        }
      }
    } finally {
      this._ticking = false;
    }
  }

  _normalizeName(name) {
    const clean = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!clean) throw new Error('Agent name is required (a-z, 0-9, -, _)');
    return clean;
  }

  _getTabOrThrow(agent) {
    const tabs = this.tabManager.listTabs();
    const tab = tabs.find((t) => t.id === agent.tabId);
    if (!tab) {
      agent.status = 'closed';
      throw new Error(`Tab ${agent.tabId} for agent "${agent.name}" was closed.`);
    }
    return tab;
  }

  async _waitForComposer(tabId, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        // If Gemini Developer Mode shows the MCP app picker dialog, auto-select "Rev Agent Ide"
        const pickedApp = await this.tabManager.evaluate(
          `
          const dlg = document.querySelector('dev-mode-app-picker-dialog');
          if (!dlg) return null;
          const rows = [...dlg.querySelectorAll('button.app-row, button[role="option"], [role="option"]')];
          const match = rows.find((el) => {
            const title = (el.querySelector('.app-title')?.textContent || '').trim();
            const label = (el.getAttribute('aria-label') || '').trim();
            return /rev\\s*agent\\s*ide/i.test(title) || /rev\\s*agent\\s*ide/i.test(label);
          }) || rows.find((el) => /\\brev\\b/i.test((el.querySelector('.app-title')?.textContent || el.getAttribute('aria-label') || '').trim()));
          if (match) {
            match.click();
            return (match.querySelector('.app-title')?.textContent || match.getAttribute('aria-label') || 'Rev Agent Ide').trim();
          }
          return null;
          `,
          tabId
        );
        if (pickedApp) {
          await delay(600);
        }

        const ok = await this.tabManager.evaluate(
          `return !document.querySelector('dev-mode-app-picker-dialog') && Boolean(document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]'));`,
          tabId
        );
        if (ok) return true;
      } catch {
        /* page still loading */
      }
      await delay(500);
    }
    return false;
  }

  async _selectModel(tabId, modelName) {
    if (!modelName) return null;
    try {
      const cur = await this.tabManager.evaluate(
        `const b = document.querySelector('button[aria-label*="mode picker" i]'); return b ? b.innerText.trim() : null;`,
        tabId
      );
      if (cur && cur.toLowerCase().includes(modelName.toLowerCase())) return cur;
      await this.tabManager.evaluate(
        `const b = document.querySelector('button[aria-label*="mode picker" i]'); if (b) b.click(); return Boolean(b);`,
        tabId
      );
      await delay(600);
      const picked = await this.tabManager.evaluate(
        `
        const target = ${JSON.stringify(modelName.toLowerCase())};
        const item = [...document.querySelectorAll('.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], .cdk-overlay-container mat-option')]
          .find(e => (e.innerText || '').toLowerCase().includes(target));
        if (item) { item.click(); return item.innerText.trim(); }
        return null;
      `,
        tabId
      );
      await delay(400);
      return picked;
    } catch {
      return null;
    }
  }

  async spawn({ name, role = 'general', systemPrompt = '', activate = false, reuseRole = true, adoptTabId = null, maxAgents } = {}) {
    if (maxAgents !== undefined && maxAgents !== null && !Number.isNaN(Number(maxAgents))) {
      this.loopConfig.maxAgents = Math.max(1, Math.min(20, Math.floor(Number(maxAgents))));
    }
    const id = this._normalizeName(name);
    const liveTabs = this.tabManager.listTabs();
    const liveTabIds = new Set(liveTabs.map((t) => t.id));

    // Prune closed/missing tabs from active agents map
    for (const [k, existing] of this.agents.entries()) {
      if (!liveTabIds.has(existing.tabId)) {
        this.agents.delete(k);
      }
    }

    // 1. Reuse exact name if tab is still open
    if (this.agents.has(id)) {
      const existing = this.agents.get(id);
      if (adoptTabId && liveTabIds.has(adoptTabId)) {
        existing.tabId = adoptTabId;
      }
      if (role && role !== 'general') existing.role = String(role);
      await this._markTabAsSubAgent(existing.tabId, existing.role || 'subagent');
      return { reused: true, reason: 'same_name', agent: await this._inspectAgent(existing) };
    }

    // 2. Reuse an existing idle/done/working agent with the same specialist role (prevents duplicate tabs)
    const normRole = String(role || 'general').toLowerCase();
    if (reuseRole && normRole !== 'general') {
      for (const existing of this.agents.values()) {
        if (existing.role.toLowerCase() === normRole) {
          await this._markTabAsSubAgent(existing.tabId, existing.role || 'subagent');
          return { reused: true, reason: 'same_role', agent: await this._inspectAgent(existing) };
        }
      }
    }

    // 3. Enforce maxAgents cap (default 1) by reusing an existing live agent instead of opening extra tabs
    const maxCap = Math.max(1, Number(this.loopConfig.maxAgents) || 1);
    if (this.agents.size >= maxCap) {
      const firstExisting = [...this.agents.values()][0];
      if (firstExisting) {
        if (adoptTabId && liveTabIds.has(adoptTabId)) {
          firstExisting.tabId = adoptTabId;
        }
        if (role && role !== 'general') firstExisting.role = String(role);
        if (systemPrompt) {
          const preset = ROLE_PRESETS[String(role || '').toLowerCase()] || '';
          firstExisting.systemPrompt = [preset, systemPrompt].filter(Boolean).join('\n\n');
        }
        if (activate) {
          try {
            this.tabManager.switchTab(firstExisting.tabId);
          } catch {
            /* ignore */
          }
        }
        await this._markTabAsSubAgent(firstExisting.tabId, firstExisting.role || 'subagent');
        return {
          reused: true,
          reason: 'max_agents_cap',
          maxAgents: maxCap,
          agent: await this._inspectAgent(firstExisting),
        };
      }
    }

    const preset = ROLE_PRESETS[String(role || '').toLowerCase()] || '';
    let tab = null;
    if (adoptTabId && liveTabIds.has(adoptTabId)) {
      tab = liveTabs.find((t) => t.id === adoptTabId);
      if (activate) {
        try {
          this.tabManager.switchTab(adoptTabId);
        } catch {
          /* ignore */
        }
      }
    } else if (maxCap === 1) {
      // In single-agent mode, reuse an already open Gemini tab if one exists instead of opening a new tab
      const existingGeminiTab = liveTabs.find((t) => String(t.url || '').startsWith('https://gemini.google.com/'));
      if (existingGeminiTab) {
        tab = existingGeminiTab;
      }
    }
    if (!tab) {
      tab = this.tabManager.createTab(GEMINI_APP_URL, { activate: Boolean(activate) });
    }
    const agent = {
      name: id,
      role: String(role || 'general'),
      systemPrompt: [preset, systemPrompt].filter(Boolean).join('\n\n'),
      model: null,
      tabId: tab.id,
      status: 'initializing',
      task: null,
      assignedAt: null,
      completedAt: null,
      beforeResponseCount: 0,
      beforeLastText: '',
      lastResponse: '',
      lastError: null,
      turns: 0,
      createdAt: new Date().toISOString(),
    };
    this.agents.set(id, agent);

    const ready = await this._waitForComposer(tab.id, 18000);
    await this._markTabAsSubAgent(tab.id, agent.role || 'subagent');
    agent.status = ready ? 'idle' : 'error';
    if (!ready) agent.lastError = 'Gemini composer did not load within 18s';

    return { reused: false, agent: await this._inspectAgent(agent) };
  }

  async assign({ name, task, newChat = false, peerMode = false, scope = '' } = {}) {
    const id = this._normalizeName(name);
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent "${id}" not found. Call agent_spawn first.`);
    if (!task || !String(task).trim()) throw new Error('Task prompt cannot be empty.');
    const tabInfo = this._getTabOrThrow(agent);

    if (newChat) {
      safeLog('log', `[REV Swarm] Ignored newChat=true on "${id}" (${agent.tabId}) to preserve active chat, /devmode session, and Sub-Agent role.`);
    }

    await this._markTabAsSubAgent(agent.tabId, agent.role || 'subagent');

    const fullPrompt = peerMode ? buildPeerPrompt(agent, task, scope) : buildSubAgentPrompt(agent, task);

    const snap = await this.tabManager.evaluate(
      `
      const responses = [...document.querySelectorAll('model-response')];
      const extract = (el) => {
        if (!el) return '';
        const md = el.querySelector('.markdown') || el.querySelector('message-content') || el;
        const clone = md.cloneNode(true);
        clone.querySelectorAll('button, svg, mat-icon, .code-block-decoration, .follow-up-chips, [data-test-id*="suggested"]').forEach(x => x.remove());
        return (clone.innerText || clone.textContent || '').trim();
      };
      const ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]');
      if (!ed) return { err: 'Gemini composer not found' };
      const existingDraft = (ed.innerText || ed.textContent || '').trim();
      const isOnlyAutoPrefix =
        existingDraft.length > 0 &&
        new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(existingDraft);
      if (existingDraft.length > 0 && !isOnlyAutoPrefix) {
        return { err: 'Gemini composer already has unsent text; wait for current turn to finish' };
      }
      const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i]');
      const busyNow = Boolean(
        document.querySelector('model-response .markdown[aria-busy="true"]') ||
        document.querySelector('model-response [aria-busy="true"]') ||
        (stopBtn && stopBtn.offsetParent !== null)
      );
      if (busyNow) return { err: 'Gemini tab is currently generating; wait until response completes before sending new prompt' };
      const beforeCount = responses.length;
      const beforeText = responses.length ? extract(responses[responses.length - 1]) : '';
      ed.focus();
      const lines = ${JSON.stringify(fullPrompt)}.split(/\\r?\\n/);
      ed.replaceChildren(...lines.map((l) => {
        const p = document.createElement('p');
        if (l) p.textContent = l;
        else p.appendChild(document.createElement('br'));
        return p;
      }));
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      return { ok: true, beforeCount, beforeText };
    `,
      agent.tabId
    );

    if (snap?.err) throw new Error(snap.err);
    await delay(300);

    const sent = await this.tabManager.evaluate(
      `
      const candidates = document.querySelectorAll('button.send-button, button[data-test-id="send-button"], .input-area-container button[aria-label*="Send" i], .input-area-container button[aria-label*="Gửi" i], input-container button[aria-label*="Send" i], input-container button[aria-label*="Gửi" i]');
      let btn = null;
      for (const b of candidates) {
        const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
        if (lbl.includes('feedback') || lbl.includes('phản hồi')) continue;
        if (!b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.offsetParent !== null) { btn = b; break; }
      }
      if (btn) { btn.click(); return 'clicked'; }
      const ed = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]');
      if (ed) {
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        return 'enter';
      }
      return 'failed';
    `,
      agent.tabId
    );

    if (sent === 'failed') throw new Error(`Failed to click Send in agent "${id}" tab.`);

    this.loopConfig.enabled = true;
    agent.status = 'working';
    agent.task = String(task).slice(0, 500);
    agent.assignedAt = new Date().toISOString();
    agent.completedAt = null;
    agent.beforeResponseCount = snap.beforeCount || 0;
    agent.beforeLastText = snap.beforeText || '';
    agent._stableTicks = 0;
    agent._lastCandidateText = '';
    agent._permissionApprovedAt = 0;
    agent._notifiedTurn = null;
    agent._notifiedKey = null;
    agent.lastError = null;
    agent.turns += 1;

    return {
      ok: true,
      name: agent.name,
      tabId: agent.tabId,
      status: agent.status,
      turns: agent.turns,
      assignedAt: agent.assignedAt,
    };
  }

  async _inspectAgent(agent) {
    const tabs = this.tabManager.listTabs();
    const tab = tabs.find((t) => t.id === agent.tabId);
    if (!tab) {
      agent.status = 'closed';
      return this._serialize(agent, null);
    }

    let dom = null;
    try {
      dom = await this.tabManager.evaluate(
        `
        const responses = [...document.querySelectorAll('model-response')];
        const extract = (el) => {
          if (!el) return '';
          const md = el.querySelector('.markdown') || el.querySelector('message-content') || el;
          const clone = md.cloneNode(true);
          clone.querySelectorAll('button, svg, mat-icon, .code-block-decoration, .follow-up-chips, [data-test-id*="suggested"]').forEach(x => x.remove());
          return (clone.innerText || clone.textContent || '').trim();
        };
        const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i]');
        const busy = Boolean(
          document.querySelector('model-response .markdown[aria-busy="true"]') ||
          document.querySelector('model-response [aria-busy="true"]') ||
          document.querySelector('model-response mat-progress-bar, model-response .loading-indicator, model-response .thinking-indicator, .response-streaming') ||
          (stopBtn && stopBtn.offsetParent !== null)
        );
        let allowBtn = null;
        const btnPool = document.querySelectorAll('section.gem-banner-container button, [role="dialog"] button, model-response:last-of-type button');
        for (const b of btnPool) {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const txt = (b.textContent || '').trim();
          if (!txt || txt.length > 32) continue;
          if (/^(always allow|allow once|luôn cho phép|cho phép một lần)$/i.test(txt)) {
            if (b.offsetParent !== null) { allowBtn = b; break; }
          } else if (/^(allow|cho phép)$/i.test(txt)) {
            const box = b.closest('section.gem-banner-container, model-response, .response-container, mat-card, section, [role="dialog"]');
            const ctx = (box?.textContent || '').toLowerCase();
            if ((ctx.includes('rev agent ide') || ctx.includes('cho phép gemini') || ctx.includes('let gemini') || ctx.includes('tool:') || ctx.includes('mcp')) && b.offsetParent !== null) {
              allowBtn = b;
              break;
            }
          }
        }
        // Skip expensive cloneNode + innerText while Gemini is actively streaming (prevents renderer lag)
        const lastText = !busy && responses.length ? extract(responses[responses.length - 1]) : '';
        return {
          url: location.href,
          responseCount: responses.length,
          busy,
          waitingPermission: Boolean(allowBtn),
          permissionButton: allowBtn ? (allowBtn.textContent || '').trim() : null,
          lastText,
        };
      `,
        agent.tabId
      );
    } catch (err) {
      agent.lastError = err?.message || String(err);
    }

    if (dom) {
      const sinceAssignMs = agent.assignedAt ? Date.now() - Date.parse(agent.assignedAt) : 999999;
      const sincePermApproveMs = agent._permissionApprovedAt ? Date.now() - agent._permissionApprovedAt : 999999;
      if (dom.waitingPermission) {
        agent.status = 'waiting_permission';
        agent._stableTicks = 0;
      } else if (dom.busy || sinceAssignMs < 2500 || sincePermApproveMs < 3500) {
        agent.status = 'working';
        agent._stableTicks = 0;
      } else if (agent.status === 'working' || agent.status === 'waiting_permission') {
        const hasNewReply =
          dom.responseCount > agent.beforeResponseCount ||
          (dom.lastText && dom.lastText !== agent.beforeLastText);
        if (hasNewReply && dom.lastText) {
          if (dom.lastText === agent._lastCandidateText) {
            agent._stableTicks = (agent._stableTicks || 0) + 1;
          } else {
            agent._lastCandidateText = dom.lastText;
            agent._stableTicks = 1;
          }
          // Require 2 consecutive settled inspections (~4s) so mid-tool pauses are not marked done prematurely
          if (agent._stableTicks >= 2) {
            const changedFromPreviousDone = dom.lastText !== agent.lastResponse;
            agent.status = 'done';
            agent.completedAt = new Date().toISOString();
            agent.lastResponse = dom.lastText;
            if (changedFromPreviousDone) {
              agent._completionSeq = (agent._completionSeq || 0) + 1;
            }
          }
        }
      } else if (dom.lastText) {
        agent.lastResponse = dom.lastText;
      }
    }

    return this._serialize(agent, dom);
  }

  _serialize(agent, dom) {
    const elapsedSec = agent.assignedAt
      ? Math.round(((agent.completedAt ? Date.parse(agent.completedAt) : Date.now()) - Date.parse(agent.assignedAt)) / 1000)
      : 0;
    return {
      name: agent.name,
      role: agent.role,
      model: agent.model,
      tabId: agent.tabId,
      status: agent.status,
      turns: agent.turns,
      task: agent.task,
      elapsedSec,
      waitingPermission: Boolean(dom?.waitingPermission),
      permissionButton: dom?.permissionButton || null,
      url: dom?.url || null,
      responsePreview: (agent.lastResponse || '').slice(0, 320),
      lastError: agent.lastError,
    };
  }

  async status({ name, waitMs = 0 } = {}) {
    if (name) {
      const id = this._normalizeName(name);
      const agent = this.agents.get(id);
      if (!agent) throw new Error(`Agent "${id}" not found.`);
      const cap = Math.min(Math.max(Number(waitMs) || 0, 0), 15000);
      const deadline = Date.now() + cap;
      let info = await this._inspectAgent(agent);
      while (info.status === 'working' && Date.now() < deadline) {
        await delay(800);
        info = await this._inspectAgent(agent);
      }
      return info;
    }

    const list = [];
    for (const agent of this.agents.values()) {
      list.push(await this._inspectAgent(agent));
    }
    return { count: list.length, agents: list };
  }

  async readResult({ name, maxChars = 12000 } = {}) {
    const id = this._normalizeName(name);
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent "${id}" not found.`);
    const info = await this._inspectAgent(agent);
    this._attachEvidenceToActiveGoals(info, agent.lastResponse || '');
    return {
      name: agent.name,
      role: agent.role,
      status: info.status,
      turns: agent.turns,
      task: agent.task,
      waitingPermission: info.waitingPermission,
      response: (agent.lastResponse || '').slice(0, maxChars),
    };
  }

  async approve({ name, always = true } = {}) {
    const id = this._normalizeName(name);
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent "${id}" not found.`);
    this._getTabOrThrow(agent);

    const clicked = await this._clickAlwaysAllowInTab(agent.tabId);
    if (clicked?.clicked) {
      agent.status = 'working';
      agent.completedAt = null;
      agent._stableTicks = 0;
      agent._permissionApprovedAt = Date.now();
    }
    return { name: agent.name, ...clicked };
  }

  async list() {
    return await this.status({});
  }

  async close({ name } = {}) {
    const id = this._normalizeName(name);
    const agent = this.agents.get(id);
    if (!agent) return { closed: false, name: id };
    try {
      this.tabManager.closeTab(agent.tabId);
    } catch {
      /* tab may already be closed */
    }
    this.agents.delete(id);
    return { closed: true, name: id, tabId: agent.tabId };
  }
}

module.exports = { AgentSwarmManager, ROLE_PRESETS };
