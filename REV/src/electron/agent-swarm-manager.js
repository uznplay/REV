// Multi-Tab Gemini Sub-Agent Orchestrator for REV Browser.
// Each sub-agent owns a dedicated Gemini Web tab with its own role, conversation context,
// and independent tool-call budget. The Master Orchestrator (via MCP or OmniRoute) can
// spawn specialist workers (OmniRoute, REV Browser, Extension, QA), assign tasks in parallel,
// monitor live progress, approve pending tool prompts if requested, and verify results.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { workspace } = require('../platform/workspace');
const roleLibrary = require('./agent-role-library');
const { CODE_MODE_PROMPT_HINT, extractRevCodeBlocks, runCodeModeBlock } = require('./code-mode-runner');
let electronClipboard = null;
try {
  electronClipboard = require('electron')?.clipboard || null;
} catch {}

const GEMINI_APP_URL = 'https://gemini.google.com/devmode';
const REV_AGENT_IDE_MENTION = '@Rev Unified';
const REV_AGENT_IDE_RE = /@rev\s*(?:unified|agent\s+ide)\b/i;
const MASTER_AGENT_PREFIX = 'Role: Master Agent\n[Master Agent]';
const MASTER_AGENT_RE = /(\[master\s*agent\]|role:\s*master\s*agent|\[agent\s*tổng\]|role:\s*agent\s*tổng)/i;
const MASTER_MENTION_TEXT = '@Rev Unified';
const MASTER_MENTION_RE = /@\s*rev\s*(?:unified|agent\s+ide)\b/i;

const AUTO_PREFIX_RE_SOURCE =
  '^(?:role:\\s*(?:master\\s*agent|agent\\s*tổng)\\s*)?(?:\\[(?:master\\s*agent|agent\\s*tổng)\\]\\s*)?(?:(?:yêu\\s*cầu\\s*sử\\s*dụng\\s*subagent\\s*để\\s*làm\\s*việc|chế\\s*độ\\s*tự\\s*làm)[^\\n@]*|\\[\\s*(?:giao\\s*việc\\s*cho\\s*subagent|tự\\s*làm)\\s*\\])?\\s*(?:(?:@[\\s\\u200b-\\u200d]*)?rev[\\s\\u200b-\\u200d]+(?:unified|agent[\\s\\u200b-\\u200d]+ide)\\b[\\s\\u200b-\\u200d]*)*$';

function ensureMasterAgentPrefix(text, providerCfg = null) {
  const cfg = providerCfg || getProvider('gemini');
  const raw = String(text ?? '').trim();
  const withRole = !raw
    ? MASTER_AGENT_PREFIX
    : MASTER_AGENT_RE.test(raw)
      ? raw
      : `${MASTER_AGENT_PREFIX}\n\n${raw}`;
  if (!cfg.requiresMcpMention) return withRole;
  if (MASTER_MENTION_RE.test(withRole)) return withRole;
  return `${withRole}\n${MASTER_MENTION_TEXT}`;
}

function ensureRevAgentIdeMention(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return REV_AGENT_IDE_MENTION;
  if (REV_AGENT_IDE_RE.test(raw)) return raw;
  return `${REV_AGENT_IDE_MENTION}\n\n${raw}`;
}

const PROVIDER_DEFS = {
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    url: GEMINI_APP_URL,
    urlMatch: /^https:\/\/gemini\.google\.com\//i,
    requiresMcpMention: true,
    composerKind: 'contenteditable',
    composerSelector:
      'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]',
    composerHostSelector: 'rich-textarea, .input-area, [class*="input-box"], [class*="chat-input"], [class*="composer"]',
    sendSelector:
      'button[aria-label="Send message" i], button[aria-label="Gửi tin nhắn" i], gem-icon-button.send-button button, button.send-button, button[data-test-id="send-button"], .input-area-container button[aria-label*="Send" i], .input-area-container button[aria-label*="Gửi" i], input-container button[aria-label*="Send" i], input-container button[aria-label*="Gửi" i], gem-icon-button button[aria-label*="Send" i], gem-icon-button button[aria-label*="Gửi" i]',
    stopSelector: 'button[aria-label*="Stop" i], button[aria-label*="Dừng" i]',
    responseSelector: 'model-response',
    extractSelector: '.markdown, message-content',
    busyExtraSelector:
      'model-response .markdown[aria-busy="true"], model-response [aria-busy="true"], model-response mat-progress-bar, model-response .loading-indicator, model-response .thinking-indicator, .response-streaming',
    supportsEnterFallback: true,
    hasPermissionBanner: true,
    hasAgeModal: false,
  },
  qwen: {
    id: 'qwen',
    label: 'Qwen',
    url: 'https://chat.qwen.ai/',
    urlMatch: /^https:\/\/chat\.qwen\.ai\//i,
    requiresMcpMention: false,
    composerKind: 'textarea',
    composerSelector: 'textarea.message-input-textarea',
    composerHostSelector: '.message-input-editor, .message-input-container, [class*="message-input"]',
    sendSelector:
      '.message-input-right-button-send button, button.send-button[aria-label="Send" i], .chat-prompt-send-button button, button[aria-label="Send" i]',
    stopSelector: 'button.stop-button, button[aria-label*="Stop" i], button[aria-label*="Dừng" i]',
    responseSelector: '.qwen-chat-message-assistant',
    extractSelector: '.qwen-markdown, .response-message-content.t2t.phase-answer, .response-message-content, .chat-response-message',
    busyExtraSelector: '.response-loading, .qwen-lottie-web',
    supportsEnterFallback: false,
    hasPermissionBanner: false,
    hasAgeModal: true,
  },
  zai: {
    id: 'zai',
    label: 'z.ai',
    url: 'https://chat.z.ai/',
    urlMatch: /^https:\/\/chat\.z\.ai\//i,
    requiresMcpMention: false,
    composerKind: 'textarea',
    composerSelector: 'textarea#chat-input',
    composerHostSelector: '.messageInputContainer, #chat-input-container, [class*="messageInput"]',
    sendSelector: 'button#send-message-button, button[aria-label="Send Message" i], button[aria-label*="Send" i]',
    stopSelector: 'button[aria-label="Stop" i], button[aria-label*="Stop" i], button[aria-label*="Dừng" i]',
    responseSelector: '#messages-container .chat-assistant, .chat-assistant',
    extractSelector: '.chat-markdown, .markdown-prose',
    busyExtraSelector: '[data-slot="agent-thinking"], [role="status"][aria-label="Loading..."]',
    supportsEnterFallback: false,
    hasPermissionBanner: false,
    hasAgeModal: false,
    // z.ai can boot with an A/B preview model (e.g. "x-preview-l") that this session cannot use:
    // the Send button stays disabled forever even with text in the composer. Guard + auto-pick a real model.
    modelSelector: '[id^="model-selector-input"]',
    blockedModelRe: 'x-preview',
    modelFallbacks: ['GLM-5.3-Flash', 'GLM-5.3', 'GLM-5.4'],
    capacityRe: 'currently at capacity|peak hours',
  },
};

function normalizeProviderName(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!raw) return null;
  if (raw === 'gemini' || raw === 'google' || raw === 'gemini-web') return 'gemini';
  if (raw === 'qwen' || raw === 'qwen.ai' || raw === 'chat.qwen.ai' || raw === 'tongyi') return 'qwen';
  if (raw === 'zai' || raw === 'z.ai' || raw === 'z-ai' || raw === 'glm' || raw === 'zhipu' || raw === 'chat.z.ai') return 'zai';
  return null;
}

function getProvider(value) {
  const normalized = normalizeProviderName(value);
  if (value !== undefined && value !== null && String(value).trim() !== '' && !normalized) {
    throw new Error(`Unsupported provider "${value}". Supported providers: ${Object.keys(PROVIDER_DEFS).join(', ')}.`);
  }
  return PROVIDER_DEFS[normalized || 'gemini'];
}

function composerJs(cfg) {
  if (cfg.composerKind === 'textarea') {
    return `
      const __revComposer = () => document.querySelector(${JSON.stringify(cfg.composerSelector)});
      const __revComposerText = (el) => (el ? String(el.value || '') : '').trim();
      const __revSetComposer = (el, text) => {
        if (!el) return false;
        el.focus();
        const val = String(text);
        // Use execCommand so the browser emits trusted input events that React-controlled
        // SPAs (z.ai / Qwen) accept; a synthetic InputEvent leaves z.ai's send a silent no-op.
        try {
          el.setSelectionRange(0, String(el.value || '').length);
          document.execCommand('delete');
          document.execCommand('insertText', false, val);
        } catch {}
        if (String(el.value || '').trim() === val.trim()) return true;
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      };
    `;
  }
  return `
    const __revComposer = () => document.querySelector(${JSON.stringify(cfg.composerSelector)});
    const __revComposerText = (el) => (el ? (el.innerText || el.textContent || '') : '').trim();
    const __revSetComposer = (el, text) => {
      if (!el) return false;
      el.focus();
      const lines = String(text).split(/\\r?\\n/);
      el.replaceChildren(...lines.map((l) => {
        const p = document.createElement('p');
        if (l) p.textContent = l;
        else p.appendChild(document.createElement('br'));
        return p;
      }));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      return true;
    };
  `;
}

function busyJs(cfg) {
  return `
    const __revVisible = (el) => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const __revIsBusy = () => {
      const stopBtn = document.querySelector(${JSON.stringify(cfg.stopSelector)});
      if (__revVisible(stopBtn)) return true;
      return [...document.querySelectorAll(${JSON.stringify(cfg.busyExtraSelector)})].some(__revVisible);
    };
  `;
}

function responseJs(cfg) {
  return `
    const __revResponses = () => [...document.querySelectorAll(${JSON.stringify(cfg.responseSelector)})];
    const __revExtract = (el) => {
      if (!el) return '';
      const md = el.querySelector(${JSON.stringify(cfg.extractSelector)}) || el;
      const cleanJsonBlocks = [];
      md.querySelectorAll('pre code, pre').forEach((node) => {
        const raw = (node.textContent || '').trim();
        if (!raw || raw[0] !== '{' || !raw.includes('status')) return;
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && ('status' in parsed || 'self_check_passed' in parsed)) {
            cleanJsonBlocks.push(JSON.stringify(parsed));
          }
        } catch {}
      });
      const clone = md.cloneNode(true);
      clone.querySelectorAll('button, svg, mat-icon, .code-block-decoration, .follow-up-chips, [data-test-id*="suggested"], .copy-response-button').forEach((x) => x.remove());
      const baseText = (clone.innerText || clone.textContent || '').trim();
      if (cleanJsonBlocks.length > 0) {
        const lastJson = cleanJsonBlocks[cleanJsonBlocks.length - 1];
        if (!baseText.includes(lastJson)) {
          return (baseText ? baseText + '\\n\\n' : '') + '\`\`\`json\\n' + lastJson + '\\n\`\`\`';
        }
      }
      return baseText;
    };
  `;
}

function sendJs(cfg) {
  return `
    const __revIsExcludedSendBtn = (b) => {
      if (!b || b.tagName !== 'BUTTON') return true;
      if (b.closest('bard-sidenav, side-nav, conversations-list, .conversation-items-container, [role="navigation"], nav')) return true;
      const lbl = (b.getAttribute('aria-label') || '').toLowerCase();
      if (
        lbl.includes('feedback') ||
        lbl.includes('phản hồi') ||
        lbl.includes('stop') ||
        lbl.includes('dừng') ||
        lbl.includes('more options') ||
        lbl.includes('tùy chọn')
      ) {
        return true;
      }
      return false;
    };
    const __revTrySend = () => {
      const candidates = document.querySelectorAll(${JSON.stringify(cfg.sendSelector)});
      for (const b of candidates) {
        if (__revIsExcludedSendBtn(b)) continue;
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
        if (b.offsetParent === null && b.getClientRects().length === 0) continue;
        b.click();
        return true;
      }
      return false;
    };
  `;
}

function ageModalJs(cfg) {
  if (!cfg.hasAgeModal) return 'const __revDismissAgeModal = () => false;';
  return `
    const __revDismissAgeModal = () => {
      const modal = document.querySelector('.ant-modal');
      if (!modal || (modal.offsetParent === null && modal.getClientRects().length === 0)) return false;
      const buttons = [...modal.querySelectorAll('button')];
      const btn =
        buttons.find((b) => /continue/i.test((b.textContent || '').trim()) || b.classList.contains('qwen-chat-v2-btn-black')) ||
        buttons.find((b) => !b.disabled && (b.textContent || '').trim().length > 0);
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    };
  `;
}

function buildSubAgentPrompt(agent, task) {
  const provider = getProvider(agent?.provider);
  const cleanTask = String(task ?? '').trim();
  const roleHeader = `Role: SubAgent (${agent.name} / ${agent.role})`;
  const leafRule =
    'You are a LEAF WORKER: do NOT spawn or coordinate other sub-agents (never call agent_spawn, agent_assign, agent_loop_control, or goal_* tools). Complete this assigned task yourself and report back.';
  const useCodeMode = !provider.requiresMcpMention && agent?.codeMode !== false;
  const execRule = provider.requiresMcpMention
    ? `${leafRule} Execute completely using Rev Agent Ide MCP tools. Do NOT stop early to ask permission for next steps and do NOT do bare-minimum / partial work ("làm đủ hoặc ít hơn" / "chỉ làm đủ hoặc thiếu"). First analyze what a complete real-world app/system in this domain actually has and needs ("xem nó có gì, như nào mới là đạt yêu cầu"), then build and verify beyond the bare minimum ("làm đầy đủ và vượt mức tối thiểu cần thiết" — full end-to-end flows, edge cases, and real verification). When a tool asks permission, wait for auto-approval and finish your work before reporting thorough evidence via [SWARM EVENT - SUB-AGENT REPORT] chat report. End your final reply with a concise status summary: DONE or BLOCKED + exact files/commands verified.`
    : useCodeMode
      ? `${leafRule} Execute completely using REV Code Mode (\`\`\`rev-code ... \`\`\` blocks) on the workspace (you can read, search, edit, write files, and run commands in 1 shot). Do NOT guess file contents — inspect them with rev.list/rev.find/rev.read first. When completely finished, reply without \`\`\`rev-code\`\`\` and end with DONE or BLOCKED + exact findings/files verified.`
      : `${leafRule} Execute completely and answer directly in this chat (you have no file/terminal tools in this browser chat). Do NOT stop early to ask permission and do NOT give bare-minimum / partial work. Analyze what a complete real-world answer requires, cover full scope, edge cases, and concrete verification steps. End your final reply with a concise status summary: DONE or BLOCKED + key findings/evidence.`;
  const depthRule = provider.requiresMcpMention
    ? 'You are a leaf worker — do not spawn or delegate to other sub-agents. Do NOT settle for bare-minimum or partial scope: verify real-world domain completeness, edge cases, and concrete evidence before reporting via [SWARM EVENT - SUB-AGENT REPORT].'
    : 'You are a leaf worker — do not spawn or delegate to other sub-agents. Do NOT settle for bare-minimum or partial scope: cover full real-world scope, edge cases, and concrete evidence before your final reply.';
  let compactSysPrompt = agent.systemPrompt ? String(agent.systemPrompt) : '';
  if (!provider.requiresMcpMention && compactSysPrompt.length > 1600) {
    const cut = compactSysPrompt.slice(0, 1600);
    const lastNl = cut.lastIndexOf('\n');
    compactSysPrompt = (lastNl > 800 ? cut.slice(0, lastNl) : cut).trim();
  }
  const codeModeSection =
    agent.turns === 0 && useCodeMode
      ? `\n\n${CODE_MODE_PROMPT_HINT}\nWorkspace root: ${agent.workspaceDir || workspace.paths.root}`
      : '';
  const body =
    agent.turns === 0 && (compactSysPrompt || useCodeMode)
      ? `${roleHeader}${compactSysPrompt ? `\n${compactSysPrompt}` : ''}${codeModeSection}\n\n[ASSIGNED TASK]\n${cleanTask}\n\n[EXECUTION RULE]\n${execRule}`
      : `${roleHeader}\n\n${cleanTask}\n\n[DEPTH REMINDER]\n${depthRule}`;
  return provider.requiresMcpMention ? ensureRevAgentIdeMention(body) : body;
}

