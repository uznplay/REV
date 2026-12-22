'use strict';
/**
 * Shared Memory & Sync store for Antigravity <-> Gemini Web peer collaboration.
 * Persisted to user-data/peer-memory.json so both Antigravity (stdio MCP) and
 * Gemini Web (@Rev Agent Ide via HTTP/Ngrok MCP) read and write the exact same state.
 */

const fs = require('fs');
const path = require('path');
const { workspace } = require('./platform/workspace');

const MEMORY_FILE =
  process.env.REV_PEER_MEMORY_FILE || path.join(workspace.paths.userDataDir, 'peer-memory.json');
const MAX_EVENTS = 50;

function emptyState() {
  return {
    version: 0,
    updatedAt: null,
    goal: '',
    scopes: {},
    notes: {},
    events: [],
  };
}

function readState() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return emptyState();
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: Number(parsed.version) || 0,
      updatedAt: parsed.updatedAt || null,
      goal: String(parsed.goal || ''),
      scopes: parsed.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {},
      notes: parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : {},
      events: Array.isArray(parsed.events) ? parsed.events : [],
    };
  } catch {
    return emptyState();
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
  const tmp = `${MEMORY_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, MEMORY_FILE);
  return state;
}

function updateMemory({
  author = 'antigravity',
  goal,
  scopeFiles,
  scopeStatus,
  noteKey,
  noteValue,
  notes,
  event,
} = {}) {
  const st = readState();
  const now = new Date().toISOString();
  st.version += 1;
  st.updatedAt = now;

  if (typeof goal === 'string') {
    st.goal = goal;
  }

  if (Array.isArray(scopeFiles) || typeof scopeStatus === 'string') {
    const prev = st.scopes[author] || {};
    st.scopes[author] = {
      files: Array.isArray(scopeFiles) ? scopeFiles : prev.files || [],
      status: typeof scopeStatus === 'string' ? scopeStatus : prev.status || 'active',
      updatedAt: now,
    };
  }

  if (noteKey) {
    st.notes[String(noteKey)] = {
      value: noteValue === undefined ? null : noteValue,
      author,
      updatedAt: now,
    };
  }

  if (notes && typeof notes === 'object' && !Array.isArray(notes)) {
    for (const [k, v] of Object.entries(notes)) {
      st.notes[k] = { value: v, author, updatedAt: now };
    }
  }

  if (event && String(event).trim()) {
    st.events.push({
      seq: st.version,
      author,
      summary: String(event).trim(),
      timestamp: now,
    });
    if (st.events.length > MAX_EVENTS) {
      st.events = st.events.slice(-MAX_EVENTS);
    }
  }

  return writeState(st);
}

function getMemory({ sinceVersion } = {}) {
  const st = readState();
  if (typeof sinceVersion === 'number' && sinceVersion >= st.version) {
    return {
      changed: false,
      version: st.version,
      updatedAt: st.updatedAt,
      memoryFile: MEMORY_FILE,
    };
  }
  const recentEvents =
    typeof sinceVersion === 'number'
      ? st.events.filter((e) => Number(e.seq) > sinceVersion)
      : st.events.slice(-15);
  return {
    changed: true,
    ...st,
    events: recentEvents,
    memoryFile: MEMORY_FILE,
  };
}

function clearMemory() {
  return writeState(emptyState());
}

module.exports = {
  MEMORY_FILE,
  getMemory,
  updateMemory,
  clearMemory,
};