function buildPeerPrompt(agent, task, scope) {
  const provider = getProvider(agent?.provider);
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
    provider.requiresMcpMention
      ? '- Use Rev Agent Ide MCP tools directly to inspect, analyze, edit, or verify within your scope.'
      : '- Answer directly in this chat with your best analysis or implementation for your scope (you have no MCP tools here).',
    '- Keep your final response concise, structured, and evidence-backed (files changed, key findings, or command outputs) so Antigravity can integrate it immediately.'
  );
  const body = lines.join('\n');
  return provider.requiresMcpMention ? ensureRevAgentIdeMention(body) : body;
}

const REV_SRC_DIR = path.join(workspace.appDir, 'src');
const SWARM_ROLES = ['coordinator', 'worker', 'verifier'];
const SWARM_TASK_ACTIVE_STATUSES = new Set(['pending', 'in_progress', 'retrying', 'awaiting_verify', 'verifying']);

function normalizeSwarmRole(role) {
  const lower = String(role || '').trim().toLowerCase();
  if (
    lower === 'coordinator' ||
    lower === 'master' ||
    lower === 'master-agent' ||
    lower === 'master_agent' ||
    lower === 'host'
  ) {
    return 'coordinator';
  }
  if (
    lower === 'verifier' ||
    lower === 'reviewer' ||
    lower === 'qa' ||
    lower === 'code-reviewer' ||
    lower === 'auditor'
  ) {
    return 'verifier';
  }
  return 'worker';
}

function clampMaxRounds(value, fallback = 3) {
  const n = Number(value);
  if (Number.isNaN(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(5, Math.floor(n)));
}

function normalizeOwnedFiles(ownedFiles) {
  const rawList = Array.isArray(ownedFiles)
    ? ownedFiles
    : typeof ownedFiles === 'string'
      ? ownedFiles.split(/[,;\r\n]+/)
      : [];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const display = String(item || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!display) continue;
    const key = display.replace(/\/+$/, '').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(display);
    }
  }
  return result;
}

function ownedFileKey(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function sanitizeJsonViewerText(text) {
  const noiseLineRe = /^(?:JSON|Tree|Code|Copy\s+path|Copy\s+value|Copy\s+code|Copy|Collapse(?:\s+all)?|Expand(?:\s+all)?|Download)$/i;
  const cleanedLines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !noiseLineRe.test(line));
  // Gemini's Tree viewer splits keys, colons, values, and punctuation onto separate lines;
  // also quote bare identifier keys (e.g. `status` followed by `:`) before JSON.parse.
  const joined = cleanedLines
    .join('\n')
    .replace(/(^|[\{,\n]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/gm, '$1"$2"$3')
    .replace(/,\s*([\}\]])/g, '$1');
  return joined;
}

function tryParseContractJson(candidateText) {
  try {
    const candidate = JSON.parse(String(candidateText || '').trim());
    if (candidate && typeof candidate === 'object' && ('status' in candidate || 'self_check_passed' in candidate)) {
      return candidate;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function extractBalancedJsonObjects(text) {
  const results = [];
  const str = String(text || '');
  for (let i = 0; i < str.length; i++) {
    if (str[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let j = i; j < str.length; j++) {
      const ch = str[j];
      if (inString) {
        if (escape) {
          escape = false;
        } else if (ch === '\\') {
          escape = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          results.push(str.slice(i, j + 1));
          break;
        }
      }
    }
  }
  return results;
}

function parseWorkerContract(rawText) {
  if (!rawText) return null;
  let obj = null;
  if (typeof rawText === 'object') {
    obj = rawText;
  } else {
    const text = String(rawText);
    const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    for (let i = fencedMatches.length - 1; i >= 0; i--) {
      obj = tryParseContractJson(fencedMatches[i][1]);
      if (obj) break;
      const sanitizedFence = sanitizeJsonViewerText(fencedMatches[i][1]);
      obj = tryParseContractJson(sanitizedFence);
      if (obj) break;
    }
    if (!obj) {
      const balanced = extractBalancedJsonObjects(text);
      for (let i = balanced.length - 1; i >= 0; i--) {
        obj = tryParseContractJson(balanced[i]);
        if (obj) break;
      }
    }
    if (!obj) {
      const sanitized = sanitizeJsonViewerText(text);
      const balanced = extractBalancedJsonObjects(sanitized);
      for (let i = balanced.length - 1; i >= 0; i--) {
        obj = tryParseContractJson(balanced[i]);
        if (obj) break;
      }
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const rawStatus = String(obj.status || 'incomplete').trim().toLowerCase();
  const status = rawStatus === 'done' || rawStatus === 'blocked' || rawStatus === 'incomplete' ? rawStatus : 'incomplete';
  return {
    status,
    goal: String(obj.goal || '').trim(),
    self_check_passed: Boolean(obj.self_check_passed),
    round: Number(obj.round) > 0 ? Math.floor(Number(obj.round)) : 1,
    max_rounds: clampMaxRounds(obj.max_rounds, 3),
    files_changed: Array.isArray(obj.files_changed)
      ? obj.files_changed.map((f) => String(f || '').trim()).filter(Boolean)
      : [],
    summary: String(obj.summary || '').trim(),
    blockers: Array.isArray(obj.blockers)
      ? obj.blockers.map((b) => String(b || '').trim()).filter(Boolean)
      : [],
  };
}

function buildGoalGatedWorkerPrompt({ task, round = 1, maxRounds = 3, feedback = '' } = {}) {
  const goalText = String(task?.goal || task?.title || task?.task || '').trim();
  const dodList = Array.isArray(task?.dod)
    ? task.dod.map((d) => String(d).trim()).filter(Boolean)
    : String(task?.dod || '').trim()
      ? [String(task.dod).trim()]
      : [];
  const dodText = dodList.map((d, i) => `${i + 1}. ${d}`).join('\n');
  const owned = normalizeOwnedFiles(task?.ownedFiles);
  const ownedBlock = owned.length > 0 ? owned.map((f) => `- ${f}`).join('\n') : '(no strict file restriction specified)';
  const roundNum = Math.max(1, Math.floor(Number(round) || 1));
  const maxNum = clampMaxRounds(maxRounds, 3);
  const assignee = String(task?.assignee || 'worker').trim();

  const lines = [
    `[GOAL-GATED WORKER TASK - Round ${roundNum}/${maxNum}] Task ID: ${task?.id || 'task'}`,
    `Title: ${task?.title || goalText}`,
    '',
    '[STEP 1 - GOAL & DEFINITION OF DONE]',
    `Goal: ${goalText}`,
    dodText ? `DoD:\n${dodText}` : 'DoD: Complete the assigned goal cleanly with concrete verification evidence.',
    '',
    '[OWNED FILES (SCOPE ISOLATION)]',
    ownedBlock,
    '',
    '[ASSIGNED WORK]',
    String(task?.task || goalText).trim(),
  ];

  if (feedback && String(feedback).trim()) {
    lines.push('', '[PREVIOUS ROUND / VERIFIER FEEDBACK - FIX THESE FIRST]', String(feedback).trim());
  }

  lines.push(
    '',
    '[NATIVE MCP GOAL WORKFLOW (NO RAW JSON IN CHAT)]',
    `1. Call MCP goal_create({ objective: ${JSON.stringify(goalText)}, acceptance_criteria: ${JSON.stringify(dodList)}, max_rounds: ${maxNum}, assigned_agent: ${JSON.stringify(assignee)} }) — or read goal_status if this goal already exists.`,
    '2. Execute the real work strictly within Owned Files using @Rev Unified MCP tools (list_dir, read_file, edit_file, run_command, etc.).',
    `3. Self-check using MCP goal_grade (verdict: "PASS" | "REVISE" | "FAIL" | "BLOCKED"). If not PASS and round < ${maxNum}, call goal_round and keep fixing until PASS or max_rounds.`,
    '4. ONLY after the MCP goal is PASS (or BLOCKED), reply in clean, concise plain Vietnamese or English text summarizing:',
    '   - Đã làm gì (what was done)',
    '   - File đã sửa (files changed)',
    '   - Bằng chứng test/verify (test evidence)',
    '   - Blockers (nếu có)',
    '   Do NOT emit raw JSON blobs in chat.'
  );
  return lines.join('\n');
}

function buildVerifierPrompt(task, contract) {
  const goalText = String(task?.goal || task?.title || '').trim();
  const dodText = Array.isArray(task?.dod)
    ? task.dod.map((d, i) => `${i + 1}. ${String(d).trim()}`).filter(Boolean).join('\n')
    : String(task?.dod || '').trim();
  const owned = normalizeOwnedFiles(task?.ownedFiles);
  return [
    `[INDEPENDENT VERIFIER REVIEW] Task ID: ${task?.id || 'task'}`,
    'You are the independent VERIFIER. Review ONLY the Goal/DoD and the worker final contract below (no draft transcript).',
    '',
    `Goal: ${goalText}`,
    dodText ? `DoD:\n${dodText}` : 'DoD: All requested changes implemented and verified.',
    owned.length > 0 ? `Owned Files:\n${owned.map((f) => `- ${f}`).join('\n')}` : '',
    '',
    '[FINAL WORKER CONTRACT]',
    '```json',
    JSON.stringify(contract || task?.lastContract || {}, null, 2),
    '```',
    '',
    'Respond clearly with VERDICT: PASS or VERDICT: FAIL, followed by concise concrete feedback.',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

const ROLE_PRESETS = {
  coordinator:
    'You are the Swarm Coordinator (Host). Decompose goals into isolated worker subtasks with explicit Goal/DoD and ownedFiles, monitor the Shared Message Board, review verifier outcomes, and produce the final fan-in summary.',
  worker:
    'You are a Goal-Gated Swarm Worker. Stay strictly within your ownedFiles, complete the task, run your mandatory Self-Check ("Đã đạt đúng Goal / DoD chưa?"), and emit the final Structured Contract JSON only when done or blocked.',
  verifier:
    'You are the Independent Swarm Verifier. Review ONLY the task Goal/DoD, ownedFiles, and the worker final Structured Contract JSON. Output PASS only when every criterion is concretely satisfied; otherwise output FAIL with targeted fix feedback.',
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

// Resolves a specialist persona for a role string, Claude-subagent style:
// 1. built-in REV presets (omniroute / rev-browser / extension / qa)
// 2. the markdown specialist library (claude-code-subagents-main: debugger, code-reviewer, ...)
// 3. custom/plain role with no preset prompt
function resolveRolePrompt(role, providerCfg) {
  const rawRole = String(role || '').trim();
  const lower = rawRole.toLowerCase();
  const basePreset = ROLE_PRESETS[lower] || '';
  if (basePreset) {
    const preset =
      !providerCfg.requiresMcpMention
        ? `${basePreset}\nNote: This provider chat (${providerCfg.label}) has no MCP/file/terminal tools. Act as an advisory specialist and answer directly.`
        : basePreset;
    return { preset, roleSource: 'preset', roleKey: null };
  }
  if (!rawRole) return { preset: '', roleSource: null, roleKey: null };
  const libraryPrompt = roleLibrary.buildRoleSystemPrompt(rawRole, {
    hasMcpTools: Boolean(providerCfg.requiresMcpMention),
    providerLabel: providerCfg.label,
  });
  if (libraryPrompt) {
    return { preset: libraryPrompt, roleSource: 'library', roleKey: roleLibrary.normalizeRoleKey(rawRole) };
  }
  return { preset: '', roleSource: lower !== 'general' ? 'custom' : null, roleKey: null };
}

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

const SHORTCUT_RED_FLAG_RE =
  /(\bTODO\b|\bFIXME\b|placeholder|chưa\s*test|chưa\s*kiểm\s*tra|chưa\s*chạy\s*test|chưa\s*(?:verify|xác\s*minh|chốt\s*được|thử\s*được|hoàn\s*thành|xong|đủ)|cần\s*(?:kiểm\s*tra\s*thêm|bổ\s*sung|xác\s*minh\s*thêm|test\s*thêm)|còn\s*(?:thiếu|vướng|chưa)|tạm\s*(?:thời|đủ)|đủ\s*dữ\s*liệu\s*để\s*trả\s*lời|chỉ\s*mới|ngắt\s*kết\s*nối|bị\s*gián\s*đoạn|bị\s*lỗi\s*ở\s*bước|DEADLINE_EXCEEDED|502\s*Bad\s*Gateway|khung\s*cơ\s*bản|\bskeleton\b|tự\s*làm\s*tiếp|bạn\s*tự\s*(?:làm|thêm|chỉnh|cài)|ví\s*dụ\s*minh\s*họa|mô\s*phỏng|left\s+as\s+an\s+exercise|omitted\s+for\s+brevity|hết\s*lượt|hết\s*tool|tool\s*limit|max\s*tool|giới\s*hạn\s*tool)/i;
const CONCRETE_EVIDENCE_RE =
  /(\bPASS\b|\bOK\b|exit\s*(?:code\s*)?0|HTTP\s*200|status\s*[:=]\s*200|bytes=|syntax\s*ok|node\s*--check|verified|đã\s*chạy\s*(?:test|lệnh|kiểm\s*chứng)|diff|\.\w{1,5}:\d+)/i;

function auditGoalPassEvidence({
  goal,
  missingCriteria = [],
  feedback = '',
  evidence = [],
  criteriaChecks = [],
  requireSoloReview = false,
} = {}) {
  const reasons = [];
  const cleanMissing = Array.isArray(missingCriteria)
    ? missingCriteria.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  const cleanFeedback = String(feedback || '').trim();
  const providedEvidence = Array.isArray(evidence)
    ? evidence.map((e) => (typeof e === 'string' ? e.trim() : JSON.stringify(e))).filter(Boolean)
    : [];
  const cleanChecks = Array.isArray(criteriaChecks) ? criteriaChecks.filter(Boolean) : [];
  const hasGoalEvidence = Array.isArray(goal?.evidence) && goal.evidence.length > 0;
  const hasAnyConcreteEvidence =
    hasGoalEvidence ||
    providedEvidence.some((e) => CONCRETE_EVIDENCE_RE.test(e) || e.length >= 15) ||
    CONCRETE_EVIDENCE_RE.test(cleanFeedback);

  if (requireSoloReview && !goal?._soloReviewPromptSent) {
    reasons.push(
      'Chế độ Solo KHÔNG được tự chốt PASS ngay trong lượt làm đầu tiên. Hãy kết thúc lượt với báo cáo hiện tại để hệ thống gửi lượt kiểm tra nghiêm ngặt theo tiêu chuẩn dự án; sau khi đối chiếu xong ở lượt đó mới được set goal complete.'
    );
  }
  if (cleanMissing.length > 0) {
    reasons.push(`Vẫn còn tiêu chí thiếu (${cleanMissing.length}): ${cleanMissing.join('; ')}`);
  }
  const failedChecks = cleanChecks.filter((c) => !c.passed);
  if (failedChecks.length > 0) {
    reasons.push(
      `Có ${failedChecks.length} tiêu chí chưa đạt: ${failedChecks.map((c) => String(c.criterion || 'unnamed')).join('; ')}`
    );
  }
  const flagTarget = [cleanFeedback, ...providedEvidence].join('\n');
  const flagMatch = flagTarget.match(SHORTCUT_RED_FLAG_RE);
  if (flagMatch) {
    reasons.push(`Phát hiện dấu hiệu làm chưa trọn vẹn/bị lỗi giữa chừng: "${flagMatch[0]}".`);
  }
  if (!hasAnyConcreteEvidence) {
    reasons.push(
      'Thiếu bằng chứng kiểm chứng thực tế (không chấp nhận mô tả suông — cần output test, exit 0, HTTP 200, diff, bytes=, hoặc file:dòng đã xác minh).'
    );
  }
  const totalCriteria = Array.isArray(goal?.acceptanceCriteria) ? goal.acceptanceCriteria.length : 0;
  if (totalCriteria > 0 && cleanChecks.length > 0 && cleanChecks.length < totalCriteria) {
    reasons.push(`Mới kiểm chứng ${cleanChecks.length}/${totalCriteria} tiêu chí nghiệm thu.`);
  }
  return { ok: reasons.length === 0, reasons };
}

function auditSoloHostResponse(text = '', goal = null) {
  const raw = String(text || '').trim();
  const reasons = [];
  if (!raw || raw.length < 25) {
    reasons.push('Phản hồi quá ngắn hoặc rỗng — chưa đủ bằng chứng hoàn thành.');
  }
  const flagMatch = raw.match(SHORTCUT_RED_FLAG_RE);
  if (flagMatch) {
    reasons.push(`Phát hiện làm chống chế / bỏ dở: "${flagMatch[0]}".`);
  }
  const hasEv = (Array.isArray(goal?.evidence) && goal.evidence.length > 0) || CONCRETE_EVIDENCE_RE.test(raw);
  if (!hasEv) {
    reasons.push('Chưa có bằng chứng thực thi/kiểm thử cụ thể (test, exit 0, HTTP 200, diff, kết quả file).');
  }
  if (goal && goal.phase !== 'passed') {
    reasons.push(`Goal "${goal.id}" chưa được chấm PASS bằng MCP goal_grade.`);
  }
  return { ok: reasons.length === 0, reasons };
}

function buildSoloHostStrictAuditPrompt(goal, reasons, round, maxRounds) {
  const criteria = Array.isArray(goal?.acceptanceCriteria) && goal.acceptanceCriteria.length
    ? goal.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '- Đáp ứng đầy đủ yêu cầu gốc và tiêu chuẩn chất lượng của dự án kèm bằng chứng thực tế.';
  const reasonLines = (reasons || []).map((r, i) => `- ${r}`).join('\n');
  return [
    `[KIỂM TRA NGHIÊM NGẶT TIÊU CHUẨN DỰ ÁN — SOLO Lượt ${round}/${maxRounds}] Goal ID: ${goal.id}`,
    `Mục tiêu: ${goal.objective}`,
    `Tiêu chí bắt buộc:\n${criteria}`,
    '',
    reasonLines ? `ĐIỂM CHƯA ĐẠT / CẦN RÀ SOÁT LẠI:\n${reasonLines}\n` : '',
    'HÃY TỰ KIỂM TRA NGHIÊM NGẶT (KHÔNG TỰ CHẤM ĐIỂM):',
    '1. Đối chiếu từng tiêu chí ở trên với kết quả thực tế (file đã sửa, lệnh đã chạy, output test, HTTP status, dữ liệu thật). Tuyệt đối KHÔNG chấp nhận làm tạm, bỏ sót bước, hoặc viện lý do lỗi/gián đoạn.',
    '2. Nếu CÒN BẤT KỲ mục nào chưa xong, chưa test thật hoặc chưa đạt chuẩn: **tiếp tục gọi tool làm nốt ngay**, KHÔNG được đóng goal.',
    `3. CHỈ KHI mọi tiêu chí đã hoàn tất 100% và đã verify bằng kết quả thật: mới gọi goal_grade({ goal_id: "${goal.id}", expected_revision: ${goal.revision}, verdict: "PASS", evidence: ["<bằng chứng cụ thể>"], criteria_checks: [{ criterion: "<tên tiêu chí>", passed: true, evidence: "<kết quả thật>" }], feedback: "<tóm tắt bằng chứng đã kiểm tra>" }) để set goal complete.`,
    `4. Nếu gặp lỗi kỹ thuật không thể tự vượt qua: gọi goal_grade({ goal_id: "${goal.id}", expected_revision: ${goal.revision}, verdict: "BLOCKED", blocked_reason: "<nguyên nhân gốc cụ thể>" }).`,
  ].filter(Boolean).join('\n');
}

class AgentSwarmManager {
  constructor(tabManager, { omniRouteManager } = {}) {
    this.tabManager = tabManager;
    this.omniRouteManager = omniRouteManager || null;
    this.agents = new Map(); // name -> agent state
    this.goals = new Map(); // goalId -> durable goal state
    this.roles = [...SWARM_ROLES];
    this.swarmTasks = new Map(); // taskId -> goal-gated swarm task
    this.board = []; // ordered Shared Message Board entries
    this._boardSeq = 0;
    this._maxBoardEntries = 500;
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

  _detectProviderFromUrl(url) {
    const raw = String(url || '');
    if (!raw) return null;
    for (const cfg of Object.values(PROVIDER_DEFS)) {
      if (cfg.urlMatch.test(raw)) return cfg.id;
    }
    return null;
  }

  _getTabProvider(tabId) {
    try {
      const tab = this.tabManager.listTabs().find((t) => t.id === tabId);
      return this._detectProviderFromUrl(tab?.url) || 'gemini';
    } catch {
      return 'gemini';
    }
  }

  _bindTabReloadRolePersistence() {
    if (!this.tabManager || !this.tabManager.onTabLoadedListeners) return;
    this.tabManager.onTabLoadedListeners.add((tabId, url) => {
      if (!this._detectProviderFromUrl(url)) return;
      if (/^https:\/\/gemini\.google\.com\/devmode/i.test(String(url || ''))) {
        setTimeout(() => this._autoPickDevModeApp(tabId).catch(() => {}), 700);
        setTimeout(() => this._autoPickDevModeApp(tabId).catch(() => {}), 1800);
        setTimeout(() => this._autoPickDevModeApp(tabId).catch(() => {}), 3500);
        setTimeout(() => this._autoPickDevModeApp(tabId).catch(() => {}), 6000);
      }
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
    if (evt) {
      this.pendingRevWakePrompts = this.pendingRevWakePrompts.filter((item) => {
        if (typeof item === 'string') return item !== evt.prompt;
        if (!item) return false;
        if (evt.id && item.eventId === evt.id) return false;
        return item.prompt !== evt.prompt;
      });
    }
    return evt;
  }

  _pushMasterEvent({ masterTabId = null, agents = [], prompt, eventId = null } = {}) {
    const id = eventId || `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.pendingMasterEvents.push({
      id,
      at: new Date().toISOString(),
      masterTabId,
      agents,
      prompt,
    });
    while (this.pendingMasterEvents.length > 25) {
      const dropped = this.pendingMasterEvents.shift();
      // Keep the wake queue consistent with the events queue (never leave orphaned prompts)
      this.pendingRevWakePrompts = this.pendingRevWakePrompts.filter((item) => {
        if (!dropped) return true;
        if (typeof item === 'string') return item !== dropped.prompt;
        if (!item) return false;
        if (dropped.id && item.eventId === dropped.id) return false;
        return item.prompt !== dropped.prompt;
      });
      if (dropped) {
        safeLog(
          'warn',
          `[REV Swarm] pendingMasterEvents overflow (>25); dropped oldest event ${dropped.id} (${(dropped.agents || []).join(', ') || 'unknown agents'}).`
        );
      }
    }
    return id;
  }

  _dropMasterEventForPrompt(prompt, eventId = null) {
    const idx = this.pendingMasterEvents.findIndex(
      (evt) => evt && ((eventId && evt.id === eventId) || (prompt && evt.prompt === prompt))
    );
    if (idx !== -1) this.pendingMasterEvents.splice(idx, 1);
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
    evidence = [],
    criteriaChecks = [],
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
    const cleanEvidence = Array.isArray(evidence)
      ? evidence.map((e) => String(e || '').trim()).filter(Boolean)
      : [];
    const cleanChecks = Array.isArray(criteriaChecks) ? criteriaChecks.filter(Boolean) : [];
    const now = new Date().toISOString();

    if (normVerdict === 'PASS') {
      const assigned = String(goal.assignedAgent || '').toLowerCase();
      const isSoloGoal =
        this.agents.size === 0 &&
        (!assigned || ['master', 'host', 'coordinator', 'solo'].includes(assigned));
      const strictAudit = auditGoalPassEvidence({
        goal,
        missingCriteria: cleanMissing,
        feedback: cleanFeedback,
        evidence: cleanEvidence,
        criteriaChecks: cleanChecks,
        requireSoloReview: isSoloGoal,
      });
      if (!strictAudit.ok) {
        this.postBoardMessage({
          from: goal.assignedAgent || 'host',
          to: 'coordinator',
          taskId: goal.id,
          type: 'goal_pass_rejected',
          status: 'retrying',
          text: `Strict PASS gate rejected ${goal.id}: ${strictAudit.reasons.join(' | ')}`,
        });
        throw new Error(
          `REJECTED (strict PASS gate): Không được chấm PASS khi chưa đạt chuẩn khắt khe:\n- ${strictAudit.reasons.join('\n- ')}\nHãy hoàn thiện nốt, chạy kiểm chứng thật rồi mới chấm PASS (hoặc BLOCKED kèm lỗi gốc).`
        );
      }
    }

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
      const cfg = getProvider(this._getTabProvider(tabId));
      return await this.tabManager.evaluate(
        `
        ${composerJs(cfg)}
        ${busyJs(cfg)}
        const ed = __revComposer();
        const draftText = __revComposerText(ed);
        const isOnlyAutoPrefix =
          draftText.length > 0 &&
          ${cfg.requiresMcpMention ? `new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(draftText)` : 'false'};
        const hasDraft = draftText.length > 0 && !isOnlyAutoPrefix;
        return Boolean(__revIsBusy() || hasDraft);
      `,
        tabId
      );
    } catch {
      return true;
    }
  }

  // Fills a provider composer. Textarea SPAs (z.ai / Qwen) keep their own React draft state that
  // ignores synthetic input events and silently makes Send a no-op, so type through webContents.insertText
  // (trusted input) and only fall back to the scripted setter if the text did not land.
  async _fillComposer(tabId, cfg, text) {
    const value = String(text);
    if (cfg.composerKind === 'textarea') {
      await this.tabManager.evaluate(
        `
        const ed = document.querySelector(${JSON.stringify(cfg.composerSelector)});
        if (!ed) return false;
        ed.focus();
        try {
          ed.setSelectionRange(0, String(ed.value || '').length);
          document.execCommand('delete');
        } catch {}
        if (String(ed.value || '')) {
          const proto = ed.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && desc.set) desc.set.call(ed, '');
          else ed.value = '';
          ed.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return true;
        `,
        tabId
      );
      await this.tabManager.typeText({ text: value, selector: cfg.composerSelector, tabId });
      await delay(100);
      return await this.tabManager.evaluate(
        `
        ${composerJs(cfg)}
        const ed = __revComposer();
        if (!ed) return false;
        if (__revComposerText(ed) === ${JSON.stringify(value.trim())}) return true;
        return __revSetComposer(ed, ${JSON.stringify(value)});
        `,
        tabId
      );
    }
    return await this.tabManager.evaluate(
      `
      ${composerJs(cfg)}
      const ed = __revComposer();
      return ed ? __revSetComposer(ed, ${JSON.stringify(value)}) : false;
      `,
      tabId
    );
  }

  async _sendPromptNow(tabId, cfg, expectedText = '') {
    const deadline = Date.now() + 14000;
    const snippet = String(expectedText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const verifyJs = `
      ${composerJs(cfg)}
      ${busyJs(cfg)}
      const ed = __revComposer();
      const draft = ed ? __revComposerText(ed).trim() : '';
      const bodyText = String((document.body && document.body.innerText) || '');
      const normalizedBody = bodyText.replace(/\\s+/g, ' ');
      let inPage = false;
      if (${JSON.stringify(snippet.length >= 12)}) {
        inPage = normalizedBody.includes(${JSON.stringify(snippet)});
      }
      const queued = /\\bQueued\\s+\\d+\\/\\d+\\b/i.test(normalizedBody) &&
        [...document.querySelectorAll('button')].some((b) => /^(resume queue|send now)$/i.test((b.innerText || '').trim()));
      return { hasComposer: Boolean(ed), draftLen: draft.length, busy: __revIsBusy(), inPage, queued };
    `;
    const resumeQueueJs = `
      const resumeBtn = [...document.querySelectorAll('button')].find(
        (b) => !b.disabled && /^(resume queue|send now)$/i.test((b.innerText || '').trim())
      );
      if (resumeBtn) {
        resumeBtn.click();
        return true;
      }
      return false;
    `;
    const confirmed = (state) =>
      Boolean(
        state &&
          (state.busy ||
            state.queued ||
            (state.hasComposer && state.draftLen === 0) ||
            (state.inPage && state.draftLen === 0))
      );
    // Give React-based composers (Qwen, z.ai) a natural human-like pause before clicking Send.
    await delay(550 + Math.floor(Math.random() * 450));
    let sendClicks = 0;
    const maxSendClicks = 3;
    while (Date.now() < deadline) {
      try {
        const preState = await this.tabManager.evaluate(verifyJs, tabId);
        if (sendClicks > 0 && confirmed(preState)) {
          if (preState.queued) {
            await this.tabManager.evaluate(resumeQueueJs, tabId).catch(() => false);
          }
          return 'clicked';
        }
        if (sendClicks >= maxSendClicks) {
          await delay(450);
          continue;
        }
        const win = this.tabManager.mainWindow;
        // On Gemini, prefer direct DOM btn.click() so unfocused/overlay states never drop the click.
        // On other providers, try sendInputEvent once first, then always fall back to direct DOM btn.click().
        const canHumanClick = Boolean(
          cfg.id !== 'gemini' &&
            sendClicks === 0 &&
            tabId === this.tabManager.activeTabId &&
            win &&
            !win.isDestroyed() &&
            !win.isMinimized() &&
            win.isVisible()
        );
        const res = await this.tabManager.evaluate(
          `
          ${composerJs(cfg)}
          ${sendJs(cfg)}
          ${ageModalJs(cfg)}
          ${
            cfg.capacityRe
              ? `if ([...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some((d) => new RegExp(${JSON.stringify(cfg.capacityRe)}, 'i').test(d.innerText || ''))) return 'capacity';`
              : ''
          }
          if (__revDismissAgeModal()) return 'modal';
          const __useHumanClick = ${JSON.stringify(canHumanClick)};
          if (__useHumanClick) {
            const __sendCandidates = document.querySelectorAll(${JSON.stringify(cfg.sendSelector)});
            for (const b of __sendCandidates) {
              if (__revIsExcludedSendBtn(b)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const r = b.getBoundingClientRect();
              if (r && r.width > 0 && r.height > 0) {
                return {
                  action: 'need_human_click',
                  x: r.left + r.width * (0.35 + Math.random() * 0.3),
                  y: r.top + r.height * (0.35 + Math.random() * 0.3),
                };
              }
            }
          }
          ${
            cfg.id === 'gemini'
              ? `const __gemEd = __revComposer();
          if (__gemEd) {
            __gemEd.focus();
            __gemEd.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
            __gemEd.dispatchEvent(new Event('change', { bubbles: true }));
          }`
              : ''
          }
          const __sentClick = __revTrySend();
          ${
            cfg.supportsEnterFallback
              ? `if (${JSON.stringify(sendClicks >= 1)}) {
            const __retryEd = __revComposer();
            if (__retryEd && __revComposerText(__retryEd).length > 0) {
              __retryEd.focus();
              __retryEd.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
              __retryEd.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
              if (!__sentClick) return 'enter';
            }
          }`
              : ''
          }
          if (__sentClick) return 'clicked';
          ${
            cfg.supportsEnterFallback
              ? `const ed = __revComposer();
          if (ed) {
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            ed.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            return 'enter';
          }`
              : ''
          }
          return 'wait';
        `,
          tabId
        );
        let effectiveRes = res;
        if (res && typeof res === 'object' && res.action === 'need_human_click') {
          const tab = this.tabManager.getTab(tabId);
          const x = Math.round(res.x);
          const y = Math.round(res.y);
          tab.webContents.sendInputEvent({ type: 'mouseMove', x: Math.max(1, x - 6), y: Math.max(1, y - 4) });
          await delay(30 + Math.floor(Math.random() * 40));
          tab.webContents.sendInputEvent({ type: 'mouseMove', x, y });
          await delay(25 + Math.floor(Math.random() * 35));
          tab.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
          await delay(40 + Math.floor(Math.random() * 50));
          tab.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          effectiveRes = 'clicked';
        }
        if (effectiveRes === 'modal') {
          await delay(800);
          const stillHasDraft = await this.tabManager.evaluate(
            `${composerJs(cfg)} const ed = __revComposer(); return Boolean(ed && __revComposerText(ed).length > 0);`,
            tabId
          );
          if (!stillHasDraft) return 'modal_sent';
          continue;
        }
        if (effectiveRes === 'capacity') return 'capacity';
        if (effectiveRes === 'clicked' || effectiveRes === 'enter') {
          sendClicks += 1;
          if (cfg.hasAgeModal) {
            await delay(500);
            const modalRes = await this.tabManager.evaluate(
              `${ageModalJs(cfg)} return __revDismissAgeModal() ? 'modal' : 'none';`,
              tabId
            );
            if (modalRes === 'modal') {
              await delay(800);
            }
          }
          // Confirm the send took effect without spamming extra clicks while SPA settles.
          const confirmUntil = Math.min(deadline, Date.now() + 4500);
          while (Date.now() < confirmUntil) {
            await delay(500);
            try {
              const state = await this.tabManager.evaluate(verifyJs, tabId);
              if (confirmed(state)) {
                if (state.queued) {
                  await this.tabManager.evaluate(resumeQueueJs, tabId).catch(() => false);
                }
                return effectiveRes;
              }
            } catch {
              // Navigation may invalidate the execution context; keep polling.
            }
          }
          continue;
        }
        await delay(250);
      } catch {
        await delay(250);
      }
    }
    // Final check: the composer may have emptied / the prompt may have rendered right at the deadline.
    try {
      const state = await this.tabManager.evaluate(verifyJs, tabId);
      if (confirmed(state)) {
        if (state.queued) {
          await this.tabManager.evaluate(resumeQueueJs, tabId).catch(() => false);
        }
        return 'clicked';
      }
    } catch {}
    return 'failed';
  }

  // Qwen's SPA does not create a chat session on a bare "/" load, and its Send handler returns
  // silently while no session exists (URL stays "/", no request, draft untouched). Clicking
  // "New Chat" initializes the session client-side (URL stays "/" until the first send).
  async _ensureQwenSession(tabId) {
    try {
      const prepared = await this.tabManager.evaluate(
        `
        const path = location.pathname;
        const isTempRoute = /^\\/c\\/(new-chat|new-branch|guest|local)\\/?$/i.test(path);
        if (/^\\/c\\/[^/]+/i.test(path) && !isTempRoute) return 'existing';
        const btn =
          document.querySelector('.new-chat') ||
          document.querySelector('.sidebar-entry-fixed-list__item[aria-label="New Chat" i]') ||
          [...document.querySelectorAll('[role="button"], .sidebar-entry-fixed-list__item')].find(
            (el) => /^new chat$/i.test((el.getAttribute('aria-label') || el.innerText || '').trim())
          );
        if (!btn) return 'missing';
        btn.click();
        return 'clicked';
        `,
        tabId
      );
      if (prepared === 'clicked') await delay(800);
      return prepared;
    } catch {
      return 'error';
    }
  }

  // Ensures the provider tab can actually submit: some SPAs (e.g. z.ai) boot with an A/B preview model
  // that is unavailable for the session, leaving the Send button permanently disabled.
  async _ensureProviderReady(tabId, cfg, { excludeModel = '' } = {}) {
    if (!cfg?.modelSelector) return null;
    try {
      const state = await this.tabManager.evaluate(
        `
        const sel = document.querySelector(${JSON.stringify(cfg.modelSelector)});
        const text = sel ? (sel.innerText || '').trim() : '';
        const id = sel ? String(sel.id || '') : '';
        const blockedRe = new RegExp(${JSON.stringify(cfg.blockedModelRe || '')}, 'i');
        const blocked = !sel ? false : blockedRe.test(text) || blockedRe.test(id);
        let capacity = false;
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find((d) =>
          new RegExp(${JSON.stringify(cfg.capacityRe || '')}, 'i').test(d.innerText || '')
        );
        if (dlg) {
          capacity = true;
          const cancel = [...dlg.querySelectorAll('button')].find((b) => /cancel|close|đóng|hủy/i.test((b.innerText || '').trim()));
          if (cancel) cancel.click();
        }
        return { hasSelector: Boolean(sel), text, id, blocked, capacity };
      `,
        tabId
      );
      if (!state?.hasSelector) return null;
      const currentRe = new RegExp(cfg.blockedModelRe || '', 'i');
      let needSwitch = state.blocked;
      if (state.capacity) {
        // Model is at capacity: fall through to the next fallback model instead of retrying the same one
        excludeModel = state.text;
        needSwitch = true;
      }
      if (!needSwitch) return { switched: false, model: state.text };
      if (currentRe.test(state.text) || currentRe.test(state.id)) excludeModel = state.text;
      const picked = await this._pickFallbackModel(tabId, cfg, excludeModel);
      return { switched: Boolean(picked), model: picked || state.text };
    } catch {
      return null;
    }
  }

  async _pickFallbackModel(tabId, cfg, excludeModel = '') {
    const fallbacks = Array.isArray(cfg.modelFallbacks) ? cfg.modelFallbacks : [];
    if (!fallbacks.length) return '';
    // Radix-style select triggers open on pointerdown, so emit the full pointer/mouse sequence.
    const opened = await this.tabManager.evaluate(
      `
      const sel = document.querySelector(${JSON.stringify(cfg.modelSelector)});
      if (!sel) return false;
      const r = sel.getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1, detail: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      sel.dispatchEvent(new PointerEvent('pointerdown', o));
      sel.dispatchEvent(new PointerEvent('pointerup', o));
      sel.dispatchEvent(new MouseEvent('mousedown', o));
      sel.dispatchEvent(new MouseEvent('mouseup', o));
      sel.dispatchEvent(new MouseEvent('click', o));
      return true;
    `,
      tabId
    );
    if (!opened) return '';
    await delay(600);
    const excluded = String(excludeModel || '').toLowerCase();
    const wanted = fallbacks.filter((m) => !excluded.includes(String(m).toLowerCase()));
    const picked = await this.tabManager.evaluate(
      `
      const menu = document.querySelector('[role="menu"], [role="listbox"], [role="dialog"]');
      if (!menu) return '';
      for (const name of ${JSON.stringify(wanted)}) {
        const el = [...menu.querySelectorAll('*')].find((e) => (e.textContent || '').trim() === name);
        if (el) {
          (el.closest('button, [role="menuitem"], [role="option"], li') || el).click();
          return name;
        }
      }
      return '';
    `,
      tabId
    );
    await delay(400);
    await this.tabManager
      .evaluate(
        `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })); return true;`,
        tabId
      )
      .catch(() => {});
    return picked || '';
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

      const cfg = getProvider(this._getTabProvider(tabId));
      await this._ensureProviderReady(tabId, cfg);
      if (cfg.id === 'qwen') {
        await this._ensureQwenSession(tabId);
      }
      const normalizedPrompt = ensureMasterAgentPrefix(promptText, cfg);
      const ok = await this.tabManager.evaluate(
        `
        ${composerJs(cfg)}
        const ed = __revComposer();
        if (!ed) return false;
        const existingText = __revComposerText(ed);
        const isOnlyAutoPrefix =
          existingText.length > 0 &&
          ${cfg.requiresMcpMention ? `new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(existingText)` : 'false'};
        if (existingText.length > 0 && !isOnlyAutoPrefix) return false;
        return __revSetComposer(ed, ${JSON.stringify(normalizedPrompt)});
      `,
        tabId
      );
      if (!ok) {
        safeLog('warn', '[REV Swarm Wake] failed to populate master composer', { tabId });
        return false;
      }
      await delay(350);
      const waitUntil = Date.now() + 3000;
      let sent = 'failed';
      while (Date.now() < waitUntil && sent === 'failed') {
        sent = await this._sendPromptNow(tabId, cfg, normalizedPrompt);
        if (sent === 'failed') await delay(200);
      }
      if (sent === 'capacity') {
        const retryPrep = await this._ensureProviderReady(tabId, cfg);
        if (retryPrep?.switched) {
          const refilled = await this.tabManager.evaluate(
            `
            ${composerJs(cfg)}
            const ed = __revComposer();
            if (!ed) return false;
            return __revSetComposer(ed, ${JSON.stringify(normalizedPrompt)});
            `,
            tabId
          );
          if (refilled) {
            await delay(300);
            sent = await this._sendPromptNow(tabId, cfg, normalizedPrompt);
          }
        }
      }
      if (sent === 'failed' || sent === 'capacity') {
        safeLog('warn', '[REV Swarm Wake] failed to click Send or press Enter on master tab', { tabId, reason: sent });
        return false;
      }
      this._lastWakeAt = Date.now();
      safeLog('log', '[REV Swarm Wake] sent wake prompt to master tab', { tabId, via: sent });
      return true;
    } catch (err) {
      safeLog('error', '[REV Swarm Wake] error', { tabId, error: err?.message || String(err) });
      return false;
    }
  }

  async _markTabAsSubAgent(tabId, agentRole = 'subagent') {
    if (!tabId) return;
    try {
      const cfg = getProvider(this._getTabProvider(tabId));
      const normalizedRole = String(agentRole || 'subagent').trim() || 'subagent';
      const prefixCleanupJs = cfg.requiresMcpMention
        ? `
          const cur = __revComposerText(composer);
          const isAuto = !cur || new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(cur);
          let next = null;
          if (isAuto) {
            next = '';
          } else {
            const stripped = cur
              .replace(/^(?:\\s*(?:role:\\s*(?:master\\s*agent|agent\\s*tổng)\\s*|\\[(?:master\\s*agent|agent\\s*tổng)\\]\\s*))+/i, '')
              .trim();
            if (stripped !== cur) next = stripped;
          }
          if (next !== null && next !== cur) {
            __revSetComposer(composer, next);
          }
        `
        : '';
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
        ${composerJs(cfg)}
        const composer = __revComposer();
        if (composer) {
          ${prefixCleanupJs}
          const host = composer.closest(${JSON.stringify(cfg.composerHostSelector)}) || composer.parentElement;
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
      const cfg = getProvider(this._getTabProvider(tabId));
      const resolvedHasSub =
        typeof hasSubAgent === 'boolean'
          ? hasSubAgent
          : [...this.agents.values()].some((a) => a.tabId && a.status !== 'closed');
      const modeInstruction = resolvedHasSub
        ? 'Yêu cầu sử dụng subagent để làm việc: khi có subagent thì bắt buộc giao việc cho subagent qua agent_assign, tuyệt đối không tự làm việc trực tiếp.'
        : 'Chế độ tự làm (chưa có subagent).';
      const masterPrefixJs = cfg.requiresMcpMention
        ? `
          const rawNow = __revComposerText(composer);
          const isAutoManaged =
            !rawNow || new RegExp(${JSON.stringify(AUTO_PREFIX_RE_SOURCE)}, 'i').test(rawNow);
          const targetPrefix = '[Master Agent] ' + ${JSON.stringify(modeInstruction)} + ' @Rev Unified';
          if (isAutoManaged && rawNow !== targetPrefix) {
            __revSetComposer(composer, targetPrefix);
          }
        `
        : '';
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
        ${composerJs(cfg)}
        const composer = __revComposer();
        if (composer) {
          const host = composer.closest(${JSON.stringify(cfg.composerHostSelector)}) || composer.parentElement;
          if (host && host.parentElement && !host.parentElement.querySelector('[data-rev-master-badge="1"]')) {
            const badge = document.createElement('div');
            badge.setAttribute('data-rev-master-badge', '1');
            badge.textContent = 'Role: Master Agent [Master Agent]';
            badge.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;padding:2px 8px;margin:0 0 6px 4px;border-radius:999px;background:rgba(26,115,232,0.16);color:#1a73e8;border:1px solid rgba(26,115,232,0.35);pointer-events:none;z-index:20;';
            host.parentElement.insertBefore(badge, host);
          }
          ${masterPrefixJs}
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
      tabs.find((t) => this._detectProviderFromUrl(t.url) && t.active) ||
      tabs.find((t) => t.active) ||
      tabs.find((t) => this._detectProviderFromUrl(t.url)) ||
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
      tabs.find((t) => this._detectProviderFromUrl(t.url) && t.active)?.id ||
      tabs.find((t) => t.active)?.id ||
      tabs.find((t) => this._detectProviderFromUrl(t.url))?.id ||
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
    const tabs = allTabs.filter((t) => Boolean(this._detectProviderFromUrl(t.url)));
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
      (t) => Boolean(this._detectProviderFromUrl(t.url)) && !subTabIds.has(t.id)
    );
    const geminiCandidates = candidates.filter((t) => String(t.url || '').startsWith('https://gemini.google.com/'));
    const activeGemini = geminiCandidates.find((t) => t.active);
    const active = candidates.find((t) => t.active);
    return (activeGemini || geminiCandidates[0] || active || candidates[0])?.id || null;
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
    return Boolean(this._detectProviderFromUrl(tab.url)) && !subTabIds.has(tab.id);
  }

  async _clickAlwaysAllowInTab(tabId) {
    const cfg = getProvider(this._getTabProvider(tabId));
    if (!cfg.hasPermissionBanner) return { clicked: false };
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
    const tabs = this.tabManager
      .listTabs()
      .filter((t) => String(t.url || '').startsWith('https://gemini.google.com/'));
    for (const tab of tabs) {
      try {
        if (/^https:\/\/gemini\.google\.com\/devmode/i.test(String(tab.url || ''))) {
          await this._autoPickDevModeApp(tab.id).catch(() => {});
        }
        await this._clickAlwaysAllowInTab(tab.id);
      } catch {
        /* ignore tab mid-navigation */
      }
    }
  }

  async _tickSoloHostGoal() {
    // When sub-agents are active, do NOT self-review Solo Host — wait for sub-agent reports instead.
    if (this.agents.size > 0) return { acted: false, reason: 'subagents_active' };

    const masterTabId = this._resolveMasterTabId();
    if (!masterTabId) return { acted: false, reason: 'no_master' };

    const openGoals = [...this.goals.values()].filter((g) => {
      if (!g || ['passed', 'blocked', 'failed'].includes(g.phase)) return false;
      const assigned = String(g.assignedAgent || '').toLowerCase();
      return !assigned || ['master', 'host', 'coordinator', 'solo'].includes(assigned);
    });
    if (!openGoals.length) return { acted: false, reason: 'no_solo_goal' };

    const busyMaster = await this._isTabBusyOrTyping(masterTabId);
    if (busyMaster) return { acted: false, reason: 'master_busy' };

    const goal = openGoals[openGoals.length - 1];
    const providerCfg = getProvider(this._getTabProvider(masterTabId));
    const snap = await this.tabManager.evaluate(
      `
      ${responseJs(providerCfg)}
      const responses = __revResponses();
      return {
        count: responses.length,
        lastText: responses.length ? __revExtract(responses[responses.length - 1]) : '',
      };
      `,
      masterTabId
    ).catch(() => null);

    if (!snap || !snap.count || !String(snap.lastText || '').trim()) {
      return { acted: false, reason: 'no_response' };
    }
    const lastText = String(snap.lastText).trim();
    const fingerprint = `${snap.count}:${lastText.length}:${lastText.slice(-160)}`;
    if (goal._lastSoloAuditFingerprint === fingerprint) {
      return { acted: false, reason: 'already_audited' };
    }
    if (goal._lastSoloRetryAt && Date.now() - goal._lastSoloRetryAt < 5000) {
      return { acted: false, reason: 'retry_backoff' };
    }

    const audit = auditSoloHostResponse(lastText, goal);
    if (audit.ok) {
      goal._lastSoloAuditFingerprint = fingerprint;
      goal._lastSoloRetryAt = null;
      return { acted: false, reason: 'audit_ok' };
    }

    const used = Number(goal._soloNudgeRounds || 0);
    const maxR = Math.max(1, Number(goal.maxRounds) || 5);
    if (used >= maxR) {
      goal._lastSoloAuditFingerprint = fingerprint;
      goal._lastSoloRetryAt = null;
      goal.phase = 'blocked';
      goal.blockedReason = `Solo Host reached max strict-audit rounds (${maxR}): ${audit.reasons.join(' | ')}`;
      goal.revision += 1;
      goal.updatedAt = new Date().toISOString();
      this._saveGoalsToDisk();
      this.postBoardMessage({
        from: 'coordinator',
        to: 'user',
        taskId: goal.id,
        type: 'solo_audit_blocked',
        status: 'blocked',
        text: goal.blockedReason,
      });
      return { acted: true, action: 'blocked', goalId: goal.id };
    }

    const nextRound = used + 1;
    const prompt = buildSoloHostStrictAuditPrompt(goal, audit.reasons, nextRound, maxR);
    const sent = await this._sendWakeToMasterTab(masterTabId, prompt);
    if (!sent) {
      // Do NOT lock fingerprint or burn a round if sending failed (cooldown, busy, draft, transient DOM error) — retry on next tick after backoff
      goal._lastSoloRetryAt = Date.now();
      return { acted: false, action: 'retry_later', sent: false, round: used, goalId: goal.id, reasons: audit.reasons };
    }

    goal._lastSoloAuditFingerprint = fingerprint;
    goal._lastSoloRetryAt = null;
    goal._soloReviewPromptSent = true;
    goal._soloNudgeRounds = nextRound;
    goal.updatedAt = new Date().toISOString();
    this._saveGoalsToDisk();
    this.postBoardMessage({
      from: 'coordinator',
      to: 'master',
      taskId: goal.id,
      type: 'solo_audit_reject',
      status: 'retrying',
      text: `Strict audit round ${goal._soloNudgeRounds}/${maxR} (sent=${sent}): ${audit.reasons.join(' | ')}`,
    });
    return { acted: true, action: 'nudged', sent, round: goal._soloNudgeRounds, goalId: goal.id, reasons: audit.reasons };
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

      // 1b. Immediately sync active swarm tasks with finalized MCP goals (PASS / BLOCKED)
      await this._syncActiveSwarmTasksWithGoals({ autoDispatch: true });

      // 1c. Strict Solo Host Goal Enforcer (anti-shortcut, anti-fake-done, auto-continue across tool-call limits)
      await this._tickSoloHostGoal();

      if (!this.loopConfig.enabled) return;

      // 2. Retry any pending REV Browser master wake prompt if master tab is now idle & not typing.
      //    Entries are never dropped silently: when retries are exhausted the report stays in
      //    pendingMasterEvents (visible via queuedMasterEvents / extension) and a warning is logged.
      const nowMs = Date.now();
      const masterTabId = this._resolveMasterTabId();
      if (masterTabId && this.pendingRevWakePrompts.length > 0 && nowMs - this._lastWakeAt > 3500) {
        const entry = this.pendingRevWakePrompts[0];
        const nextPrompt = typeof entry === 'string' ? entry : entry.prompt;
        const busyMaster = await this._isTabBusyOrTyping(masterTabId);
        if (!busyMaster) {
          if (typeof entry === 'object' && entry) entry.attempts = (entry.attempts || 0) + 1;
          const sent = await this._sendWakeToMasterTab(masterTabId, nextPrompt);
          if (sent) {
            this.pendingRevWakePrompts.shift();
            // Delivered through the REV master tab -> remove the duplicate event the extension would replay
            this._dropMasterEventForPrompt(nextPrompt, entry?.eventId || null);
            safeLog('log', `[REV Swarm] Auto-woke Master tab (${masterTabId})!`);
          } else if (typeof entry === 'object' && entry) {
            entry.lastAttemptAt = Date.now();
            const ageMs = Date.now() - (entry.createdAt || Date.now());
            const MAX_WAKE_ATTEMPTS = 20;
            const MAX_WAKE_AGE_MS = 10 * 60 * 1000;
            if (entry.attempts >= MAX_WAKE_ATTEMPTS || ageMs > MAX_WAKE_AGE_MS) {
              this.pendingRevWakePrompts.shift();
              if (!this.pendingMasterEvents.some((e) => e && e.prompt === nextPrompt)) {
                this._pushMasterEvent({
                  masterTabId,
                  agents: entry.agents || [],
                  prompt: nextPrompt,
                  eventId: entry.eventId || null,
                });
              }
              safeLog(
                'warn',
                `[REV Swarm] Master wake deferred after ${entry.attempts} attempts (${Math.round(ageMs / 1000)}s); report kept queued in pendingMasterEvents (agents: ${(entry.agents || []).join(', ') || 'unknown'}).`
              );
            }
          }
        }
      }

      if (this.agents.size === 0) return;

      const completedNow = [];
      for (const agent of this.agents.values()) {
        const isActive = agent.status === 'working' || agent.status === 'waiting_permission';
        const preKey = `${agent.turns}:${agent._completionSeq || 0}`;
        // Also report agents that already transitioned to done/error (e.g. via status()) before this tick
        const alreadyReportedThisAssign = Boolean(agent.assignedAt && agent._reportedAssignId === agent.assignedAt);
        const isUnreportedDone = agent.status === 'done' && agent.turns > 0 && !alreadyReportedThisAssign && agent._notifiedKey !== preKey;
        const isUnreportedError = agent.status === 'error' && agent.turns > 0 && !alreadyReportedThisAssign && agent._notifiedKey !== preKey;
        if (!isActive && !isUnreportedError && !isUnreportedDone) continue;
        const info = isActive ? await this._inspectAgent(agent) : this._serialize(agent, null);
        if (info.status === 'waiting_permission' && this.loopConfig.autoApprove) {
          await this.approve({ name: agent.name, always: true }).catch(() => { });
          continue;
        }
        const turnKey = `${agent.turns}:${agent._completionSeq || 0}`;
        if ((info.status === 'done' || info.status === 'error') && !agent._codeModeBusy && !alreadyReportedThisAssign && agent._notifiedKey !== turnKey) {
          agent._notifiedKey = turnKey;
          agent._notifiedTurn = agent.turns;
          agent._reportedAssignId = agent.assignedAt || turnKey;
          this._attachEvidenceToActiveGoals(info, agent.lastResponse || '');
          let skipMasterWake = false;
          if (agent.activeTaskId && this.swarmTasks.has(agent.activeTaskId)) {
            const taskId = agent.activeTaskId;
            try {
              const submitRes = await this.submitTaskResult({
                taskId,
                text: agent.lastResponse || '',
                isError: info.status === 'error',
                errorText: agent.lastError || '',
                autoDispatch: true,
              });
              if (submitRes?.action === 'retrying') {
                // Keep activeTaskId so the auto-nudged round continues to be tracked
                agent.activeTaskId = taskId;
                skipMasterWake = true;
              } else {
                agent.activeTaskId = null;
              }
            } catch (err) {
              safeLog('warn', `[REV Swarm] submitTaskResult failed for "${taskId}":`, err?.message || String(err));
              agent.activeTaskId = null;
            }
          }
          if (!skipMasterWake) {
            completedNow.push(info);
          }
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
            // Delivered via chat; drop any matching queued event so the extension does not replay it
            this._dropMasterEventForPrompt(wakePrompt);
            safeLog('log', `[REV Swarm] Auto-woke Master tab (${masterTabId}) immediately!`);
            return;
          }
          const reportAgents = completedNow.map((a) => a.name);
          const eventId = this._pushMasterEvent({
            masterTabId,
            agents: reportAgents,
            prompt: wakePrompt,
          });
          this.pendingRevWakePrompts.push({
            eventId,
            prompt: wakePrompt,
            agents: reportAgents,
            createdAt: Date.now(),
            attempts: 0,
          });
          while (this.pendingRevWakePrompts.length > 25) {
            const dropped = this.pendingRevWakePrompts.shift();
            safeLog(
              'warn',
              `[REV Swarm] pendingRevWakePrompts overflow (>25); oldest report kept in pendingMasterEvents only (agents: ${(dropped?.agents || []).join(', ') || 'unknown'}).`
            );
          }
          return;
        }

        this._pushMasterEvent({
          masterTabId: null,
          agents: completedNow.map((a) => a.name),
          prompt: wakePrompt,
        });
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

  async _autoPickDevModeApp(tabId) {
    try {
      const target = await this.tabManager.evaluate(
        `
        const dlg = document.querySelector('dev-mode-app-picker-dialog');
        if (!dlg) return null;
        const candidates = [...dlg.querySelectorAll('button.app-row, button[role="option"], [role="option"], mat-list-item, [role="button"], button, .app-item, div[tabindex]')];
        const isActionBtn = (el) => /^(cancel|create\\s+new|close)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim());
        const getLabel = (el) => (el.querySelector('.app-title')?.textContent || el.getAttribute('aria-label') || el.innerText || '').trim();
        const match =
          candidates.find((el) => !isActionBtn(el) && /rev\\s*(unified|agent\\s*ide)/i.test(getLabel(el))) ||
          candidates.find((el) => !isActionBtn(el) && /\\brev\\b/i.test(getLabel(el)));
        if (!match) return null;
        match.scrollIntoView({ block: 'center', inline: 'center' });
        const r = match.getBoundingClientRect();
        return {
          title: getLabel(match),
          hasBox: Boolean(r && r.width > 0 && r.height > 0),
          x: r ? r.left + r.width * (0.35 + Math.random() * 0.3) : 0,
          y: r ? r.top + r.height * (0.35 + Math.random() * 0.3) : 0,
        };
        `,
        tabId
      );
      if (!target) return null;
      const win = this.tabManager.mainWindow;
      const canHumanClick = Boolean(
        target.hasBox &&
          tabId === this.tabManager.activeTabId &&
          win &&
          !win.isDestroyed() &&
          !win.isMinimized() &&
          win.isVisible()
      );
      if (canHumanClick) {
        const tab = this.tabManager.getTab(tabId);
        const x = Math.round(target.x);
        const y = Math.round(target.y);
        tab.webContents.sendInputEvent({ type: 'mouseMove', x: Math.max(1, x - 5), y: Math.max(1, y - 4) });
        await delay(30 + Math.floor(Math.random() * 35));
        tab.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        await delay(25 + Math.floor(Math.random() * 30));
        tab.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        await delay(35 + Math.floor(Math.random() * 45));
        tab.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      } else {
        await this.tabManager.evaluate(
          `
          const dlg = document.querySelector('dev-mode-app-picker-dialog');
          if (!dlg) return false;
          const candidates = [...dlg.querySelectorAll('button.app-row, button[role="option"], [role="option"], mat-list-item, [role="button"], button, .app-item, div[tabindex]')];
          const isActionBtn = (el) => /^(cancel|create\\s+new|close)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim());
          const getLabel = (el) => (el.querySelector('.app-title')?.textContent || el.getAttribute('aria-label') || el.innerText || '').trim();
          const match = candidates.find((el) => !isActionBtn(el) && /rev\\s*(unified|agent\\s*ide)/i.test(getLabel(el))) || candidates.find((el) => !isActionBtn(el) && /\\brev\\b/i.test(getLabel(el)));
          if (match) { match.click(); return true; }
          return false;
          `,
          tabId
        );
      }
      safeLog('log', `[REV Swarm] Auto-selected Gemini DevMode app "${target.title}" on ${tabId}`);
      return target.title;
    } catch {
      return null;
    }
  }

  async _extractCodeModeBlocks(tabId, pCfg, rawText) {
    const inline = extractRevCodeBlocks(rawText);
    if (inline.length > 0) return inline;

    try {
      const domBlocks = await this.tabManager.evaluate(
        `
        ${responseJs(pCfg)}
        const responses = __revResponses();
        const last = responses[responses.length - 1];
        if (!last) return [];
        const pres = [...last.querySelectorAll('pre')];
        const out = [];
        for (let i = 0; i < pres.length; i++) {
          const p = pres[i];
          const headerText = (p.querySelector('[class*="header"], [class*="lang"]')?.innerText || '').trim();
          const bodyCls = p.querySelector('[class*="rev-code"], [class*="rev_code"]')?.className || '';
          const codeEl = p.querySelector('code');
          const codeCls = codeEl?.className || '';
          const isRevCode = /rev[-_]?code/i.test(headerText + ' ' + bodyCls + ' ' + codeCls);
          if (!isRevCode) continue;
          const isVirtualized = p.classList.contains('qwen-markdown-code') || Boolean(p.querySelector('.qwen-markdown-code-editor-viewport, .cm-editor'));
          const copyBtn = p.querySelector('button[aria-label*="copy" i], [class*="copy"]');
          out.push({
            index: i,
            isVirtualized,
            hasCopyBtn: Boolean(copyBtn),
            rawCode: !isVirtualized && codeEl ? (codeEl.innerText || codeEl.textContent || '') : '',
          });
        }
        return out;
        `,
        tabId
      );

      if (!Array.isArray(domBlocks) || domBlocks.length === 0) return [];
      const collected = [];
      for (const blk of domBlocks) {
        if (blk.rawCode && blk.rawCode.trim()) {
          collected.push(blk.rawCode.trim());
          continue;
        }
        let gotCode = '';
        if (blk.hasCopyBtn && electronClipboard) {
          const prevTabId = this.tabManager.activeTabId;
          const needSwitch = prevTabId && prevTabId !== tabId;
          const sentinel = `__REV_CLIP_${Date.now()}_${Math.random()}__`;
          const prevClip = electronClipboard.readText();
          electronClipboard.writeText(sentinel);
          try {
            if (needSwitch) {
              this.tabManager.switchTab(tabId);
              await delay(150);
            }
            const clicked = await this.tabManager.evaluate(
              `
              ${responseJs(pCfg)}
              const responses = __revResponses();
              const last = responses[responses.length - 1];
              const pres = last ? [...last.querySelectorAll('pre')] : [];
              const p = pres[${blk.index}];
              const copyBtn = p ? p.querySelector('button[aria-label*="copy" i], [class*="copy"]') : null;
              if (copyBtn) { copyBtn.click(); return true; }
              return false;
              `,
              tabId
            );
            if (clicked) {
              await delay(220);
              const copied = electronClipboard.readText();
              if (copied && copied !== sentinel && !/^\s*\d+(?:\s+\d+)*\s*$/.test(copied)) {
                gotCode = copied.trim();
              }
            }
          } finally {
            if (needSwitch && prevTabId && this.tabManager.tabs?.has(prevTabId)) {
              try { this.tabManager.switchTab(prevTabId); } catch {}
            }
            try { electronClipboard.writeText(prevClip); } catch {}
          }
        }
        if (!gotCode) {
          const fallbackText = await this.tabManager.evaluate(
            `
            ${responseJs(pCfg)}
            const responses = __revResponses();
            const last = responses[responses.length - 1];
            const pres = last ? [...last.querySelectorAll('pre')] : [];
            const p = pres[${blk.index}];
            if (!p) return '';
            const body = p.querySelector('.qwen-markdown-code-body, code') || p;
            return (body.innerText || body.textContent || '');
            `,
            tabId
          );
          const cleaned = String(fallbackText || '')
            .replace(/\u00a0/g, ' ')
            .split(/\r?\n/)
            .filter((ln) => !/^\s*(?:rev[-_]?code|\d+)\s*$/i.test(ln))
            .join('\n')
            .trim();
          if (cleaned) gotCode = cleaned;
        }
        if (gotCode) collected.push(gotCode);
      }
      return collected;
    } catch {
      return [];
    }
  }

  async _waitForComposer(tabId, timeoutMs = 20000) {
    const cfg = getProvider(this._getTabProvider(tabId));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (cfg.requiresMcpMention) {
          const pickedApp = await this._autoPickDevModeApp(tabId);
          if (pickedApp) {
            await delay(600);
          }
        }

        const ok = await this.tabManager.evaluate(
          `
          ${cfg.hasAgeModal ? ageModalJs(cfg) : ''}
          ${cfg.hasAgeModal ? 'if (__revDismissAgeModal()) return false;' : ''}
          const pickerOpen = ${cfg.requiresMcpMention ? "Boolean(document.querySelector('dev-mode-app-picker-dialog'))" : 'false'};
          return !pickerOpen && Boolean(document.querySelector(${JSON.stringify(cfg.composerSelector)}));
          `,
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
    if (this._getTabProvider(tabId) !== 'gemini') return null;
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

  _findAgentByTab(tabId, exceptName = null) {
    if (!tabId) return null;
    for (const [agentName, agent] of this.agents.entries()) {
      if (!agent || agent.status === 'closed' || agentName === exceptName) continue;
      if (agent.tabId === tabId) return agent;
    }
    return null;
  }

  async spawn({ name, role = 'general', systemPrompt = '', activate = false, reuseRole = false, adoptTabId = null, maxAgents, provider = null, workspaceDir = null, codeMode = undefined } = {}) {
    const id = this._normalizeName(name);
    if (provider !== undefined && provider !== null && String(provider).trim() !== '') {
      getProvider(provider); // validate early, throws on unsupported provider
    }
    const liveTabs = this.tabManager.listTabs();
    const liveTabIds = new Set(liveTabs.map((t) => t.id));

    // Prune closed/missing tabs from active agents map
    for (const [k, existing] of this.agents.entries()) {
      if (!liveTabIds.has(existing.tabId)) {
        this.agents.delete(k);
      }
    }

    // Validate an adopted tab before touching any config or existing agent state
    if (adoptTabId) {
      if (!liveTabIds.has(adoptTabId)) {
        throw new Error(`Tab "${adoptTabId}" does not exist.`);
      }
      const owner = this._findAgentByTab(adoptTabId, id);
      if (owner) {
        throw new Error(`Tab "${adoptTabId}" is already owned by agent "${owner.name}". Close that agent first or choose another tab.`);
      }
      if (this.loopConfig.masterTabId === adoptTabId) {
        this.loopConfig.masterTabId = null;
      }
    }

    if (maxAgents !== undefined && maxAgents !== null && !Number.isNaN(Number(maxAgents))) {
      this.loopConfig.maxAgents = Math.max(1, Math.min(20, Math.floor(Number(maxAgents))));
    }

    const normRequestedRole = String(role || '').trim().toLowerCase();
    if (normRequestedRole === 'master' || normRequestedRole === 'master-agent' || normRequestedRole === 'master_agent') {
      const masterResult = await this.setMasterTab(adoptTabId || this.loopConfig.masterTabId || null);
      return { reused: false, isMaster: true, ...masterResult };
    }

    let providerId = normalizeProviderName(provider);
    if (!providerId && adoptTabId) {
      providerId = this._detectProviderFromUrl(liveTabs.find((t) => t.id === adoptTabId)?.url);
    }
    if (!providerId && this.agents.has(id)) {
      providerId = normalizeProviderName(this.agents.get(id).provider);
    }

    // 1. Reuse exact name if its tab is still open (idempotent spawn)
    if (this.agents.has(id)) {
      const existing = this.agents.get(id);
      if (adoptTabId) {
        existing.tabId = adoptTabId;
      }
      if (providerId) existing.provider = providerId;
      if (role && role !== 'general') existing.role = String(role);
      await this._markTabAsSubAgent(existing.tabId, existing.role || 'subagent');
      await this._syncTabRoleFlags();
      return { reused: true, reason: 'same_name', agent: await this._inspectAgent(existing) };
    }

    // 2. Optional explicit opt-in only: reuse an existing agent with the same specialist role
    const normRole = String(role || 'general').toLowerCase();
    if (reuseRole === true && normRole !== 'general') {
      for (const existing of this.agents.values()) {
        const existingProvider = normalizeProviderName(existing.provider || this._getTabProvider(existing.tabId));
        if (providerId && existingProvider && existingProvider !== providerId) continue;
        if (String(existing.role || '').toLowerCase() === normRole) {
          await this._markTabAsSubAgent(existing.tabId, existing.role || 'subagent');
          await this._syncTabRoleFlags();
          return { reused: true, reason: 'same_role', requestedName: id, agent: await this._inspectAgent(existing) };
        }
      }
    }

    // 3. Enforce maxAgents cap explicitly (never silently return/mutate a different agent)
    const maxCap = Math.max(1, Number(this.loopConfig.maxAgents) || 1);
    if (this.agents.size >= maxCap) {
      const existingNames = [...this.agents.keys()].join(', ');
      throw new Error(
        `Max sub-agents cap reached (${this.agents.size}/${maxCap}: ${existingNames}). ` +
          `Raise the cap with agent_spawn({ name: "${id}", max_agents: ${this.agents.size + 1} }) or agent_loop_control({ max_agents: N }), or reuse an existing agent by its exact name.`
      );
    }

    const providerCfg = getProvider(providerId || 'gemini');
    providerId = providerCfg.id;
    const { preset, roleSource, roleKey } = resolveRolePrompt(role, providerCfg);
    if (roleSource === 'library') {
      safeLog('log', `[REV Swarm] agent "${id}" uses specialist role library: ${roleKey}`);
    }
    const reservedTabIds = new Set(
      [...this.agents.values()]
        .filter((a) => a && a.status !== 'closed' && a.tabId)
        .map((a) => a.tabId)
    );
    if (this.loopConfig.masterTabId) reservedTabIds.add(this.loopConfig.masterTabId);
    let tab = null;
    if (adoptTabId) {
      tab = liveTabs.find((t) => t.id === adoptTabId);
      if (activate) {
        try {
          this.tabManager.switchTab(adoptTabId);
        } catch {
          /* ignore */
        }
      }
    } else if (maxCap === 1) {
      // In single-agent mode, reuse an already open provider tab if one exists instead of opening a new tab
      const existingProviderTab = liveTabs.find(
        (t) => providerCfg.urlMatch.test(String(t.url || '')) && !reservedTabIds.has(t.id)
      );
      if (existingProviderTab) {
        tab = existingProviderTab;
      }
    }
    if (!tab) {
      tab = this.tabManager.createTab(providerCfg.url, { activate: Boolean(activate) });
    }
    const agent = {
      name: id,
      role: String(role || 'general'),
      swarmRole: normalizeSwarmRole(role),
      roleKey,
      roleSource,
      provider: providerId,
      codeMode: codeMode !== undefined ? Boolean(codeMode) : !providerCfg.requiresMcpMention,
      workspaceDir: workspaceDir || null,
      _codeModeRounds: 0,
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
      _inspectErrorSince: 0,
      createdAt: new Date().toISOString(),
    };
    this.agents.set(id, agent);

    const ready = await this._waitForComposer(tab.id, 18000);
    if (ready) {
      const prep = await this._ensureProviderReady(tab.id, providerCfg);
      if (prep?.switched) {
        safeLog('log', `[REV Swarm] ${providerCfg.label} tab ${tab.id} switched unavailable model to "${prep.model}"`);
      }
      if (providerCfg.id === 'qwen') {
        await this._ensureQwenSession(tab.id);
      }
    }
    await this._markTabAsSubAgent(tab.id, agent.role || 'subagent');
    agent.status = ready ? 'idle' : 'error';
    if (!ready) agent.lastError = `${providerCfg.label} composer did not load within 18s`;
    await this._syncTabRoleFlags();

    return { reused: false, agent: await this._inspectAgent(agent) };
  }

  async assign({ name, task, newChat = false, peerMode = false, scope = '', workspaceDir = null, codeMode = undefined } = {}) {
    const id = this._normalizeName(name);
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Agent "${id}" not found. Call agent_spawn first.`);
    if (!task || !String(task).trim()) throw new Error('Task prompt cannot be empty.');
    if (workspaceDir) {
      agent.workspaceDir = workspaceDir;
    } else if (!agent.workspaceDir) {
      const pathMatches = String(task).match(/[A-Za-z]:\\[^\s"'`<>|*?]+/g) || [];
      for (const rawCandidate of pathMatches) {
        const cand = rawCandidate.replace(/[.,;:!?)]+$/, '');
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
            agent.workspaceDir = cand;
            break;
          }
        } catch {}
      }
    }
    if (codeMode !== undefined) agent.codeMode = Boolean(codeMode);
    agent._codeModeRounds = 0;
    agent._codeModeBusy = false;
    agent._reportedAssignId = null;
    const tabInfo = this._getTabOrThrow(agent);

    if (newChat) {
      safeLog('log', `[REV Swarm] Ignored newChat=true on "${id}" (${agent.tabId}) to preserve active chat, /devmode session, and Sub-Agent role.`);
    }

    await this._markTabAsSubAgent(agent.tabId, agent.role || 'subagent');

    const fullPrompt = peerMode ? buildPeerPrompt(agent, task, scope) : buildSubAgentPrompt(agent, task);
    const providerCfg = getProvider(agent.provider || this._getTabProvider(agent.tabId));
    agent.provider = providerCfg.id;

    const prep = await this._ensureProviderReady(agent.tabId, providerCfg);
    if (prep?.switched) {
      safeLog('log', `[REV Swarm] ${providerCfg.label} agent "${id}" switched unavailable model to "${prep.model}"`);
    }
    if (providerCfg.id === 'qwen') {
      await this._ensureQwenSession(agent.tabId);
    }

    const snap = await this.tabManager.evaluate(
      `
      ${responseJs(providerCfg)}
      ${composerJs(providerCfg)}
      ${busyJs(providerCfg)}
      const responses = __revResponses();
      const ed = __revComposer();
      if (!ed) return { err: ${JSON.stringify(providerCfg.label + ' composer not found')} };
      if (__revIsBusy()) {
        return { err: ${JSON.stringify(providerCfg.label + ' tab is currently generating; wait until response completes before sending new prompt')} };
      }
      const beforeCount = responses.length;
      const beforeText = responses.length ? __revExtract(responses[responses.length - 1]) : '';
      const beforeUrl = location.href;
      return { ok: true, beforeCount, beforeText, beforeUrl };
    `,
      agent.tabId
    );

    if (snap?.err) throw new Error(snap.err);
    await this._fillComposer(agent.tabId, providerCfg, fullPrompt);
    await delay(300);

    let sent = await this._sendPromptNow(agent.tabId, providerCfg, task);

    if (sent === 'failed' || sent === 'capacity') {
      // A capacity modal only shows up after Submit, or the model may have been blocked mid-flight:
      // switch to the next fallback model, re-fill the prompt and retry once.
      const retryPrep = await this._ensureProviderReady(agent.tabId, providerCfg);
      if (retryPrep?.switched) {
        safeLog('log', `[REV Swarm] ${providerCfg.label} agent "${id}" switched model to "${retryPrep.model}" after send ${sent}; retrying`);
        const refilled = await this._fillComposer(agent.tabId, providerCfg, fullPrompt);
        if (refilled) {
          await delay(300);
          sent = await this._sendPromptNow(agent.tabId, providerCfg, task);
        }
      }
    }

    if (sent === 'failed' || sent === 'capacity') {
      agent.lastError = `Failed to send prompt in ${providerCfg.label} composer (${sent})`;
      throw new Error(`Failed to send prompt in agent "${id}" tab (${providerCfg.label}).`);
    }

    this.loopConfig.enabled = true;
    agent.status = 'working';
    agent.task = String(task).slice(0, 500);
    agent.assignedAt = new Date().toISOString();
    agent.completedAt = null;
    agent.beforeResponseCount = snap.beforeCount || 0;
    agent.beforeLastText = snap.beforeText || '';
    agent.beforeUrl = snap.beforeUrl || '';
    agent._stableTicks = 0;
    agent._lastCandidateText = '';
    agent._permissionApprovedAt = 0;
    agent._notifiedTurn = null;
    agent._notifiedKey = null;
    agent._inspectErrorSince = 0;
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
    const providerCfg = getProvider(agent.provider || this._getTabProvider(agent.tabId));
    agent.provider = providerCfg.id;
    try {
      dom = await this.tabManager.evaluate(
        `
        ${responseJs(providerCfg)}
        ${busyJs(providerCfg)}
        const responses = __revResponses();
        const busy = __revIsBusy();
        let allowBtn = null;
        ${
          providerCfg.hasPermissionBanner
            ? `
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
        `
            : ''
        }
        // Skip expensive cloneNode + innerText while the model is actively streaming (prevents renderer lag)
        const lastText = !busy && responses.length ? __revExtract(responses[responses.length - 1]) : '';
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
      const errMsg = err?.message || String(err);
      agent.lastError = errMsg;
      const now = Date.now();
      if (!agent._inspectErrorSince) agent._inspectErrorSince = now;
      const failingMs = now - agent._inspectErrorSince;
      // If a running agent's tab stays uninspectable (crashed/frozen renderer/navigation hang),
      // transition it to error instead of leaving it stuck in working forever.
      const INSPECT_STALL_MS = 15000;
      if (
        (agent.status === 'working' || agent.status === 'waiting_permission' || agent.status === 'initializing') &&
        failingMs >= INSPECT_STALL_MS
      ) {
        agent.status = 'error';
        agent.completedAt = new Date().toISOString();
        safeLog(
          'warn',
          `[REV Swarm] Agent "${agent.name}" inspect failed for ${Math.round(failingMs / 1000)}s; marked as error: ${errMsg}`
        );
      }
    }

    if (dom) {
      agent._inspectErrorSince = 0;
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
          (dom.lastText && dom.lastText !== agent.beforeLastText) ||
          Boolean(dom.url && agent.beforeUrl && dom.url !== agent.beforeUrl);
        if (hasNewReply && dom.lastText) {
          const nowMs = Date.now();
          if (dom.lastText === agent._lastCandidateText) {
            agent._stableTicks = (agent._stableTicks || 0) + 1;
            if (!agent._stableSinceMs) agent._stableSinceMs = nowMs;
          } else {
            agent._lastCandidateText = dom.lastText;
            agent._stableTicks = 1;
            agent._stableSinceMs = nowMs;
          }
          const stableMs = nowMs - (agent._stableSinceMs || nowMs);
          const trimmedReply = String(dom.lastText || '').trim();
          const hasExplicitEnd = /\b(?:DONE|BLOCKED)\b\s*$/i.test(trimmedReply);
          const hasClosedCodeFence = /```(?:rev[-_]?code)[\s\S]*?```/i.test(trimmedReply);
          const requiredStableMs = hasExplicitEnd || hasClosedCodeFence ? 2500 : 8500;
          // Require time-based stability so mid-stream pauses are never marked done prematurely
          if (agent._stableTicks >= 2 && stableMs >= requiredStableMs) {
            const pCfg = getProvider(agent.provider || this._getTabProvider(agent.tabId));
            const maxCmRounds = 2;
            const codeBlocks =
              agent.codeMode !== false && !pCfg.requiresMcpMention && (agent._codeModeRounds || 0) < maxCmRounds && !agent._codeModeBusy
                ? await this._extractCodeModeBlocks(agent.tabId, pCfg, dom.lastText)
                : [];
            if (codeBlocks.length > 0) {
              agent._codeModeBusy = true;
              try {
                agent._codeModeRounds = (agent._codeModeRounds || 0) + 1;
                const rootDir = agent.workspaceDir || workspace.paths.root;
                const outputs = [];
                const imagesToPaste = [];
                for (let bi = 0; bi < codeBlocks.length; bi++) {
                  const execRes = await runCodeModeBlock(codeBlocks[bi], {
                    rootDir,
                    tabManager: this.tabManager,
                  });
                  if (Array.isArray(execRes.images) && execRes.images.length > 0) {
                    imagesToPaste.push(...execRes.images);
                  }
                  outputs.push(
                    `[Block #${bi + 1} (${execRes.ok ? 'OK' : 'ERROR'} in ${execRes.durationMs}ms)]\n${execRes.output}`
                  );
                }
                const followUp = [
                  `[REV CODE MODE RESULT - Round ${agent._codeModeRounds}/${maxCmRounds}]`,
                  `Workspace: ${rootDir}`,
                  outputs.join('\n\n'),
                  agent._codeModeRounds >= maxCmRounds
                    ? 'Max Code Mode rounds reached. Summarize your final verified findings NOW without ```rev-code``` and end with DONE.'
                    : 'Continue with another ```rev-code``` block if you need more operations, or summarize your final verified answer without ```rev-code``` and end with DONE.',
                ].join('\n\n');
                await this._fillComposer(agent.tabId, pCfg, followUp);
                for (const img of imagesToPaste.slice(0, 3)) {
                  await this.tabManager.pasteImage({
                    base64: img.base64,
                    mimeType: img.mimeType,
                    tabId: agent.tabId,
                    selector: pCfg.composerSelector,
                  }).catch(() => {});
                }
                const sentCodeFollowup = await this._sendPromptNow(agent.tabId, pCfg, followUp);
                if (sentCodeFollowup !== 'failed' && sentCodeFollowup !== 'capacity') {
                  agent.status = 'working';
                  agent.turns += 1;
                  agent.beforeResponseCount = dom.responseCount || 0;
                  agent.beforeLastText = dom.lastText || '';
                  agent._lastCandidateText = '';
                  agent._stableTicks = 0;
                  safeLog('log', `[REV CodeMode] Executed ${codeBlocks.length} block(s) for "${agent.name}" (round ${agent._codeModeRounds}, images: ${imagesToPaste.length}) and dispatched result.`);
                  return this._serialize(agent, dom);
                }
              } catch (cmErr) {
                safeLog('warn', `[REV CodeMode] Follow-up dispatch failed for "${agent.name}": ${cmErr?.message || cmErr}`);
              } finally {
                agent._codeModeBusy = false;
              }
            }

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
      swarmRole: agent.swarmRole || normalizeSwarmRole(agent.role),
      roleSource: agent.roleSource || null,
      specialist: agent.roleKey || null,
      provider: agent.provider || this._getTabProvider(agent.tabId),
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

  listRoles({ query = '', category = '', limit = 0 } = {}) {
    return roleLibrary.listRoles({ query, category, limit });
  }

  // =========================================================================
  // Antigravity-style Coordinator - Worker - Verifier Swarm + Message Board
  // =========================================================================

  postBoardMessage({
    from = 'coordinator',
    to = 'all',
    taskId = null,
    type = 'message',
    status = null,
    contract = null,
    text = '',
  } = {}) {
    this._boardSeq += 1;
    const entry = {
      seq: this._boardSeq,
      ts: new Date().toISOString(),
      from: String(from || 'coordinator').trim(),
      to: String(to || 'all').trim(),
      taskId: taskId ? String(taskId).trim() : null,
      type: String(type || 'message').trim(),
      status: status ? String(status).trim() : null,
      contract: contract && typeof contract === 'object' ? contract : null,
      text: String(text || '').trim(),
    };
    this.board.push(entry);
    if (this.board.length > this._maxBoardEntries) {
      this.board = this.board.slice(-this._maxBoardEntries);
    }
    return entry;
  }

  getBoard({ since = 0, limit = 50 } = {}) {
    const sinceSeq = Math.max(0, Number(since) || 0);
    const maxItems = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    let messages;
    if (sinceSeq > 0) {
      messages = this.board.filter((m) => m.seq > sinceSeq).slice(0, maxItems);
    } else {
      messages = this.board.slice(-maxItems);
    }
    return {
      ok: true,
      seq: this._boardSeq,
      count: messages.length,
      messages,
    };
  }

  clearBoard() {
    this.board = [];
    this._boardSeq = 0;
    return { ok: true, seq: 0, count: 0 };
  }

  detectOwnershipConflicts(ownedFiles, { excludeTaskId = null } = {}) {
    const normalized = normalizeOwnedFiles(ownedFiles);
    if (normalized.length === 0) return [];
    const wanted = new Map(normalized.map((f) => [ownedFileKey(f), f]));
    const conflicts = [];
    for (const task of this.swarmTasks.values()) {
      if (!task || task.id === excludeTaskId) continue;
      if (!SWARM_TASK_ACTIVE_STATUSES.has(task.status)) continue;
      for (const existingFile of normalizeOwnedFiles(task.ownedFiles)) {
        const key = ownedFileKey(existingFile);
        if (wanted.has(key)) {
          conflicts.push({
            file: wanted.get(key),
            conflictingFile: existingFile,
            taskId: task.id,
            title: task.title,
            assignee: task.assignee,
            status: task.status,
          });
        }
      }
    }
    return conflicts;
  }

  getAllOwnershipConflicts() {
    const activeTasks = [...this.swarmTasks.values()].filter((t) => t && SWARM_TASK_ACTIVE_STATUSES.has(t.status));
    const pairs = [];
    for (let i = 0; i < activeTasks.length; i++) {
      const a = activeTasks[i];
      const filesA = new Map(normalizeOwnedFiles(a.ownedFiles).map((f) => [ownedFileKey(f), f]));
      if (filesA.size === 0) continue;
      for (let j = i + 1; j < activeTasks.length; j++) {
        const b = activeTasks[j];
        for (const fB of normalizeOwnedFiles(b.ownedFiles)) {
          const key = ownedFileKey(fB);
          if (filesA.has(key)) {
            pairs.push({
              file: filesA.get(key),
              tasks: [a.id, b.id],
              assignees: [a.assignee, b.assignee],
            });
          }
        }
      }
    }
    return pairs;
  }

  _getSwarmTaskOrThrow(taskId) {
    const id = String(taskId || '').trim();
    const task = id ? this.swarmTasks.get(id) : null;
    if (!task) {
      throw new Error(`Swarm task "${taskId}" not found.`);
    }
    return task;
  }

  _serializeSwarmTask(task) {
    if (!task) return null;
    return {
      ...task,
      ownedFiles: [...(task.ownedFiles || [])],
      dod: Array.isArray(task.dod) ? [...task.dod] : task.dod,
      conflicts: Array.isArray(task.conflicts) ? [...task.conflicts] : [],
      history: Array.isArray(task.history) ? [...task.history] : [],
    };
  }

  _recordTaskHistory(task, event, detail = {}) {
    if (!Array.isArray(task.history)) task.history = [];
    task.history.push({
      ts: new Date().toISOString(),
      event,
      round: task.round,
      status: task.status,
      ...detail,
    });
    if (task.history.length > 50) {
      task.history = task.history.slice(-50);
    }
  }

  async _dispatchTaskPrompt(task, { feedback = '', isVerifier = false, contract = null } = {}) {
    if (isVerifier) {
      const verifierAgent = [...this.agents.values()].find(
        (a) => a && a.status !== 'closed' && (a.swarmRole === 'verifier' || normalizeSwarmRole(a.role) === 'verifier')
      );
      if (!verifierAgent) return { dispatched: false, reason: 'no_verifier_agent' };
      const prompt = buildVerifierPrompt(task, contract || task.lastContract);
      await this.assign({ name: verifierAgent.name, task: prompt });
      verifierAgent.verifyingTaskId = task.id;
      task.status = 'verifying';
      task.updatedAt = new Date().toISOString();
      return { dispatched: true, verifier: verifierAgent.name, tabId: verifierAgent.tabId };
    }

    const assigneeName = task.assignee ? this._normalizeName(task.assignee) : null;
    const workerAgent = assigneeName ? this.agents.get(assigneeName) : null;
    if (!workerAgent || workerAgent.status === 'closed') {
      return { dispatched: false, reason: 'agent_not_spawned' };
    }
    const prompt = buildGoalGatedWorkerPrompt({
      task,
      round: task.round,
      maxRounds: task.maxRounds,
      feedback,
    });
    await this.assign({ name: workerAgent.name, task: prompt });
    workerAgent.activeTaskId = task.id;
    if (task.status === 'pending') task.status = 'in_progress';
    task.updatedAt = new Date().toISOString();
    return { dispatched: true, assignee: workerAgent.name, tabId: workerAgent.tabId };
  }

  async createSwarmTask({
    title = '',
    task = '',
    goal = '',
    dod = '',
    assignee = null,
    role = 'worker',
    ownedFiles = [],
    maxRounds = 3,
    requireVerifier = true,
    autoDispatch = true,
  } = {}) {
    const cleanTitle = String(title || goal || task || '').trim();
    const cleanGoal = String(goal || title || task || '').trim();
    const cleanTask = String(task || goal || title || '').trim();
    if (!cleanTitle && !cleanGoal && !cleanTask) {
      throw new Error('Task requires at least one of title, goal, or task.');
    }
    const normFiles = normalizeOwnedFiles(ownedFiles);
    const conflicts = this.detectOwnershipConflicts(normFiles);
    const warnings = conflicts.map(
      (c) => `Ownership conflict on "${c.file}" with active task ${c.taskId} (${c.assignee || 'unassigned'}, status=${c.status}).`
    );
    const normAssignee = assignee ? String(assignee).trim().toLowerCase() : null;
    const cleanRole = String(role || 'worker').trim() || 'worker';
    const now = new Date().toISOString();
    const id = `task-${crypto.randomUUID().slice(0, 8)}`;

    const record = {
      id,
      title: cleanTitle,
      task: cleanTask,
      goal: cleanGoal,
      dod: Array.isArray(dod)
        ? dod.map((d) => String(d || '').trim()).filter(Boolean)
        : String(dod || '').trim(),
      assignee: normAssignee,
      role: cleanRole,
      swarmRole: normalizeSwarmRole(cleanRole),
      ownedFiles: normFiles,
      maxRounds: clampMaxRounds(maxRounds, 3),
      round: 1,
      status: 'pending',
      requireVerifier: Boolean(requireVerifier),
      selfCheckPassed: false,
      lastContract: null,
      verifyFeedback: null,
      verifiedBy: null,
      conflicts,
      history: [],
      createdAt: now,
      updatedAt: now,
    };
    this._recordTaskHistory(record, 'created', { assignee: normAssignee, ownedFiles: normFiles });
    this.swarmTasks.set(id, record);

    this.postBoardMessage({
      from: 'coordinator',
      to: normAssignee || 'worker',
      taskId: id,
      type: 'task_assigned',
      status: record.status,
      text: `Assigned "${record.title}" (round ${record.round}/${record.maxRounds})${warnings.length ? ` | WARN: ${warnings.join(' ')}` : ''}`,
    });

    let dispatch = { dispatched: false, reason: 'auto_dispatch_disabled' };
    if (autoDispatch && normAssignee) {
      try {
        dispatch = await this._dispatchTaskPrompt(record);
      } catch (err) {
        dispatch = { dispatched: false, reason: err?.message || String(err) };
      }
    }

    return {
      ok: true,
      task: this._serializeSwarmTask(record),
      conflicts,
      warnings,
      dispatch,
    };
  }

  _findLinkedMcpGoal(task) {
    if (!task || !this.goals || this.goals.size === 0) return null;
    if (task.goalId && this.goals.has(task.goalId)) {
      return this.goals.get(task.goalId);
    }
    const assignee = task.assignee ? String(task.assignee).trim().toLowerCase() : '';
    const goalText = String(task.goal || task.title || '').trim().toLowerCase();
    let best = null;
    for (const g of this.goals.values()) {
      if (!g) continue;
      const gAgent = g.assignedAgent ? String(g.assignedAgent).trim().toLowerCase() : '';
      const gObj = String(g.objective || '').trim().toLowerCase();
      const agentMatch = assignee && gAgent && gAgent === assignee;
      const objMatch = goalText && gObj && (gObj === goalText || gObj.includes(goalText) || goalText.includes(gObj));
      if (agentMatch || objMatch) {
        if (!best || String(g.updatedAt || '') > String(best.updatedAt || '')) {
          best = g;
        }
      }
    }
    return best;
  }

  async _syncActiveSwarmTasksWithGoals({ autoDispatch = true } = {}) {
    if (!this.swarmTasks || this.swarmTasks.size === 0) return [];
    const synced = [];
    for (const task of [...this.swarmTasks.values()]) {
      if (!task) continue;
      if (task.status !== 'in_progress' && task.status !== 'retrying') continue;
      const goal = this._findLinkedMcpGoal(task);
      if (!goal) continue;
      const verdict = String(goal.grade?.verdict || '').trim().toUpperCase();
      const goalPassed = goal.phase === 'passed' || verdict === 'PASS';
      const goalBlocked = goal.phase === 'blocked' || verdict === 'BLOCKED';
      if (!goalPassed && !goalBlocked) continue;

      const assigneeName = task.assignee ? String(task.assignee).trim().toLowerCase() : null;
      const agent = assigneeName ? this.agents.get(assigneeName) : null;
      const lastText = String(agent?.lastResponse || '').trim();
      if (agent && agent.status !== 'closed') {
        agent.status = 'done';
        agent.completedAt = new Date().toISOString();
        agent.activeTaskId = null;
      }

      const summaryText = goalPassed
        ? lastText || goal.grade?.feedback || 'MCP goal passed'
        : lastText || goal.blockedReason || goal.grade?.feedback || 'MCP goal blocked';
      try {
        const res = await this.submitTaskResult({
          taskId: task.id,
          text: summaryText,
          autoDispatch: goalPassed ? autoDispatch : false,
        });
        synced.push({ taskId: task.id, action: res?.action || task.status });
      } catch (err) {
        safeLog('warn', `[REV Swarm] _syncActiveSwarmTasksWithGoals failed for "${task.id}":`, err?.message || String(err));
      }
    }
    return synced;
  }

  async submitTaskResult({
    taskId,
    text = '',
    contract = null,
    isError = false,
    errorText = '',
    autoDispatch = true,
  } = {}) {
    const task = this._getSwarmTaskOrThrow(taskId);
    const cleanText = String(text || '').trim();
    const linkedGoal = this._findLinkedMcpGoal(task);
    const goalVerdict = String(linkedGoal?.grade?.verdict || '').trim().toUpperCase();
    const goalPassed = Boolean(linkedGoal && (linkedGoal.phase === 'passed' || goalVerdict === 'PASS'));
    const goalBlocked = Boolean(linkedGoal && (linkedGoal.phase === 'blocked' || goalVerdict === 'BLOCKED'));

    let parsed = parseWorkerContract(contract || cleanText);
    if (!parsed && (goalPassed || goalBlocked)) {
      parsed = {
        status: goalPassed ? 'done' : 'blocked',
        goal: String(linkedGoal.objective || task.goal || task.title || '').trim(),
        self_check_passed: goalPassed,
        round: Number(linkedGoal.roundsStarted) || task.round,
        max_rounds: clampMaxRounds(linkedGoal.maxRounds || task.maxRounds, task.maxRounds),
        files_changed: Array.isArray(task.ownedFiles) ? [...task.ownedFiles] : [],
        summary: cleanText || String(linkedGoal.grade?.feedback || linkedGoal.blockedReason || '').trim(),
        blockers: goalBlocked
          ? [String(linkedGoal.blockedReason || linkedGoal.grade?.feedback || 'MCP goal marked BLOCKED').trim()]
          : [],
        source: 'mcp_goal',
        goalId: linkedGoal.id,
      };
    } else if (goalPassed && parsed && (!parsed.summary && cleanText)) {
      parsed.summary = cleanText;
    }

    const now = new Date().toISOString();

    if (parsed) {
      task.lastContract = parsed;
    }
    if (linkedGoal) {
      task.goalId = linkedGoal.id;
    }

    const passedSelfCheck = Boolean(
      goalPassed || (parsed && parsed.status === 'done' && parsed.self_check_passed === true)
    );
    if (!passedSelfCheck) {
      const transientErr = Boolean(isError || (!goalBlocked && !parsed && !cleanText));
      const errSummary = String(errorText || 'empty response').trim();
      const nudgePrompt = transientErr
        ? `Lượt trước gặp lỗi hoặc trả lời trống (${errSummary}). Hãy kiểm tra lại trạng thái, tiếp tục làm để đạt Goal, và bắt buộc gọi goal_grade(PASS | BLOCKED) khi xong!`
        : 'Bạn đã hoàn thành đúng Goal chưa? Nếu chưa hãy tiếp tục làm. Nếu đã xong hoặc không thể tiếp tục, bắt buộc gọi goal_grade(PASS | BLOCKED) để chốt goal rồi tóm tắt ngắn gọn!';
      const reason = goalBlocked
        ? `MCP goal "${linkedGoal.id}" marked BLOCKED: ${linkedGoal.blockedReason || linkedGoal.grade?.feedback || 'blocked'}`
        : transientErr
          ? `Worker transient error/empty response: ${errSummary}`
          : !parsed
            ? nudgePrompt
            : parsed.status !== 'done'
              ? `Worker reported status="${parsed.status}" (expected "done").${parsed.blockers.length ? ` Blockers: ${parsed.blockers.join('; ')}` : ''}`
              : 'Worker self_check_passed is false.';

      if (!goalBlocked && task.round < task.maxRounds) {
        task.round += 1;
        task.status = 'retrying';
        task.selfCheckPassed = false;
        task.verifyFeedback = reason;
        task.updatedAt = now;
        const histEvent = transientErr || (!parsed && !goalBlocked) ? 'auto_nudge' : 'self_check_rejected';
        this._recordTaskHistory(task, histEvent, { reason, contract: parsed });
        this.postBoardMessage({
          from: 'coordinator',
          to: task.assignee || 'worker',
          taskId: task.id,
          type: histEvent,
          status: task.status,
          contract: parsed,
          text: `${histEvent === 'auto_nudge' ? 'Auto-nudge' : 'Self-check rejected'} -> round ${task.round}/${task.maxRounds}: ${reason}`,
        });
        let dispatch = { dispatched: false, reason: 'auto_dispatch_disabled' };
        if (autoDispatch && task.assignee) {
          try {
            dispatch = await this._dispatchTaskPrompt(task, { feedback: nudgePrompt });
          } catch (err) {
            dispatch = { dispatched: false, reason: err?.message || String(err) };
          }
        }
        return { ok: true, accepted: false, action: 'retrying', reason, task: this._serializeSwarmTask(task), dispatch };
      }

      task.status = 'blocked';
      task.selfCheckPassed = false;
      task.verifyFeedback = reason;
      task.updatedAt = now;
      this._recordTaskHistory(task, goalBlocked ? 'mcp_goal_blocked' : 'blocked_max_rounds', { reason, contract: parsed });
      this.postBoardMessage({
        from: 'coordinator',
        to: 'coordinator',
        taskId: task.id,
        type: 'task_blocked',
        status: task.status,
        contract: parsed,
        text: goalBlocked
          ? reason
          : `Max rounds (${task.maxRounds}) reached: ${reason}`,
      });
      return { ok: true, accepted: false, action: 'blocked', reason, task: this._serializeSwarmTask(task) };
    }

    task.selfCheckPassed = true;
    task.status = 'awaiting_verify';
    task.verifyFeedback = null;
    task.updatedAt = now;
    this._recordTaskHistory(task, 'self_check_passed', { contract: parsed });
    this.postBoardMessage({
      from: task.assignee || 'worker',
      to: task.requireVerifier ? 'verifier' : 'coordinator',
      taskId: task.id,
      type: 'awaiting_verify',
      status: task.status,
      contract: parsed,
      text: parsed.summary || `Worker passed self-check for "${task.title}" (round ${task.round}/${task.maxRounds}).`,
    });

    let verifierDispatch = null;
    if (task.requireVerifier && autoDispatch) {
      try {
        verifierDispatch = await this._dispatchTaskPrompt(task, { isVerifier: true, contract: parsed });
      } catch (err) {
        verifierDispatch = { dispatched: false, reason: err?.message || String(err) };
      }
    }

    return {
      ok: true,
      accepted: true,
      action: 'awaiting_verify',
      task: this._serializeSwarmTask(task),
      verifierDispatch,
    };
  }

  async verifyTask({ taskId, passed, feedback = '', verifier = 'coordinator', autoDispatch = true } = {}) {
    const task = this._getSwarmTaskOrThrow(taskId);
    const isPassed = Boolean(passed);
    const cleanFeedback = String(feedback || '').trim();
    const cleanVerifier = String(verifier || 'coordinator').trim() || 'coordinator';
    const now = new Date().toISOString();

    task.verifiedBy = cleanVerifier;
    task.verifyFeedback = cleanFeedback || null;
    task.updatedAt = now;

    if (isPassed) {
      task.status = 'verified';
      task.selfCheckPassed = true;
      this._recordTaskHistory(task, 'verified', { verifier: cleanVerifier, feedback: cleanFeedback });
      this.postBoardMessage({
        from: cleanVerifier,
        to: 'coordinator',
        taskId: task.id,
        type: 'task_verified',
        status: task.status,
        contract: task.lastContract,
        text: cleanFeedback || `Task "${task.title}" PASSED verification.`,
      });
      return { ok: true, action: 'verified', task: this._serializeSwarmTask(task) };
    }

    const failReason = cleanFeedback || 'Verifier marked task as FAIL.';
    if (task.round < task.maxRounds) {
      task.round += 1;
      task.status = 'retrying';
      task.selfCheckPassed = false;
      this._recordTaskHistory(task, 'verify_failed', { verifier: cleanVerifier, feedback: failReason });
      this.postBoardMessage({
        from: cleanVerifier,
        to: task.assignee || 'worker',
        taskId: task.id,
        type: 'verify_failed',
        status: task.status,
        contract: task.lastContract,
        text: `Verify FAIL -> auto-queue round ${task.round}/${task.maxRounds}: ${failReason}`,
      });
      let dispatch = { dispatched: false, reason: 'auto_dispatch_disabled' };
      if (autoDispatch && task.assignee) {
        try {
          dispatch = await this._dispatchTaskPrompt(task, { feedback: failReason });
        } catch (err) {
          dispatch = { dispatched: false, reason: err?.message || String(err) };
        }
      }
      return { ok: true, action: 'retrying', task: this._serializeSwarmTask(task), dispatch };
    }

    task.status = 'blocked';
    this._recordTaskHistory(task, 'verify_blocked_max_rounds', { verifier: cleanVerifier, feedback: failReason });
    this.postBoardMessage({
      from: cleanVerifier,
      to: 'coordinator',
      taskId: task.id,
      type: 'task_blocked',
      status: task.status,
      contract: task.lastContract,
      text: `Verify FAIL at max rounds (${task.maxRounds}): ${failReason}`,
    });
    return { ok: true, action: 'blocked', task: this._serializeSwarmTask(task) };
  }

  async retryTask({ taskId, feedback = '', autoDispatch = true } = {}) {
    const task = this._getSwarmTaskOrThrow(taskId);
    const cleanFeedback = String(feedback || task.verifyFeedback || '').trim();
    const now = new Date().toISOString();

    if (task.round >= task.maxRounds) {
      task.status = 'blocked';
      task.verifyFeedback = cleanFeedback || `Max rounds (${task.maxRounds}) reached.`;
      task.updatedAt = now;
      this._recordTaskHistory(task, 'retry_blocked_max_rounds', { feedback: task.verifyFeedback });
      this.postBoardMessage({
        from: 'coordinator',
        to: 'coordinator',
        taskId: task.id,
        type: 'task_blocked',
        status: task.status,
        text: `Cannot retry "${task.title}": max rounds (${task.maxRounds}) reached.`,
      });
      return { ok: true, action: 'blocked', task: this._serializeSwarmTask(task) };
    }

    task.round += 1;
    task.status = 'retrying';
    task.selfCheckPassed = false;
    task.verifyFeedback = cleanFeedback || null;
    task.updatedAt = now;
    this._recordTaskHistory(task, 'retry_requested', { feedback: cleanFeedback });
    this.postBoardMessage({
      from: 'coordinator',
      to: task.assignee || 'worker',
      taskId: task.id,
      type: 'task_retry',
      status: task.status,
      text: `Manual retry round ${task.round}/${task.maxRounds}${cleanFeedback ? `: ${cleanFeedback}` : ''}`,
    });

    let dispatch = { dispatched: false, reason: 'auto_dispatch_disabled' };
    if (autoDispatch && task.assignee) {
      try {
        dispatch = await this._dispatchTaskPrompt(task, { feedback: cleanFeedback });
      } catch (err) {
        dispatch = { dispatched: false, reason: err?.message || String(err) };
      }
    }
    return { ok: true, action: 'retrying', task: this._serializeSwarmTask(task), dispatch };
  }

  getSwarmState({ boardSince = 0, boardLimit = 50 } = {}) {
    const agents = [...this.agents.values()].map((a) => this._serialize(a, null));
    const tasks = [...this.swarmTasks.values()].map((t) => this._serializeSwarmTask(t));
    return {
      ok: true,
      roles: [...SWARM_ROLES],
      loop: this.getLoopConfig(),
      agents,
      tasks,
      board: this.getBoard({ since: boardSince, limit: boardLimit }),
      conflicts: this.getAllOwnershipConflicts(),
    };
  }

  resetSwarm({ closeTabs = false } = {}) {
    if (closeTabs) {
      for (const agent of [...this.agents.values()]) {
        try {
          if (agent?.tabId) this.tabManager.closeTab(agent.tabId);
        } catch {
          /* ignore */
        }
      }
      this.agents.clear();
    } else {
      for (const agent of this.agents.values()) {
        if (agent) {
          agent.activeTaskId = null;
          agent.verifyingTaskId = null;
        }
      }
    }
    this.swarmTasks.clear();
    this.clearBoard();
    return { ok: true, state: this.getSwarmState() };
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

module.exports = {
  AgentSwarmManager,
  ROLE_PRESETS,
  PROVIDER_DEFS,
  SWARM_ROLES,
  normalizeSwarmRole,
  normalizeOwnedFiles,
  parseWorkerContract,
  buildGoalGatedWorkerPrompt,
  buildVerifierPrompt,
  getProvider,
  roleLibrary,
};
